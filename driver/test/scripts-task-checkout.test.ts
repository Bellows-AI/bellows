import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SYNC_FAILURE_KINDS } from '../src/publish/publish.js';
import {
    git,
    hasGit,
    importEmptyCommits,
    runScript,
    SCRIPT_IDENTITY,
    setupWorktreeFixture,
} from './fixtures/git-worktree-support.js';

/**
 * The task checkout script against real git, offline: the clone, the retry, and the
 * deterministic refusals that carry a `kind`. A conflict is no refusal: it is handed to the agent with its paths.
 */
describe.skipIf(!hasGit())('the task checkout script', () => {
    const fx = setupWorktreeFixture();

    it('names an unrestorable branch and the re-queue that fixes it', () => {
        const result = fx.restore();

        expect(result).toMatchObject({ ok: false, kind: 'branch_unrestorable' });
        expect(result.reason).toContain(fx.checkout());
        expect(result.reason).toContain('re-queue the task');
    });

    it('clones the remote into the task’s own checkout, on the task branch at the remote default', () => {
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });

        expect(git(fx.checkout(), 'branch', '--show-current')).toBe(fx.branch());
        expect(git(fx.checkout(), 'rev-parse', 'HEAD')).toBe(git(fx.work(), 'rev-parse', 'HEAD'));
        expect(readFileSync(join(fx.checkout(), 'README.md'), 'utf8')).toBe('# factory\n');
        // An independent clone: its git dir is its own, never a linked worktree's gitdir file.
        expect(statSync(join(fx.checkout(), '.git')).isDirectory()).toBe(true);
        expect(git(fx.checkout(), 'remote', 'get-url', 'origin')).toBe(`file://${fx.bare()}`);
    });

    it('is idempotent: a second sync rebases the checkout onto the new default', () => {
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });
        fx.commitIn(fx.checkout(), 'TASK.md', 'task work\n', 'the task commit');
        fx.pushToOrigin('NEWS.md', 'upstream news\n', 'upstream moves on');

        expect(fx.sync()).toMatchObject({ ok: true, reason: null });

        expect(git(fx.checkout(), 'log', '--format=%s')).toContain('the task commit');
        expect(existsSync(join(fx.checkout(), 'NEWS.md'))).toBe(true);
        expect(git(fx.checkout(), 'merge-base', 'HEAD', 'origin/main')).toBe(git(fx.work(), 'rev-parse', 'main'));
    });

    it('reports the clone’s commit as head and the remote default as base', () => {
        const verdict = fx.sync();
        const tip = git(fx.work(), 'rev-parse', 'HEAD');

        expect(verdict.head).toBe(tip);
        expect(verdict.base).toBe(tip);
    });

    it('a starting sync records its start commit once in the git dir', () => {
        const marker = () => join(fx.checkout(), git(fx.checkout(), 'rev-parse', '--git-path', 'factory-start'));
        const first = fx.sync();
        expect(readFileSync(marker(), 'utf8')).toBe(`${first.head}\n`);

        fx.pushToOrigin('NEWS.md', 'upstream news\n', 'upstream moves on');
        const second = fx.sync();

        expect(second.head).not.toBe(first.head);
        expect(readFileSync(marker(), 'utf8')).toBe(`${first.head}\n`);
        rmSync(marker());
        expect(fx.restore()).toMatchObject({ ok: true });
        expect(existsSync(marker())).toBe(false);
    });

    it('reports head past base after a rebase onto the moved default', () => {
        expect(fx.sync()).toMatchObject({ ok: true });
        fx.commitIn(fx.checkout(), 'TASK.md', 'task work\n', 'the task commit');
        fx.pushToOrigin('NEWS.md', 'upstream news\n', 'upstream moves on');

        const verdict = fx.sync();

        expect(verdict.base).toBe(git(fx.work(), 'rev-parse', 'main'));
        expect(verdict.head).toBe(git(fx.checkout(), 'rev-parse', 'HEAD'));
        expect(verdict.head).not.toBe(verdict.base);
    });

    it('omits head and base on a restore claim', () => {
        expect(fx.sync()).toMatchObject({ ok: true });

        const verdict = fx.restore();

        expect(verdict).toMatchObject({ ok: true, reason: null });
        expect(verdict).not.toHaveProperty('head');
        expect(verdict).not.toHaveProperty('base');
    });

    it('omits head and base when the sync hands a conflict to the agent', () => {
        expect(fx.sync()).toMatchObject({ ok: true });
        fx.commitIn(fx.checkout(), 'README.md', 'mine\n', 'mine');
        fx.pushToOrigin('README.md', 'theirs\n', 'theirs');

        const verdict = fx.sync();

        expect(verdict).toMatchObject({ ok: true, conflicts: ['README.md'] });
        expect(verdict).not.toHaveProperty('head');
        expect(verdict).not.toHaveProperty('base');
    });

    describe('an existing tree on a branch of the agent’s own', () => {
        const AGENT = 'factory/agent-work';
        const agentBranch = (): void => {
            expect(fx.sync()).toMatchObject({ ok: true });
            git(fx.checkout(), 'switch', '-c', AGENT);
            fx.commitIn(fx.checkout(), 'README.md', 'agent readme\n', 'agent work');
        };

        it('rebases the agent’s own branch onto the new default, never switching off it', () => {
            agentBranch();
            const taskRef = git(fx.checkout(), 'rev-parse', fx.branch());
            fx.pushToOrigin('NEWS.md', 'upstream news\n', 'upstream moves on');

            expect(fx.sync()).toMatchObject({ ok: true, reason: null });

            expect(git(fx.checkout(), 'branch', '--show-current')).toBe(AGENT);
            expect(git(fx.checkout(), 'log', '--format=%s')).toContain('agent work');
            expect(git(fx.checkout(), 'merge-base', 'HEAD', 'origin/main')).toBe(git(fx.work(), 'rev-parse', 'main'));
            expect(git(fx.checkout(), 'rev-parse', fx.branch())).toBe(taskRef);
        });

        it('keeps a dirty agent branch and its edits through the sync', () => {
            agentBranch();
            fx.pushToOrigin('NEWS.md', 'upstream news\n', 'upstream moves on');
            writeFileSync(join(fx.checkout(), 'README.md'), 'uncommitted edit\n');

            expect(fx.sync()).toMatchObject({ ok: true, reason: null });

            expect(git(fx.checkout(), 'branch', '--show-current')).toBe(AGENT);
            expect(readFileSync(join(fx.checkout(), 'README.md'), 'utf8')).toBe('uncommitted edit\n');
        });

        it('puts a tree left on the default branch back on the task branch', () => {
            expect(fx.sync()).toMatchObject({ ok: true });
            git(fx.checkout(), 'switch', 'main');
            fx.pushToOrigin('NEWS.md', 'upstream news\n', 'upstream moves on');

            expect(fx.sync()).toMatchObject({ ok: true, reason: null });

            expect(git(fx.checkout(), 'branch', '--show-current')).toBe(fx.branch());
        });

        it('surfaces git’s own error, kindless, when a dirty tree cannot switch to the task branch', () => {
            expect(fx.sync()).toMatchObject({ ok: true });
            fx.commitIn(fx.checkout(), 'README.md', 'task readme\n', 'task work');
            git(fx.checkout(), 'switch', 'main');
            fx.pushToOrigin('NEWS.md', 'upstream news\n', 'upstream moves on');
            writeFileSync(join(fx.checkout(), 'README.md'), 'uncommitted edit\n');

            const result = fx.sync();

            expect(result.ok).toBe(false);
            expect(result).not.toHaveProperty('kind');
            expect(result.reason).toContain('would be overwritten');
            expect(result.reason).not.toContain('already exists');
        });
    });

    it('refuses a path that holds something this sync did not create, deleting nothing', () => {
        mkdirSync(fx.checkout(), { recursive: true });
        writeFileSync(join(fx.checkout(), 'PRECIOUS.md'), 'uncommitted work\n');

        const result = fx.sync();

        expect(result.ok).toBe(false);
        expect(result.reason).toContain('holds something this sync did not create');
        expect(readFileSync(join(fx.checkout(), 'PRECIOUS.md'), 'utf8')).toBe('uncommitted work\n');
    });

    it('starts a fresh volume from the branch the thread already pushed, not from main', () => {
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });
        fx.commitIn(fx.checkout(), 'KEPT.md', 'kept work\n', 'kept committed work');
        git(fx.checkout(), 'push', 'origin', fx.branch());
        rmSync(fx.checkout(), { recursive: true });

        expect(fx.sync()).toMatchObject({ ok: true, reason: null });

        expect(git(fx.checkout(), 'branch', '--show-current')).toBe(fx.branch());
        expect(git(fx.checkout(), 'log', '--format=%s')).toContain('kept committed work');
    });

    it('rebases a checkout with uncommitted edits by autostash, and keeps the edits', () => {
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });
        fx.pushToOrigin('NEWS.md', 'upstream news\n', 'upstream moves on');
        writeFileSync(join(fx.checkout(), 'README.md'), 'an agent was here\n');

        expect(fx.sync()).toMatchObject({ ok: true, reason: null });

        expect(git(fx.checkout(), 'merge-base', 'HEAD', 'origin/main')).toBe(git(fx.work(), 'rev-parse', 'main'));
        expect(readFileSync(join(fx.checkout(), 'README.md'), 'utf8')).toBe('an agent was here\n');
    });

    it('keeps the uncommitted edits when the autostash rebase conflicts with upstream', () => {
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });
        fx.commitIn(fx.checkout(), 'TASK.md', 'task work\n', 'the task commit');
        writeFileSync(join(fx.checkout(), 'README.md'), 'an agent was here\n');
        fx.pushToOrigin('README.md', 'upstream rewrites the readme\n', 'conflicting upstream commit');

        expect(fx.sync()).toMatchObject({ ok: true, reason: null, conflicts: ['README.md'] });
        expect(readFileSync(join(fx.checkout(), 'README.md'), 'utf8')).toContain('an agent was here');
        expect(git(fx.checkout(), 'stash', 'list')).toContain('autostash');
    });

    it('git-ignores the .factory/ state namespace, once', () => {
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });

        const exclude = readFileSync(join(fx.checkout(), '.git', 'info', 'exclude'), 'utf8');
        expect(exclude.split('\n').filter((line) => line === '/.factory/')).toHaveLength(1);
        mkdirSync(join(fx.checkout(), '.factory'), { recursive: true });
        writeFileSync(join(fx.checkout(), '.factory', 'merge-conflict-probe.json'), '{}\n');
        expect(git(fx.checkout(), 'status', '--porcelain')).toBe('');
    });

    it('pins the failure kinds the driver reads', () => {
        const source = readFileSync(join(import.meta.dirname, '..', 'src', 'scripts', 'task-checkout.cjs'), 'utf8');
        for (const kind of SYNC_FAILURE_KINDS) expect(source).toContain(`'${kind}'`);
    });

    it('keeps the rebase the agent left stopped when the fetch fails', () => {
        expect(fx.sync()).toMatchObject({ ok: true });
        git(fx.checkout(), 'branch', 'side');
        fx.commitIn(fx.checkout(), 'README.md', 'mine\n', 'mine');
        git(fx.checkout(), 'switch', 'side');
        fx.commitIn(fx.checkout(), 'README.md', 'theirs\n', 'theirs');
        git(fx.checkout(), 'switch', fx.branch());
        expect(() => git(fx.checkout(), 'rebase', 'side')).toThrow();
        git(fx.checkout(), 'remote', 'set-url', 'origin', 'file:///nonexistent');

        expect(fx.sync()).toMatchObject({ ok: false });

        expect(existsSync(join(git(fx.checkout(), 'rev-parse', '--absolute-git-dir'), 'rebase-merge'))).toBe(true);
        expect(readFileSync(join(fx.checkout(), 'README.md'), 'utf8')).toContain('<<<<<<<');
    });

    describe('hands a conflict to the agent instead of refusing the run (issue #661)', () => {
        const conflictedRebase = (): void => {
            expect(fx.sync()).toMatchObject({ ok: true });
            fx.commitIn(fx.checkout(), 'README.md', 'mine\n', 'mine');
            fx.pushToOrigin('README.md', 'theirs\n', 'theirs');
        };

        it('leaves the conflicted rebase in place and names the paths', () => {
            conflictedRebase();

            const result = fx.sync();

            expect(result).toMatchObject({ ok: true, reason: null, conflicts: ['README.md'] });
            expect(result).not.toHaveProperty('kind');
            expect(git(fx.checkout(), 'diff', '--name-only', '--diff-filter=U')).toBe('README.md');
            expect(existsSync(git(fx.checkout(), 'rev-parse', '--absolute-git-dir') + '/rebase-merge')).toBe(true);
        });

        it('hands over the tree a previous attempt left conflicted, without rebasing again', () => {
            conflictedRebase();
            fx.sync();

            const again = fx.sync();

            expect(again).toMatchObject({ ok: true, reason: null, conflicts: ['README.md'] });
            expect(readFileSync(join(fx.checkout(), 'README.md'), 'utf8')).toContain('<<<<<<<');
        });

        it('syncs clean again once the agent has resolved and continued the rebase', () => {
            conflictedRebase();
            fx.sync();

            writeFileSync(join(fx.checkout(), 'README.md'), 'resolved\n');
            git(fx.checkout(), 'add', 'README.md');
            const continued = execFileSync('git', ['rebase', '--continue'], {
                cwd: fx.checkout(),
                encoding: 'utf8',
                env: { ...process.env, ...SCRIPT_IDENTITY, GIT_EDITOR: 'true' },
            });

            expect(continued).toContain('mine');
            expect(git(fx.checkout(), 'branch', '--show-current')).toBe(fx.branch());
            expect(fx.sync()).toMatchObject({ ok: true, reason: null });
            expect(fx.sync()).not.toHaveProperty('conflicts');
        });

        it('reports the conflict a continuation claim finds in the tree', () => {
            conflictedRebase();
            fx.sync();

            expect(fx.restore()).toMatchObject({ ok: true, reason: null, conflicts: ['README.md'] });
        });
    });
});

describe.skipIf(!hasGit())('the task checkout script (START_REVISION)', () => {
    const fx = setupWorktreeFixture();
    const headOfOrigin = () => git(fx.work(), 'rev-parse', 'HEAD');
    const syncAt = (sha: string) => runScript({ ...fx.syncEnv(), START_REVISION: sha });
    const MISSING = '0123456789abcdef0123456789abcdef01234567';

    it('creates the checkout at START_REVISION, not at the remote default', () => {
        const start = headOfOrigin();
        fx.pushToOrigin('NEWS.md', 'news\n', 'main moves on');

        expect(syncAt(start)).toMatchObject({ ok: true, reason: null });

        expect(git(fx.checkout(), 'rev-parse', 'HEAD')).toBe(start);
        expect(git(fx.checkout(), 'branch', '--show-current')).toBe(fx.branch());
        expect(existsSync(join(fx.checkout(), 'NEWS.md'))).toBe(false);
    });

    it('fetches a start revision older than the clone depth', () => {
        const start = headOfOrigin();
        importEmptyCommits(fx.work(), 'bulk', 60);
        git(fx.work(), 'merge', '--ff-only', 'bulk');
        git(fx.work(), 'branch', '-D', 'bulk');
        git(fx.work(), 'push', 'origin', 'main');

        expect(syncAt(start)).toMatchObject({ ok: true });
        expect(git(fx.checkout(), 'rev-parse', 'HEAD')).toBe(start);
    });

    it('keeps a present tree whatever the remote did since', () => {
        const start = headOfOrigin();
        expect(syncAt(start)).toMatchObject({ ok: true });
        fx.commitIn(fx.checkout(), 'TASK.md', 'task work\n', 'the task commit');
        writeFileSync(join(fx.checkout(), 'SCRATCH.md'), 'mid-edit\n');
        fx.pushToOrigin('NEWS.md', 'news\n', 'main moves on');
        const before = git(fx.checkout(), 'rev-parse', 'HEAD');

        expect(syncAt(start)).toMatchObject({ ok: true, reason: null });

        expect(git(fx.checkout(), 'rev-parse', 'HEAD')).toBe(before);
        expect(git(fx.checkout(), 'log', '--format=%s')).toContain('the task commit');
        expect(readFileSync(join(fx.checkout(), 'SCRATCH.md'), 'utf8')).toBe('mid-edit\n');
        expect(existsSync(join(fx.checkout(), 'NEWS.md'))).toBe(false);
    });

    it('refuses a start revision the remote lacks as missing_start_revision', () => {
        const result = syncAt(MISSING);

        expect(result).toMatchObject({ ok: false, kind: 'missing_start_revision' });
        expect(result.reason).toContain(MISSING);
        expect(existsSync(fx.checkout())).toBe(false);
    });

    it('refuses a malformed START_REVISION', () => {
        expect(syncAt('main')).toMatchObject({ ok: false, kind: 'missing_start_revision' });
        expect(existsSync(fx.checkout())).toBe(false);
    });

    it('starts at the revision although the claim base branch is gone', () => {
        const start = headOfOrigin();

        expect(runScript({ ...fx.syncEnv(), START_REVISION: start, BASE_BRANCH: 'deleted-branch' })).toMatchObject({
            ok: true,
            reason: null,
        });
        expect(git(fx.checkout(), 'rev-parse', 'HEAD')).toBe(start);
    });
});

/** KEEP_TREE: a read-only thread none of whose agents started. The commit it reports is the one its thread stays on. */
describe.skipIf(!hasGit())('the first checkout of a read-only thread', () => {
    const fx = setupWorktreeFixture();
    const HTTP_LIKE_FAILURE = 'file:///nonexistent/remote.git';
    const first = (over: Record<string, string> = {}) => runScript({ ...fx.syncEnv(), KEEP_TREE: '1', ...over });
    const tip = () => git(fx.work(), 'rev-parse', 'HEAD');
    const marker = () => join(fx.checkout(), '.git', 'factory-start');

    it('checks out the tip of the base branch and reports its commit', () => {
        expect(first()).toMatchObject({ ok: true, head: tip(), base: tip() });
        expect(readFileSync(marker(), 'utf8').trim()).toBe(tip());
    });

    it('keeps a tree already there and reports its commit, on a branch that has moved', () => {
        const start = tip();
        first();
        fx.pushToOrigin('NEWS.md', 'news\n', 'main moves on');
        expect(tip()).not.toBe(start);

        expect(first()).toMatchObject({ ok: true, head: start });
        expect(git(fx.checkout(), 'rev-parse', 'HEAD')).toBe(start);
        expect(existsSync(join(fx.checkout(), 'NEWS.md'))).toBe(false);
    });

    it('needs no remote for a tree already there', () => {
        const start = tip();
        first();
        git(fx.checkout(), 'remote', 'set-url', 'origin', HTTP_LIKE_FAILURE);
        expect(first({ REMOTE: HTTP_LIKE_FAILURE })).toMatchObject({ ok: true, head: start, base: start });
    });

    it('reports the commit of a tree whose creation was cut before it was written down', () => {
        const start = tip();
        first();
        rmSync(marker());
        fx.pushToOrigin('NEWS.md', 'news\n', 'main moves on');
        expect(first()).toMatchObject({ ok: true, head: start });
        expect(readFileSync(marker(), 'utf8').trim()).toBe(start);
    });

    it('reports the commit written down, not where the tree stands, and fails on one it cannot read', () => {
        const start = tip();
        first();
        fx.commitIn(fx.checkout(), 'X.md', 'x\n', 'a commit no agent made');
        expect(first()).toMatchObject({ ok: true, head: start });
        for (const content of ['', 'main\n', `${'0'.repeat(40)}\n`]) {
            writeFileSync(marker(), content);
            const answer = first();
            expect([content, answer.ok, 'kind' in answer]).toEqual([content, false, false]);
            expect(answer.reason).toContain('factory-start');
        }
        rmSync(marker());
        mkdirSync(marker());
        expect(first()).toMatchObject({ ok: false });
    });

    it('starts from the base branch the claim names, and refuses one the remote lacks', () => {
        git(fx.work(), 'checkout', '-b', 'develop');
        fx.commitIn(fx.work(), 'D.md', 'd\n', 'on develop');
        git(fx.work(), 'push', 'origin', 'develop');
        expect(first({ BASE_BRANCH: 'develop' })).toMatchObject({ ok: true, head: tip() });
        rmSync(fx.checkout(), { recursive: true });
        expect(first({ BASE_BRANCH: 'gone' })).toMatchObject({ ok: false, kind: 'missing_base_branch' });
    });

    it('refuses an empty repository with that reason and leaves no tree', () => {
        rmSync(fx.bare(), { recursive: true });
        execFileSync('git', ['init', '--bare', '-b', 'main', fx.bare()]);
        const answer = first();
        expect(answer).toMatchObject({ ok: false, kind: 'empty_repository' });
        expect(answer.reason).toContain('no commit');
        expect(SYNC_FAILURE_KINDS).toContain('empty_repository');
        expect(existsSync(fx.checkout())).toBe(false);
    });

    it('a failed fetch of a recorded commit is no verdict, an absent one is', () => {
        const absent = '0123456789'.repeat(4);
        expect(runScript({ ...fx.syncEnv(), START_REVISION: absent })).toMatchObject({
            ok: false,
            kind: 'missing_start_revision',
        });
        const unreachable = runScript({ ...fx.syncEnv(), START_REVISION: tip(), REMOTE: HTTP_LIKE_FAILURE });
        expect([unreachable.ok, 'kind' in unreachable]).toEqual([false, false]);
    });
});
