// @ts-check
// The startup sync of the task's own checkout: make `/task/<repo>` — an independent
// clone on the task volume, no shared base clone and no linked worktree — reflect the remote
// default, so every run starts from the code, and the declared gates, that main actually has. One
// execFileSync per git call: no value can become a command. One JSON verdict on stdout:
// {ok:true,reason:null,fingerprint} or {ok:false,reason}; a clean STARTING sync adds head (HEAD sha) and base (origin/<base> sha).
//
// Environment (set by the driver; paths, a URL, a branch name, and — when the claim carries a token —
// the credential-helper CODE; never a credential value):
//   CHECKOUT    — the task's own tree;
//   REMOTE      — where it is cloned from (`<cloneBase>/<owner>/<name>.git`);
//   BRANCH      — the branch the tree runs on (`factory/<thread root id>`);
//   BASE_BRANCH — optional, STARTING claims only: the branch the task bases on. The branch is created off, and rebased onto, origin/<base>
//                 instead of origin/<default>. A base the fetched remote lacks is a named refusal,
//                 never the empty-remote path.
//   START_REVISION — optional, STARTING claims only: a replay's start commit (40 hex). An absent tree is created AT it
//                 (fetched by sha when the clone lacks it); a present tree is left exactly as it is: no fetch, no
//                 rebase, no branch switch. A malformed value, or a commit the remote confirms it lacks, is the
//                 named refusal `missing_start_revision`; any other fetch failure is an ordinary retried failure.
//   KEEP_TREE   — set to `1`, STARTING claims only: a read-only thread. Every verdict without a `kind` is then no answer
//                 about its commit, and the driver hands the attempt back. With START_REVISION it is that; without,
//                 none of the thread's agents started: an absent tree is
//                 created as for any starting claim; a present one is left exactly as it is, like a replay's. Either way
//                 the verdict names the commit the thread starts from (`head`): the one git path `factory-start` holds,
//                 else the tree's, written there. One it cannot read is a failure, never taken for a missing one. A
//                 remote with no commit is the named refusal `empty_repository`.
//   RESTORE     — set to `1` for a claim that CONTINUES a session (a follow-up): the task is
//                 mid-flight, and git operations that touch the remote belong to the task's
//                 beginning and end, never its middle. No fetch, no rebase: the existing tree is
//                 left byte-for-byte as the run before it left it. A missing tree is a named
//                 failure (there is nothing to continue), never a fresh clone, and a tree on a
//                 detached HEAD is a named refusal; one on any named branch, the task branch or one
//                 the agent switched to, is continued there, as publish would. No credential helper is
//                 needed, because nothing here talks to the remote.
//
// REVIEW mode, set by REVIEW_REF: a named reviewer's claim. The review has no session
// and no earlier tree, so its worktree is a linked worktree of the task's checkout:
//   REPO        — the task's checkout, where the review's worktree is created FROM;
//   WORKTREE    — the review's own tree; BRANCH its branch, created AT REVIEW_REF on the first
//                 attempt and kept as it is after — still with no fetch and no rebase, because
//                 nothing a reviewer needs is on the remote.
//
// STARTING claims, tree present (an existing tree on a named branch other than its base is rebased on that
// branch, as publish pushes it; one on its base or a detached HEAD is put on the task branch; a failure aborts only the rebase this sync started; a rebase the run left is
// never aborted): rebased onto the new default with --autostash, so a follow-up
// works whether or not the previous run left uncommitted edits; the edits are stashed for the
// rebase and reapplied on the new base. Git exits 0 even when the reapplied STASH conflicts (the
// rebase itself succeeded), so the script re-checks for unmerged entries. A conflict is HANDED
// OVER, never refused: the conflicted rebase (or the markers, the stash retained for
// recovery) is left in the tree and the verdict is `{ok:true, conflicts:[paths]}`, so the driver
// starts the run with the conflicting paths in its turn context and the agent resolves them. A
// tree a previous attempt left conflicted — a rebase in progress, or unmerged entries — is handed
// over as it is, without a second rebase; a RESTORE claim reports the same.
//
// STARTING claims, tree absent: a shallow clone of the remote default (`--depth 50 --single-branch --no-tags --no-checkout`) into a build
// directory beside the path, then the branch is created from origin/<branch> when the thread already
// pushed one (a fresh volume must not cost its commits), else at origin/<base>, and the finished tree
// is renamed into place: a kill leaves a build directory the next claim removes, never a half-made
// tree. A git dir with a commit and no index is such a half-made tree of an older sync: removed and
// built again when it holds nothing else, refused when it holds files. Every git command that talks to the
// remote (clone, ls-remote, fetch and its deepening) goes through the credential gateway the supervisor configures. A path that holds something this sync did not create is REFUSED, never deleted: whatever uncommitted work sits there belongs to an agent
// session. A remote with NO commits (a scaffolding task) has no origin/<default>: the tree starts
// empty on an unborn task branch, and an existing tree is not rebased.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const review = Boolean(process.env.REVIEW_REF);
const reviewRef = process.env.REVIEW_REF;
// `let`: a fresh tree is built beside its final path (`createTree`), and these point at the build while it is.
let repo = /** @type {string} */ (review ? process.env.REPO : process.env.CHECKOUT);
let wt = /** @type {string} */ (review ? process.env.WORKTREE : process.env.CHECKOUT);
const remote = /** @type {string} */ (process.env.REMOTE);
const branch = /** @type {string} */ (process.env.BRANCH);
const restore = process.env.RESTORE === '1';
const baseBranch = process.env.BASE_BRANCH || '';
const startRevision = process.env.START_REVISION || '';
const readOnly = process.env.KEEP_TREE === '1';
const keepTree = readOnly && !startRevision;
const FULL_SHA = /^[0-9a-f]{40}$/;
const GIT_ERROR_MAX_LENGTH = 200;
const SYNC_ERROR_MAX_LENGTH = 300;
const FACTORY_STATE_EXCLUDE = '/.factory/';
// How deep a fresh tree's branches are fetched; a tree whose HEAD and base meet nowhere is deepened
// DEEPEN_FIRST, then twice as much, DEEPEN_ROUNDS times, then unshallowed (ensureMergeBase).
const CLONE_DEPTH = 50;
const TRACKING_GLOB = '+refs/heads/*:refs/remotes/origin/*';
const LISTING_PREVIEW_MAX = 120;
const DEEPEN_FIRST = 64;
const DEEPEN_ROUNDS = 6;

/** @param {...string} a */
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
/** @param {...string} a */
const inw = (...a) => execFileSync('git', a, { cwd: wt, encoding: 'utf8' }).trim();
/** @param {...string} a */
const inwFetching = (...a) => inw(...a);
/**
 * @param {any} e
 * @param {number} max
 */
const detail = (e, max) => String((e && e.stderr) || (e && e.message) || e).slice(0, max);
// The tree fingerprint (spelled identically in git-probe.cjs, which the driver re-runs after a
// failed gate): HEAD plus a hash of the uncommitted state — the porcelain status, the tracked
// diff and the untracked files' contents, `.factory/` excluded. Equal fingerprints mean the round
// between them changed nothing. Null when any read fails: an unknown is never a guess.
const FINGERPRINT_PATHSPEC = ['--', ':/', ':(top,exclude).factory'];
const FINGERPRINT_MAX_BUFFER = 268_435_456; // 256 MiB: a large diff must not read as unknown
// Hashes the uncommitted state of one work tree into `hash`. A submodule's own diff is included
// (`--submodule=diff`), or a dirty submodule edited again would read identical. An untracked
// entry is read here, not by `hash-object`, which throws on a dangling symlink or a nested repo:
// a symlink hashes its target, a nested repo recurses (it may have no commit yet), anything that
// is not a regular file hashes its type alone.
/**
 * @param {string} cwd
 * @param {import('node:crypto').Hash} hash
 * @param {boolean} nested
 */
const hashTree = (cwd, hash, nested) => {
    const fs = require('node:fs');
    const path = require('node:path');
    /** @param {string[]} args */
    const read = (args) => execFileSync('git', args, { cwd, encoding: 'buffer', maxBuffer: FINGERPRINT_MAX_BUFFER });
    const hasCommit = () => {
        try {
            read(['rev-parse', '--verify', '--quiet', 'HEAD']);
            return true;
        } catch {
            return false;
        }
    };
    hash.update(read(['status', '--porcelain', ...FINGERPRINT_PATHSPEC]));
    if (!nested || hasCommit()) {
        hash.update(read(['diff', 'HEAD', '--binary', '--submodule=diff', ...FINGERPRINT_PATHSPEC]));
    }
    const untracked = read(['ls-files', '-z', '--others', '--exclude-standard', ...FINGERPRINT_PATHSPEC]);
    for (const name of untracked.toString('utf8').split('\0').filter(Boolean)) {
        const full = path.join(cwd, name);
        const stat = fs.lstatSync(full);
        hash.update(name + '\0');
        if (stat.isSymbolicLink()) hash.update('l' + fs.readlinkSync(full));
        else if (stat.isDirectory()) hashTree(full, hash, true);
        else if (stat.isFile()) hash.update(fs.readFileSync(full));
        else hash.update('o');
    }
};
/** @param {string} cwd */
const fingerprintOf = (cwd) => {
    try {
        const hash = require('node:crypto').createHash('sha256');
        hashTree(cwd, hash, false);
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
        return head + ':' + hash.digest('hex');
    } catch {
        return null;
    }
};

const CONFLICTING_PATHS_MAX = 50;
/** The tree's unmerged paths, capped; empty when it has none. */
const unmergedPaths = () =>
    inw('diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean).slice(0, CONFLICTING_PATHS_MAX);
/**
 * Whether a path is there: false ONLY on ENOENT/ENOTDIR. Any other error (EACCES, EIO, ...) means
 * the path could not be read, which is no evidence of absence — it throws, never answers "absent".
 */
/** @param {string} p */
function present(p) {
    try {
        fs.statSync(p);
        return true;
    } catch (e) {
        if (
            /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT' ||
            /** @type {NodeJS.ErrnoException} */ (e).code === 'ENOTDIR'
        )
            return false;
        throw new Error(
            'unreadable ' +
                p +
                ': ' +
                // biome-ignore format: each cast must stay on its own operand
                (/** @type {NodeJS.ErrnoException} */ (e).code || /** @type {Error} */ (e).message)
        );
    }
}
const REBASE_DIRS = ['rebase-merge', 'rebase-apply'];
/** @param {string} name */
const rebaseDir = (name) => {
    const resolved = inw('rev-parse', '--git-path', name);
    return path.isAbsolute(resolved) ? resolved : path.resolve(wt, resolved);
};
/** Whether a rebase is stopped in the tree — conflicted, or resolved but not yet continued. */
const rebaseInProgress = () => REBASE_DIRS.some((name) => present(rebaseDir(name)));
/** The branch a stopped rebase is rebasing, or '' when its state names none (a rebase of a detached HEAD). */
const rebasedBranch = () => {
    for (const name of REBASE_DIRS) {
        try {
            const head = fs.readFileSync(path.join(rebaseDir(name), 'head-name'), 'utf8').trim();
            return head.startsWith('refs/heads/') ? head.slice('refs/heads/'.length) : '';
        } catch {}
    }
    return '';
};
// A conflicted rebase is finished by the agent's bare `git rebase --continue`, which commits and so
// needs a committer identity: the images bake the publisher's fallback (/etc/gitconfig); it is written
// into the tree's own config only when git can form none, as in a sync run under another image.
const ensureIdentity = () => {
    try {
        execFileSync('git', ['var', 'GIT_COMMITTER_IDENT'], { cwd: wt, stdio: 'ignore' });
        return;
    } catch {}
    inw('config', '--local', 'user.name', 'Bellows');
    inw('config', '--local', 'user.email', 'bellows@users.noreply.invalid');
};
/** @param {string} rev */
const commitOf = (rev) => {
    try {
        return inw('rev-parse', '--verify', '--quiet', rev + '^{commit}');
    } catch {
        return '';
    }
};
/**
 * KEEP_TREE: the commit the marker holds, else `head`, written there. Throws on a marker it cannot read or write.
 * @param {string} marker
 * @param {string} head
 */
const recordedStart = (marker, head) => {
    if (!present(marker)) fs.writeFileSync(marker, head + '\n');
    const recorded = fs.readFileSync(marker, 'utf8').trim();
    if (!FULL_SHA.test(recorded) || !commitOf(recorded)) throw new Error('factory-start names no commit of the tree');
    return recorded;
};
/**
 * STARTING claims only, and only when the sync left no conflict: the commit the tree stands on (`head`) and the
 * remote base's (`base`). Both or neither. A restore, a review and a conflict handover report neither, and an
 * unreadable ref reports neither instead of a wrong sha. The first one keeps `head` in git path `factory-start`.
 * @param {string[] | undefined} conflicts
 */
const startFacts = (conflicts) => {
    if (review || restore || (conflicts && conflicts.length) || rebaseInProgress()) return {};
    const head = commitOf('HEAD');
    const base = resolvedBase ? commitOf('refs/remotes/origin/' + resolvedBase) : '';
    const marker = path.resolve(wt, inw('rev-parse', '--git-path', 'factory-start'));
    if (keepTree) return head && base ? { head: recordedStart(marker, head), base } : {};
    return head && base ? (fs.existsSync(marker) || fs.writeFileSync(marker, head + '\n'), { head, base }) : {};
};
/** @param {string[]} [conflicts] */
const synced = (conflicts) =>
    console.log(
        JSON.stringify({
            ok: true,
            reason: null,
            fingerprint: fingerprintOf(wt),
            ...startFacts(conflicts),
            ...(conflicts && conflicts.length ? { conflicts } : {}),
        })
    );
/** Answers ok with the conflict left in the tree for the agent. */
const handOver = () => {
    ensureIdentity();
    synced(unmergedPaths());
};
// The kinds a deterministic refusal names (driver/src/publish/publish.ts, SYNC_FAILURE_KINDS — a .cjs cannot
// import it, so the literals are pinned by scripts-task-checkout.test.ts): no retry fixes any of them.
const KIND_BRANCH_UNRESTORABLE = 'branch_unrestorable';
const KIND_MISSING_BASE_BRANCH = 'missing_base_branch';
const KIND_MISSING_START_REVISION = 'missing_start_revision';
const KIND_EMPTY_REPOSITORY = 'empty_repository';
/**
 * @param {string} r
 * @param {string} [kind]
 */
const fail = (r, kind) => {
    if (!restore && startedRebase) {
        try {
            inw('rebase', '--abort');
        } catch {}
    }
    console.log(JSON.stringify(kind ? { ok: false, reason: r, kind } : { ok: false, reason: r }));
};
/**
 * @param {string} r
 * @param {string} [kind]
 */
const refuse = (r, kind) => {
    fail(r, kind);
    process.exit(0);
};

/** Where a tree is built before it is moved to `final`: a dot-name beside it, which no repo directory can be. */
/** @param {string} final */
const buildDirOf = (final) => path.join(path.dirname(final), '.' + path.basename(final) + '.sync');
/** @param {string} dir */
const discardTree = (dir) => fs.rmSync(dir, { recursive: true, force: true });
// The build in progress, removed if the script leaves before it is moved into place.
/** @type {string | null} */
let building = null;
// Whether this sync began a rebase: only that one is aborted on failure, never one the run left.
let startedRebase = false;
process.on('exit', () => {
    if (building) discardTree(building);
});

/**
 * Whether the tree has a commit but no index: what a creation killed between the clone and the end of
 * its checkout leaves. Every file would read as staged-deleted, and a publish's `git add -A` would
 * commit the repository away. A tree on an unborn branch has no index legitimately.
 */
const missingIndex = () => {
    try {
        inw('rev-parse', '--verify', '--quiet', 'HEAD');
    } catch {
        return false;
    }
    let index = inw('rev-parse', '--git-path', 'index');
    if (!path.isAbsolute(index)) index = path.resolve(wt, index);
    return !present(index);
};

/**
 * Git-ignores the `.factory/` state namespace (helper verdicts, review digests) in this clone:
 * `info/exclude` is where git reads it, found with `rev-parse --git-path`, never a `.git/info`
 * join. Without it the publisher's `git add -A` committed the probe's state file into task PRs.
 */
const excludeFactoryState = () => {
    let excludePath = git('rev-parse', '--git-path', 'info/exclude');
    if (!path.isAbsolute(excludePath)) excludePath = path.resolve(repo, excludePath);
    const existing = present(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    if (existing.split('\n').includes(FACTORY_STATE_EXCLUDE)) return;
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    fs.appendFileSync(
        excludePath,
        (existing === '' || existing.endsWith('\n') ? '' : '\n') + FACTORY_STATE_EXCLUDE + '\n'
    );
};

/** Whether the fetched remote has the named ref (`origin/<name>`); false for a repository with no commits. */
/** @param {string} name */
const hasRemoteRef = (name) => {
    try {
        git('rev-parse', '--verify', '--quiet', 'refs/remotes/origin/' + name);
        return true;
    } catch {
        return false;
    }
};

/**
 * Whether `probe` succeeds; only git's exit `no` is "no" (1, or the 2 of an `ls-remote --exit-code` that matched
 * nothing), any other failure is not an answer and throws.
 */
/**
 * @param {() => unknown} probe
 * @param {number} [no]
 */
const yesNo = (probe, no = 1) => {
    try {
        probe();
        return true;
    } catch (e) {
        if (e && /** @type {{status?: number}} */ (e).status === no) return false;
        throw e;
    }
};

/** Whether the tree has the local branch. */
/** @param {string} name */
const hasLocalRef = (name) => yesNo(() => inw('rev-parse', '--verify', '--quiet', 'refs/heads/' + name));

/**
 * The tree of a repository with no commits: HEAD is pointed at the unborn task branch, nothing
 * checked out, so the first commit starts the branch.
 */
const startUnborn = () => inw('symbolic-ref', 'HEAD', 'refs/heads/' + branch);

/** Refuses an existing review worktree that is not a worktree of the task checkout, or stands on another branch. */
const assertReviewTreeIsOurs = () => {
    let common = inw('rev-parse', '--git-common-dir');
    if (!path.isAbsolute(common)) common = path.resolve(wt, common);
    const ours = fs.realpathSync(repo + '/.git');
    if (fs.realpathSync(common) !== ours) {
        refuse(
            'the review worktree path holds a git tree that is not a worktree of the task checkout: its git dir is ' +
                fs.realpathSync(common) +
                ', but it must belong to ' +
                ours +
                ' — remove it by hand if it is truly stale'
        );
    }
    const on = rebaseInProgress() ? rebasedBranch() : inw('branch', '--show-current');
    if (on !== branch) {
        refuse(
            'the review worktree stands on ' +
                (on ? 'branch ' + on : 'a detached HEAD') +
                ' instead of its branch ' +
                branch +
                ' — a resumed job must never run in the wrong checkout'
        );
    }
};

/** Links a fresh review worktree on its branch, created from the snapshot when the branch is new. */
const addReviewWorktree = () => {
    // Built beside its path and moved in, so a kill midway leaves a build directory the next claim
    // removes, never a worktree with a git dir and half a checkout.
    const build = buildDirOf(wt);
    discardTree(build);
    discardTree(wt);
    git('worktree', 'prune');
    building = build;
    try {
        try {
            git('worktree', 'add', build, branch);
        } catch {
            git('worktree', 'add', '-b', branch, build, /** @type {string} */ (reviewRef));
        }
        git('worktree', 'move', build, wt);
    } catch (e) {
        discardTree(build);
        git('worktree', 'prune');
        refuse('the review snapshot ' + reviewRef + ' could not be checked out: ' + detail(e, GIT_ERROR_MAX_LENGTH));
    }
    building = null;
};

/** A REVIEW claim: a linked worktree of the task's checkout, at its snapshot. */
const syncReview = () => {
    if (present(wt + '/.git') && inw('rev-parse', '--is-inside-work-tree') === 'true') {
        assertReviewTreeIsOurs();
        // A worktree without its index is an interrupted creation, and nobody's work: built again.
        if (missingIndex()) {
            addReviewWorktree();
        }
        return synced();
    }
    if (present(wt + '/.git')) {
        refuse(
            'the worktree path exists and holds a git tree this sync did not create; remove it by hand if it is truly stale: ' +
                wt
        );
    }
    addReviewWorktree();
    synced();
};

/** A RESTORE claim: the existing tree, kept exactly as the run before it left it. */
const syncRestore = () => {
    if (!present(wt + '/.git')) {
        refuse(
            'the task checkout ' +
                wt +
                ' does not exist on the task volume — there is nothing to continue, and a follow-up is never ' +
                'restarted fresh off the remote default (re-queue the task to start it over)',
            KIND_BRANCH_UNRESTORABLE
        );
    }
    if (missingIndex()) {
        refuse(
            'the task checkout ' +
                wt +
                ' has no index: its creation was interrupted, so it cannot be continued (re-queue the task to start it over)',
            KIND_BRANCH_UNRESTORABLE
        );
    }
    // The checkout is task-owned, so any named branch the run left it on is the task's work (publish
    // pushes it too); only a detached HEAD names none. A stopped rebase detaches HEAD; the branch it
    // is rebasing is the one it stands on.
    const on = rebaseInProgress() ? rebasedBranch() : inw('branch', '--show-current');
    if (!on) {
        refuse(
            'the task checkout ' +
                wt +
                ' stands on a detached HEAD: a resumed job continues on the branch the run left it on, and a ' +
                'detached HEAD names none (re-queue the task to start it over)',
            KIND_BRANCH_UNRESTORABLE
        );
    }
    if (rebaseInProgress() || unmergedPaths().length) handOver();
    else synced();
};

/** The remote's default branch name, learned from the clone's HEAD (or the first branch of a once-empty remote). */
const defaultBranch = () => {
    try {
        return git('symbolic-ref', 'refs/remotes/origin/HEAD').replace('refs/remotes/origin/', '');
    } catch {
        try {
            git('remote', 'set-head', 'origin', '--auto');
            return git('symbolic-ref', 'refs/remotes/origin/HEAD').replace('refs/remotes/origin/', '');
        } catch {
            return 'main';
        }
    }
};

/** Clones the remote default branch CLONE_DEPTH deep (single-branch, no tags, no checkout) into `dest`. */
/** @param {string} dest */
const cloneInto = (dest) =>
    execFileSync(
        'git',
        [
            'clone',
            '--depth',
            String(CLONE_DEPTH),
            '--single-branch',
            '--no-tags',
            '--no-checkout',
            '--config',
            'core.sharedRepository=group',
            '--origin',
            'origin',
            '--',
            remote,
            dest,
        ],
        { cwd: path.dirname(dest), encoding: 'utf8' }
    );

/** @param {string} name */
const trackingSpec = (name) => '+refs/heads/' + name + ':refs/remotes/origin/' + name;

/**
 * Whether the remote has branch `name`: one `ls-remote --exit-code`. Only git's exit 2 is a
 * confirmed "no"; an exit-0 answer must name exactly refs/heads/<name> with an object id. Anything else
 * (an empty or malformed answer, a transport failure) throws: an unconfirmed read never decides a branch
 * is absent, which would refuse a base as missing or start a resumed task without its pushed commits.
 */
/** @param {string} name */
const remoteHasBranch = (name) => {
    let out = '';
    const ask = () => (out = git('ls-remote', '--exit-code', '--heads', 'origin', 'refs/heads/' + name));
    if (!yesNo(ask, 2)) return false;
    const exact = out.split('\n').some((line) => {
        const fields = line.split('\t');
        return (
            fields.length === 2 &&
            /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(fields[0]) &&
            fields[1] === 'refs/heads/' + name
        );
    });
    if (exact) return true;
    throw new Error(
        'inconclusive branch listing for refs/heads/' + name + ': ' + JSON.stringify(out.slice(0, LISTING_PREVIEW_MAX))
    );
};

/**
 * Fetches the branches this tree tracks — the remote default, the claim's base and the task branch —
 * by explicit refspec after a confirmed ls-remote each (`remoteHasBranch`), never a configured one: a configured refspec naming a
 * branch the remote lacks makes every later fetch fatal. Only a just-cloned tree (`freshClone`, before
 * any deepen) fetches CLONE_DEPTH deep; an existing tree fetches with no --depth at all, because a
 * shallow boundary is repository-wide and a depth on any ref would cut history an earlier deepen
 * fetched. A confirmed absence only skips the fetch: no tracking ref is ever deleted here.
 */
/** @param {boolean} freshClone */
const fetchTracked = (freshClone) => {
    const names = [...new Set([defaultBranch(), baseBranch, branch].filter(Boolean))];
    const onRemote = names.filter((n) => remoteHasBranch(n));
    if (onRemote.length === 0) return;
    const depth = freshClone ? ['--depth', String(CLONE_DEPTH)] : [];
    git('fetch', '--no-tags', ...depth, 'origin', ...onRemote.map(trackingSpec));
};

/** Whether HEAD and origin/<base> share a fetched commit. */
/** @param {string} base */
const meetsBase = (base) => yesNo(() => git('merge-base', 'HEAD', 'origin/' + base));

const isShallow = () => git('rev-parse', '--is-shallow-repository') === 'true';

/**
 * A shallow tree whose HEAD and base meet nowhere in the fetched history (the base moved past the
 * clone depth, or a resumed branch forked further back) is deepened DEEPEN_FIRST, then twice as much,
 * DEEPEN_ROUNDS times, then unshallowed: the rebase, the merge-conflict probe, the PR summary and the
 * git probe all need their merge base. The agent holds no token and cannot deepen it later.
 */
/** @param {string} base */
const ensureMergeBase = (base) => {
    const specs = [...new Set([base, branch])].filter((n) => hasRemoteRef(n)).map(trackingSpec);
    let step = DEEPEN_FIRST;
    for (let round = 0; round < DEEPEN_ROUNDS; round += 1, step *= 2) {
        if (!isShallow() || meetsBase(base)) return;
        git('fetch', '--no-tags', '--deepen=' + step, 'origin', ...specs);
    }
    if (isShallow() && !meetsBase(base)) {
        git('fetch', '--no-tags', '--unshallow', 'origin', ...specs);
    }
};

/** Rebases an existing tree onto the base, on the named branch it stands on (the task branch from its base or a detached HEAD); a conflicted tree is handed over. */
/**
 * @param {string} base
 * @param {boolean} hasBase
 */
const rebaseExisting = (base, hasBase) => {
    // An existing tree over an empty remote has no new base to rebase onto: it is left as it is.
    if (!hasBase) return synced();
    // A tree a previous attempt left conflicted is handed over as it is: a second rebase would
    // refuse to start over its markers.
    if (rebaseInProgress() || unmergedPaths().length) return handOver();
    // A tree on a named branch other than its base stays on it, as publish pushes it; one on its base, or on
    // a detached HEAD, is put on the task branch.
    const on = inw('branch', '--show-current');
    if (!on || on === base) {
        if (hasLocalRef(branch)) {
            inwFetching('checkout', branch);
        } else {
            inwFetching('checkout', '-b', branch, hasRemoteRef(branch) ? 'origin/' + branch : 'origin/' + base);
        }
    }
    ensureMergeBase(base);
    startedRebase = true;
    try {
        inwFetching('rebase', '--autostash', 'origin/' + base);
    } catch (e) {
        // A conflicted rebase stays in place for the agent; any other failure is a refusal.
        if (unmergedPaths().length) return handOver();
        refuse('the task checkout could not be rebased onto origin/' + base + ': ' + detail(e, GIT_ERROR_MAX_LENGTH));
    }
    // The rebase succeeded; the reapplied autostash left markers (and is kept for recovery).
    if (unmergedPaths().length) return handOver();
    synced();
};

let resolvedBase = '';
/** The base the tree starts from: the claim's named branch, else the remote default; a named base the remote lacks is refused. */
const resolveBase = () => {
    const base = baseBranch || defaultBranch();
    const hasBase = hasRemoteRef(base);
    resolvedBase = hasBase ? base : '';
    if (baseBranch && !hasBase) {
        refuse(
            'the base branch origin/' +
                base +
                ' does not exist on the remote; create it, or base the task on a branch that does',
            KIND_MISSING_BASE_BRANCH
        );
    }
    return { base, hasBase };
};

// What the remote answers for a commit it does not have: the only answers that are a verdict, never a network fault.
// A read-only thread's commit is final only in the remote's own words, never in what git says of the local objects.
const REMOTE_LACKS = /not our ref|couldn't find remote ref|unadvertised object/i;
const ABSENT_OBJECT = readOnly ? REMOTE_LACKS : new RegExp(REMOTE_LACKS.source + '|did not match any|bad object', 'i');

/** @param {string} sha */
const hasCommit = (sha) => yesNo(() => git('rev-parse', '--verify', '--quiet', sha + '^{commit}'));

/** The start commit is in the fresh clone: fetched by sha when it is missing, refused only when the remote confirms it lacks it. */
const ensureStartCommit = () => {
    if (!FULL_SHA.test(startRevision)) {
        refuse(
            'START_REVISION is not a full commit sha: ' + startRevision.slice(0, LISTING_PREVIEW_MAX),
            KIND_MISSING_START_REVISION
        );
    }
    if (hasCommit(startRevision)) return;
    try {
        inwFetching('fetch', '--no-tags', '--depth=' + CLONE_DEPTH, 'origin', startRevision);
        // Said to have worked: were the commit still missing, the checkout below fails without a `kind`.
        if (readOnly) return;
    } catch (e) {
        if (!ABSENT_OBJECT.test(detail(e, SYNC_ERROR_MAX_LENGTH))) throw e;
    }
    if (hasCommit(startRevision)) return;
    refuse('the start revision ' + startRevision + ' is not on the remote', KIND_MISSING_START_REVISION);
};

/** Refused only where the remote confirms it has no ref at all; a default branch that is merely unborn or unread is a failure. */
const refuseEmpty = () => {
    if (yesNo(() => git('ls-remote', '--exit-code', 'origin'), 2))
        throw new Error("the remote's default branch has no commit that could be read");
    refuse('the repository has no commit, so a read-only task has nothing to start from', KIND_EMPTY_REPOSITORY);
};

/** A tree that is the thread's own start or work: nothing is fetched, rebased or switched, whatever the remote did since. */
const keepStartTree = () => {
    excludeFactoryState();
    if (keepTree) resolvedBase = baseBranch || defaultBranch();
    if (rebaseInProgress() || unmergedPaths().length) return handOver();
    synced();
};

/**
 * A fresh tree, built whole beside its path and moved in by one rename: a kill at any step leaves a
 * build directory the next claim removes, never a git dir with half a checkout where the task's tree
 * belongs. A path that holds something this sync did not create is REFUSED, never deleted.
 */
const createTree = () => {
    const final = wt;
    if (present(final)) {
        refuse(
            'the checkout path exists and holds something this sync did not create; remove it by hand if it is truly stale: ' +
                final
        );
    }
    const build = buildDirOf(final);
    discardTree(build);
    building = build;
    cloneInto(build);
    repo = build;
    wt = build;
    // The transfer was single-branch; the config returns to the standard glob so a later push records its tracking ref.
    git('config', 'remote.origin.fetch', TRACKING_GLOB);
    excludeFactoryState();
    fetchTracked(true);
    if (startRevision) {
        ensureStartCommit();
        inwFetching('checkout', '-b', branch, startRevision);
    } else {
        const { base, hasBase } = resolveBase();
        if (hasRemoteRef(branch)) inwFetching('checkout', '-b', branch, 'origin/' + branch);
        else if (hasBase) inwFetching('checkout', '-b', branch, 'origin/' + base);
        else if (keepTree) refuseEmpty();
        else startUnborn();
        if (hasBase) ensureMergeBase(base);
    }
    repo = final;
    wt = final;
    fs.renameSync(build, final);
    building = null;
    synced();
};

/**
 * An existing git dir with no index and nothing else in it is an interrupted creation of an older
 * sync: no work is in it, so it is removed and built again. One holding files is refused, never touched.
 */
const discardInterruptedTree = () => {
    if (!missingIndex()) return false;
    if (fs.readdirSync(wt).some((name) => name !== '.git')) {
        refuse(
            'the task checkout ' +
                wt +
                ' has no index and holds files: an interrupted checkout that may carry work; remove it by hand if it is truly stale'
        );
    }
    discardTree(wt);
    return true;
};

/** A STARTING claim: build the tree when absent, fetch and rebase it when present. */
const syncStarting = () => {
    if (!present(wt + '/.git') || discardInterruptedTree()) return createTree();
    if (startRevision || keepTree) return keepStartTree();
    fetchTracked(false);
    excludeFactoryState();
    const { base, hasBase } = resolveBase();
    return rebaseExisting(base, hasBase);
};

try {
    if (review) syncReview();
    else if (restore) syncRestore();
    else syncStarting();
} catch (e) {
    fail('checkout sync failed: ' + detail(e, SYNC_ERROR_MAX_LENGTH));
}
