// @ts-check
// The replay's diff: what a replay run changed in the task tree, against the commit it started
// from. Run by the task supervisor in its finalize stage, after the checkpoint. It adds the WHOLE
// tree (tracked edits, deletions, untracked files; ignored paths stay out unless something tracks
// them) to a throwaway index and diffs that against the start commit, so the real index, HEAD, a
// branch and the working tree are never touched. One execFileSync per git call: no value can become a command;
// every call runs offline (OFFLINE_ENV). One JSON verdict on the last line of stdout:
//   {ok:true, state:'complete'|'truncated', cause: null|'replay_diff_cap', file}
//   {ok:false, reason}
// `file` is OUT_DIR/replay-diff.txt: a header line `# replay-diff v1 start=<sha> files=<n> patch=<included|omitted>`,
// the `--stat`, a blank line, then the patch. Above CAP_BYTES the patch is dropped (`patch=omitted`,
// state `truncated`) and the stat is cut at the cap.
//
// Environment (set by the supervisor; paths and a sha, never a credential):
//   CHECKOUT   — the task's own tree (`/task/<repo segment>`);
//   START      — the 40-hex commit the replay started from;
//   OUT_DIR    — where the file is written; emptied first;
//   CAP_BYTES  — optional: the most bytes the file may hold (default 524288, the driver's ARTIFACT_LIMIT).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CAP_BYTES = 524_288;
const BUFFER_BYTES = 8_388_608;
const REASON_MAX_LENGTH = 300;
const CAP_CAUSE = 'replay_diff_cap';
const ADD_ERR = 'add.err';
const FULL_SHA = /^[0-9a-f]{40}$/;
// No lazy fetch and no transport: an object the partial clone never fetched fails fast.
const OFFLINE_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' };
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
const PIPES = /** @type {import('node:child_process').StdioOptions} */ (['ignore', 'pipe', 'pipe']);

const checkout = /** @type {string} */ (process.env.CHECKOUT);
const start = /** @type {string} */ (process.env.START);
const outDir = /** @type {string} */ (process.env.OUT_DIR);
const cap = Number(process.env.CAP_BYTES || DEFAULT_CAP_BYTES);

/**
 * @param {string[]} args
 * @param {Record<string, string>} env
 * @param {import('node:child_process').StdioOptions} stdio
 * @returns {string}
 */
const git = (args, env, stdio) =>
    /** @type {string} */ (
        execFileSync('git', args, {
            cwd: checkout,
            encoding: 'utf8',
            env: { ...process.env, ...OFFLINE_ENV, ...env },
            maxBuffer: BUFFER_BYTES,
            stdio,
        })
    );

/** `git add -A` with stderr in a file: a big tree's warnings can outgrow any buffer. @param {Record<string, string>} env */
const addAll = (env) => {
    const errFile = path.join(outDir, ADD_ERR);
    const fd = fs.openSync(errFile, 'w');
    try {
        git(['add', '-A'], env, ['ignore', 'ignore', fd]);
    } catch (e) {
        throw new Error(
            fs.readFileSync(errFile, 'utf8').slice(-REASON_MAX_LENGTH) || String(/** @type {Error} */ (e).message)
        );
    } finally {
        fs.closeSync(fd);
        fs.rmSync(errFile, { force: true });
    }
};

const GITLINK_MODE = '160000';

/**
 * Paths the REAL index tracks that HEAD may not (staged new files, even ignored ones added with `-f`): taken by name,
 * which no ignore rule filters, and a path gone from the tree is dropped. The real index is only read. A tracked path
 * that is now an ordinary directory is left out (`update-index` refuses it): its old entry reads as deleted by
 * `add -A`, and the files inside are added there; a gitlink stays whatever is on disk.
 * @param {Record<string, string>} env
 */
const addRealIndexPaths = (env) => {
    const kept = git(['ls-files', '-s', '-z'], {}, PIPES)
        .split('\0')
        .filter(Boolean)
        .map((entry) => ({ mode: entry.slice(0, entry.indexOf(' ')), name: entry.slice(entry.indexOf('\t') + 1) }))
        .filter(({ mode, name }) => mode === GITLINK_MODE || !isDirectory(path.join(checkout, name)))
        .map(({ name }) => `${name}\0`);
    const listFile = path.join(outDir, 'tracked');
    fs.writeFileSync(listFile, kept.join(''));
    const fd = fs.openSync(listFile, 'r');
    try {
        git(['update-index', '--add', '--remove', '-z', '--stdin'], env, [fd, 'ignore', 'pipe']);
    } finally {
        fs.closeSync(fd);
    }
};

/** @param {string} file */
const isDirectory = (file) => {
    try {
        return fs.lstatSync(file).isDirectory();
    } catch {
        return false;
    }
};

/** @param {string} reason */
const refuse = (reason) => {
    process.stdout.write(`${JSON.stringify({ ok: false, reason })}\n`);
};

function main() {
    if (!FULL_SHA.test(start)) return refuse('START is not a full commit sha');
    let startSha;
    try {
        startSha = git(['rev-parse', '--verify', '--quiet', `${start}^{commit}`], {}, PIPES).trim();
    } catch {
        return refuse('the start revision is not in the tree');
    }
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    // A throwaway index, never a copy of the real one: a copy keeps the real stat data and hides racily clean edits.
    // It is seeded from HEAD's tree (read-tree entries carry no stat data, so `add` rehashes every one), because
    // `add -A` skips a path an ignore rule covers unless the index already tracks it: a committed file under an
    // ignored directory would otherwise read as deleted and lose its edits.
    const env = { GIT_INDEX_FILE: path.join(outDir, 'index') };
    git(['read-tree', 'HEAD'], env, PIPES);
    addAll(env);
    addRealIndexPaths(env);
    const stat = git(['diff', '--cached', '--stat=120', ...DIFF_FLAGS, startSha], env, PIPES);
    const files = git(['diff', '--cached', '--numstat', ...DIFF_FLAGS, startSha], env, PIPES)
        .split('\n')
        .filter(Boolean).length;
    const patchFile = path.join(outDir, 'patch');
    const fd = fs.openSync(patchFile, 'w');
    try {
        git(['diff', '--cached', ...DIFF_FLAGS, startSha], env, ['ignore', fd, 'pipe']);
    } finally {
        fs.closeSync(fd);
    }
    const patchBytes = fs.statSync(patchFile).size;
    const header = (/** @type {string} */ patch) =>
        `# replay-diff v1 start=${startSha} files=${files} patch=${patch}\n`;
    const statText = stat ? `${stat}\n` : '';
    const whole = Buffer.byteLength(header('included')) + Buffer.byteLength(statText) + 1 + patchBytes;
    const file = path.join(outDir, 'replay-diff.txt');
    if (whole <= cap) {
        fs.writeFileSync(file, `${header('included')}${statText}\n`);
        fs.appendFileSync(file, fs.readFileSync(patchFile));
        process.stdout.write(`${JSON.stringify({ ok: true, state: 'complete', cause: null, file })}\n`);
        return;
    }
    fs.writeFileSync(file, Buffer.from(`${header('omitted')}${statText}`).subarray(0, cap));
    process.stdout.write(`${JSON.stringify({ ok: true, state: 'truncated', cause: CAP_CAUSE, file })}\n`);
}

try {
    main();
} catch (e) {
    refuse(String(/** @type {Error} */ (e).message).slice(-REASON_MAX_LENGTH));
}
