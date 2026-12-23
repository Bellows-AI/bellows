// @ts-check
// The attempt's checkpoint: what a replacement volume needs to continue the task. Run
// by the task supervisor in its finalize stage, after the publish and before the report. It commits
// the WHOLE task tree — tracked edits, deletions, untracked files; ignored paths and `.factory/`
// stay out — through a throwaway index, bundles that commit against what the remote already has
// (every `origin/*` remote-tracking ref, each ref and sha recorded as the header's prerequisites;
// the clone is partial, so nothing else is safe to walk with no credential), and snapshots the
// OpenCode session database. It never moves the real index, HEAD, a branch or the working tree: the
// only ref it makes, `refs/factory/checkpoint`, a bundle needs to name its tip, and it removes it.
// One execFileSync per git call: no value can become a command; every call runs offline
// (OFFLINE_ENV), so an object the partial clone never fetched fails fast. One JSON verdict on the last line
// of stdout:
//   {ok:true, state:'none'}                                    no checkout (or no database without one): nothing to carry;
//   {ok:true, state:'complete'|'truncated', cause, headerFile, parts}
//   {ok:false, reason}
// `headerFile` is the header's JSON in OUT_DIR (it lists every remote ref, so it never rides the verdict line,
// which the supervisor keeps only the tail of); `parts` are the files to upload after the header line, in order, with their sizes; `truncated`
// (cause `checkpoint_cap`) leaves none: above the cap the bytes are not uploaded at all.
//
// Environment (set by the supervisor; paths and a branch name, never a credential):
//   CHECKOUT    — the task's own tree (`/task/<repo segment>`); unset for a repository-free OpenCode task, which
//                 then checkpoints only its session database (header `tip: null`, no bundle) or answers `none`;
//   BRANCH      — the fallback branch (`factory/<thread root id>`), recorded when HEAD is detached;
//   BASE        — optional: the branch the task bases on (the claim's base; recorded in the header);
//   OUT_DIR     — where the parts are written; emptied first;
//   OPENCODE_DB — optional: the OpenCode session database to snapshot (absent file: no snapshot);
//   CAP_BYTES   — optional: the bytes above which nothing is uploaded (default 256 MiB);
//   START       — optional: the 40-hex start commit; when set, the checkpoint's tip is kept under refs/factory/result
//                 for a second run (RESULT_ONLY) that writes result.bundle against it alone;
//   RESULT_ONLY — optional: `1` makes the second run: no checkpoint, only result.bundle from the kept tip, verdict
//                 {ok, result}; the checkpoint's verdict and clock never include it;
// With START unset, the start commit is the one the first starting sync recorded (git path factory-start).
//   RESULT_CAP_BYTES — optional: the bytes above which no result bundle is kept (default 256 MiB).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CAP_BYTES = 268_435_456; // 256 MiB
const MAX_BUFFER = 1_048_576;
const REFS_BUFFER_FACTOR = 256;
// A repository can track tens of thousands of remote branches: that listing is far past MAX_BUFFER.
const REFS_MAX_BUFFER = REFS_BUFFER_FACTOR * MAX_BUFFER;
// No lazy fetch, and — for a git that predates GIT_NO_LAZY_FETCH — no transport and no prompt either.
const OFFLINE_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' };
const ADD_ERR = 'add.err';
const REASON_MAX_LENGTH = 300;
const TIP_REF = 'refs/factory/checkpoint';
const HEADER_VERSION = 1;
const INCLUDED_REFLOG_MAX = 256; // reflog entries read to decide whether the remote head was included
const IDENTITY = {
    GIT_AUTHOR_NAME: 'Factory checkpoint',
    GIT_AUTHOR_EMAIL: 'checkpoint@factory.invalid',
    GIT_COMMITTER_NAME: 'Factory checkpoint',
    GIT_COMMITTER_EMAIL: 'checkpoint@factory.invalid',
};

const checkout = /** @type {string} */ (process.env.CHECKOUT);
const branch = process.env.BRANCH;
const base = process.env.BASE || null;
const outDir = /** @type {string} */ (process.env.OUT_DIR);
const opencodeDb = process.env.OPENCODE_DB || '';
const cap = Number(process.env.CAP_BYTES || DEFAULT_CAP_BYTES);
let start = process.env.START || '';
const resultCap = Number(process.env.RESULT_CAP_BYTES || DEFAULT_CAP_BYTES);

/**
 * @param {string[]} args
 * @param {Record<string, string>} [env]
 * @param {import('node:child_process').ExecFileSyncOptions} [extra]
 * @returns {string}
 */
const git = (args, env = {}, extra = {}) =>
    /** @type {string} */ (
        execFileSync('git', args, {
            cwd: checkout,
            encoding: 'utf8',
            env: { ...process.env, ...OFFLINE_ENV, ...env },
            maxBuffer: MAX_BUFFER,
            stdio: ['ignore', 'pipe', 'pipe'],
            ...extra,
        })
    ).trim();

// ENOENT/ENOTDIR is absence; any other errno is a failure to read, never "not there".
/** @param {string} p */
const size = (p) => {
    try {
        return fs.statSync(p).size;
    } catch (e) {
        if (
            /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT' ||
            /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOTDIR'
        )
            return null;
        throw e;
    }
};

// A ref or object that may legitimately be missing: git exits 1 for "not there" with --quiet; any
// other status (a corrupt repository, a spawn failure) is a failure.
/** @param {string[]} args */
const optional = (args) => {
    try {
        return git(args) || null;
    } catch (e) {
        if (/** @type {{status?: number}} */ (e).status === 1) return null;
        throw e;
    }
};

/** @param {string} ref */
const sha = (ref) => optional(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);

/** `git add -A` with stderr in a file: a big tree's warnings can outgrow any buffer. */
/** @param {Record<string, string>} env */
const addAll = (env) => {
    const errFile = path.join(outDir, ADD_ERR);
    const fd = fs.openSync(errFile, 'w');
    try {
        execFileSync('git', ['add', '-A'], {
            cwd: checkout,
            env: { ...process.env, ...OFFLINE_ENV, ...env },
            stdio: ['ignore', 'ignore', fd],
        });
    } catch (e) {
        throw new Error(
            fs.readFileSync(errFile, 'utf8').slice(-REASON_MAX_LENGTH) || String(/** @type {Error} */ (e).message)
        );
    } finally {
        fs.closeSync(fd);
        fs.rmSync(errFile, { force: true });
    }
};

/** The whole tree as one commit, built in a copy of the index so the real one is never written. */
const commitTree = () => {
    const realIndex = path.resolve(checkout, git(['rev-parse', '--git-path', 'index']));
    const index = path.join(outDir, 'index');
    // Seeded from the real index: the stat cache spares rehashing every file. Absent is a fresh repository.
    if (size(realIndex) !== null) fs.copyFileSync(realIndex, index);
    const env = { GIT_INDEX_FILE: index, ...IDENTITY };
    addAll(env);
    const tree = git(['write-tree'], env);
    const parent = sha('HEAD');
    const args = [
        '-c',
        'commit.gpgsign=false',
        'commit-tree',
        tree,
        ...(parent ? ['-p', parent] : []),
        '-m',
        'checkpoint',
    ];
    return { tip: git(args, env), parent };
};

const defaultBranch = () => {
    const ref = optional(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
    return ref ? ref.replace('refs/remotes/origin/', '') : null;
};

/**
 * Whether `ancestor` is reachable from `descendant`; any git failure (an unborn HEAD, a pruned or missing
 * object, a timeout) is "not known to be", because this only ever feeds a hint.
 * @param {string} ancestor
 * @param {string} descendant
 */
const isAncestor = (ancestor, descendant) => {
    try {
        git(['merge-base', '--is-ancestor', ancestor, descendant]);
        return true;
    } catch {
        return false;
    }
};

/**
 * The remote head of `name` this checkout had already included: the tracking ref's commit, only when it
 * is an ancestor of HEAD or of a commit in the branch's reflog (what `--force-if-includes` accepts).
 * A restore that finds the remote still there may record it in the new branch's reflog; any other
 * remote head was never included, so it never is. A git failure here never fails the checkpoint: it
 * records null, and one unreadable reflog entry hides no other.
 * @param {string | null} name
 */
const includedHead = (name) => {
    if (!name) return null;
    try {
        const tracking = sha(`refs/remotes/origin/${name}`);
        if (!tracking) return null;
        /** @type {string[]} */
        let logged = [];
        try {
            logged = (optional(['rev-list', '-g', `--max-count=${INCLUDED_REFLOG_MAX}`, `refs/heads/${name}`]) ?? '')
                .split('\n')
                .filter(Boolean);
        } catch {
            // An unreadable reflog leaves HEAD's own ancestry to decide.
        }
        return ['HEAD', ...logged].some((tip) => isAncestor(tracking, tip)) ? tracking : null;
    } catch {
        return null;
    }
};

/** Every remote-tracking ref (the symbolic origin/HEAD aside) and its commit: what the remote already has. */
const remoteRefs = () => {
    const out = git(
        ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', 'refs/remotes/origin'],
        {},
        {
            maxBuffer: REFS_MAX_BUFFER,
        }
    );
    return out
        .split('\n')
        .map((line) => line.split(' '))
        .filter(([ref, , symref]) => ref && !symref)
        .map(([ref, objectSha]) => ({ ref, sha: objectSha }));
};

/**
 * @param {string} tip
 * @param {{ ref: string, sha: string }[]} prerequisites
 * @param {string} file
 */
const bundle = (tip, prerequisites, file) => {
    git(['update-ref', TIP_REF, tip]);
    try {
        const excluded = [...new Set(prerequisites.map((p) => p.sha))];
        // The exclusions ride stdin: one `^<sha>` argv per ref would near ARG_MAX on a repository with many branches.
        const revisions = [TIP_REF, ...excluded.map((s) => `^${s}`)].join('\n');
        git(['bundle', 'create', file, '--stdin'], {}, { input: `${revisions}\n`, stdio: ['pipe', 'pipe', 'pipe'] });
    } finally {
        git(['update-ref', '-d', TIP_REF]);
    }
};

/** The start commit the first starting sync recorded in the git directory; '' when absent or not a sha. */
const recordedStart = () => {
    try {
        const recorded = optional(['rev-parse', '--git-path', 'factory-start']);
        const text = recorded ? fs.readFileSync(path.resolve(checkout, recorded), 'utf8').trim() : '';
        return /^[0-9a-f]{40}$/.test(text) ? text : '';
    } catch {
        return '';
    }
};

const RESULT_REF = 'refs/factory/result';
/** The run's result against its start commit alone, or why there is none. Reads the tip the checkpoint run kept. */
const resultBundle = () => {
    if (!start) return null;
    const file = path.join(outDir, 'result.bundle');
    const none = (/** @type {string} */ state, /** @type {string} */ cause) => ({ state, cause, path: null, bytes: 0 });
    if (!/^[0-9a-f]{40}$/.test(start) || optional(['rev-parse', '--verify', '--quiet', `${start}^{commit}`]) === null) {
        return none('none', 'start_missing');
    }
    if (optional(['rev-parse', '--verify', '--quiet', `${RESULT_REF}^{commit}`]) === null) {
        return none('none', 'tip_missing');
    }
    git(
        ['bundle', 'create', file, '--stdin'],
        {},
        { input: `${RESULT_REF}\n^${start}\n`, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const bytes = /** @type {number} */ (size(file));
    if (bytes > resultCap) {
        fs.rmSync(file, { force: true });
        return none('truncated', 'result_bundle_cap');
    }
    return { state: 'complete', cause: null, path: file, bytes };
};

/** The second run: only the result bundle, from the tip the checkpoint run kept; the kept ref never outlives it. */
const resultOnly = () => {
    if (size(path.join(checkout, '.git')) === null) return { ok: true };
    if (!start) start = recordedStart();
    fs.mkdirSync(outDir, { recursive: true });
    try {
        return { ok: true, result: resultBundle() };
    } catch {
        fs.rmSync(path.join(outDir, 'result.bundle'), { recursive: true, force: true });
        return { ok: true, result: { state: 'none', cause: 'result_bundle_failed', path: null, bytes: 0 } };
    } finally {
        optional(['update-ref', '-d', RESULT_REF]);
    }
};

/**
 * Keeps the checkpoint's tip under RESULT_REF for the second run when there is a usable start; a cheap ref write,
 * and a failure of it only means no result bundle. @param {string} tip
 */
const keepTip = (tip) => {
    try {
        if (!/^[0-9a-f]{40}$/.test(start) || sha(start) === null) return false;
        git(['update-ref', RESULT_REF, tip]);
        return true;
    } catch {
        return false;
    }
};

/** The OpenCode database, copied through sqlite's own backup so a write-ahead log is folded in. */
/** @param {string} file */
const snapshot = async (file) => {
    if (!opencodeDb || size(opencodeDb) === null) return 0;
    const { DatabaseSync, backup } = require('node:sqlite');
    const db = new DatabaseSync(opencodeDb);
    try {
        await backup(db, file);
    } finally {
        db.close();
    }
    return /** @type {number} */ (size(file));
};

/** A repository-free task: the session database alone, under a header whose null tip a repository restore refuses. */
const treeless = async () => {
    if (!opencodeDb || size(opencodeDb) === null) return { ok: true, state: 'none' };
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    const headerFile = path.join(outDir, 'header.json');
    const sqliteFile = path.join(outDir, 'opencode.db');
    const header = {
        version: HEADER_VERSION,
        tip: null,
        parent: null,
        branch: null,
        base: null,
        defaultBranch: null,
        prerequisites: {},
        bundleBytes: 0,
        sqliteBytes: await snapshot(sqliteFile),
        truncated: false,
    };
    if (header.sqliteBytes > cap) {
        fs.rmSync(outDir, { recursive: true, force: true });
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(headerFile, JSON.stringify({ ...header, sqliteBytes: 0, truncated: true }));
        return { ok: true, state: 'truncated', cause: 'checkpoint_cap', headerFile, parts: [] };
    }
    fs.writeFileSync(headerFile, JSON.stringify(header));
    const parts = header.sqliteBytes > 0 ? [{ path: sqliteFile, bytes: header.sqliteBytes }] : [];
    return { ok: true, state: 'complete', cause: null, headerFile, parts };
};

const main = async () => {
    if (!checkout) return treeless();
    if (process.env.RESULT_ONLY === '1') return resultOnly();
    if (size(path.join(checkout, '.git')) === null) return { ok: true, state: 'none' };
    if (!start) start = recordedStart();
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    // A run killed between update-ref and its delete leaves the ref behind in the real repository.
    git(['update-ref', '-d', TIP_REF]);
    git(['update-ref', '-d', RESULT_REF]);
    const { tip, parent } = commitTree();
    // The branch the tree stands on (git exits 1 for a detached HEAD); an unborn branch still reads its name.
    const current = optional(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const prerequisites = remoteRefs();
    const header = {
        version: HEADER_VERSION,
        tip,
        parent,
        branch: current || branch,
        base,
        defaultBranch: defaultBranch(),
        included: includedHead(current),
        prerequisites,
        bundleBytes: 0,
        sqliteBytes: 0,
        truncated: false,
    };
    const headerFile = path.join(outDir, 'header.json');
    const bundleFile = path.join(outDir, 'bundle');
    const sqliteFile = path.join(outDir, 'opencode.db');
    bundle(tip, Object.values(prerequisites).filter(Boolean), bundleFile);
    header.bundleBytes = /** @type {number} */ (size(bundleFile));
    const resultPending = keepTip(tip);
    header.sqliteBytes = await snapshot(sqliteFile);
    fs.rmSync(path.join(outDir, 'index'), { force: true });
    if (header.bundleBytes + header.sqliteBytes > cap) {
        fs.rmSync(outDir, { recursive: true, force: true });
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(headerFile, JSON.stringify({ ...header, bundleBytes: 0, sqliteBytes: 0, truncated: true }));
        return {
            ok: true,
            state: 'truncated',
            cause: 'checkpoint_cap',
            headerFile,
            parts: [],
            ...(resultPending ? { resultPending } : {}),
        };
    }
    fs.writeFileSync(headerFile, JSON.stringify(header));
    const parts = [{ path: bundleFile, bytes: header.bundleBytes }];
    if (header.sqliteBytes > 0) parts.push({ path: sqliteFile, bytes: header.sqliteBytes });
    return { ok: true, state: 'complete', cause: null, headerFile, parts, ...(resultPending ? { resultPending } : {}) };
};

/** @param {unknown} verdict */
const say = (verdict) => process.stdout.write(`${JSON.stringify(verdict)}\n`);
/** @param {any} e */
const refusal = (e) => ({
    ok: false,
    reason: String((e && e.stderr) || (e && e.message) || e).slice(0, REASON_MAX_LENGTH),
});
void main().then(say, (e) => say(refusal(e)));
