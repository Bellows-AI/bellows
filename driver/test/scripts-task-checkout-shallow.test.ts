import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
    git,
    hasGit,
    importEmptyCommits,
    runScript,
    setupWorktreeFixture,
    silentLsRemote,
} from './fixtures/git-worktree-support.js';

/**
 * The checkout sync clones a fresh task tree shallow, single-branch and tag-free, fetches the claim's
 * base and the task branch by explicit refspec, and deepens until HEAD meets its base.
 */
describe.skipIf(!hasGit())('the task checkout script (a shallow clone)', () => {
    const fx = setupWorktreeFixture();

    const originRefs = () =>
        git(fx.checkout(), 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin').split('\n');

    /** Appends `count` empty commits to the origin's main and pushes them: fast-import cannot extend the branch it starts from, so they land on `bulk` and main fast-forwards. */
    const grow = (count: number): void => {
        importEmptyCommits(fx.work(), 'bulk', count);
        git(fx.work(), 'merge', '--ff-only', 'bulk');
        git(fx.work(), 'branch', '-D', 'bulk');
        git(fx.work(), 'push', 'origin', 'main');
    };

    it('clones 50 commits of the default branch alone, with no tags and no blob filter', () => {
        grow(120);
        git(fx.work(), 'tag', 'v1');
        git(fx.work(), 'push', 'origin', 'v1', 'main:refs/heads/other');
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });
        expect(git(fx.checkout(), 'rev-parse', '--is-shallow-repository')).toBe('true');
        expect(git(fx.checkout(), 'rev-list', '--count', 'HEAD')).toBe('50');
        expect(git(fx.checkout(), 'tag')).toBe('');
        expect(originRefs()).toEqual(['refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
        expect(() => git(fx.checkout(), 'config', 'remote.origin.promisor')).toThrow();
    });

    it('fetches the claim base and the pushed task branch beside the default', () => {
        git(fx.work(), 'push', 'origin', 'main:refs/heads/batch-sandbox');
        git(fx.work(), 'switch', '-c', fx.branch());
        fx.commitIn(fx.work(), 'TASK.md', 'task work\n', 'the task commit');
        git(fx.work(), 'push', 'origin', fx.branch());
        git(fx.work(), 'switch', 'main');
        expect(runScript({ ...fx.syncEnv(), BASE_BRANCH: 'batch-sandbox' })).toMatchObject({ ok: true, reason: null });
        expect(originRefs()).toEqual([
            'refs/remotes/origin/HEAD',
            'refs/remotes/origin/batch-sandbox',
            `refs/remotes/origin/${fx.branch()}`,
            'refs/remotes/origin/main',
        ]);
        expect(git(fx.checkout(), 'rev-parse', 'HEAD')).toBe(git(fx.checkout(), 'rev-parse', `origin/${fx.branch()}`));
    });

    it('fails without a refusal when the branch listing is empty', () => {
        git(fx.work(), 'push', 'origin', 'main:refs/heads/batch-sandbox');
        const result = runScript({ ...fx.syncEnv(), BASE_BRANCH: 'batch-sandbox', ...silentLsRemote() });
        expect(result.ok).toBe(false);
        expect(result.kind).toBeUndefined();
        expect(result.reason).toContain('inconclusive branch listing');
        expect(existsSync(fx.checkout())).toBe(false);
    });

    it('fails rather than start without the pushed task branch when the listing is empty', () => {
        git(fx.work(), 'switch', '-c', fx.branch());
        fx.commitIn(fx.work(), 'TASK.md', 'task work\n', 'the task commit');
        git(fx.work(), 'push', 'origin', fx.branch());
        git(fx.work(), 'switch', 'main');
        const result = runScript({ ...fx.syncEnv(), ...silentLsRemote() });
        expect(result.ok).toBe(false);
        expect(result.kind).toBeUndefined();
        expect(existsSync(fx.checkout())).toBe(false);
    });

    /** An origin whose task branch forked 120 commits before main's tip, past the clone depth. */
    const forkPastTheDepth = (): string => {
        grow(400);
        const fork = git(fx.work(), 'rev-parse', 'main');
        git(fx.work(), 'switch', '-c', fx.branch());
        fx.commitIn(fx.work(), 'TASK.md', 'task work\n', 'the task commit');
        git(fx.work(), 'push', 'origin', fx.branch());
        git(fx.work(), 'switch', 'main');
        grow(120);
        return fork;
    };

    it('deepens until a resumed task branch meets its base', () => {
        const fork = forkPastTheDepth();
        expect(fx.sync()).toMatchObject({ ok: true });
        expect(git(fx.checkout(), 'merge-base', 'HEAD', 'origin/main')).toBe(fork);
        expect(git(fx.checkout(), 'rev-parse', '--is-shallow-repository')).toBe('true');
    });

    it('rebases a shallow tree onto a base that moved past the clone depth', () => {
        grow(120);
        expect(fx.sync()).toMatchObject({ ok: true });
        expect(git(fx.checkout(), 'rev-parse', '--is-shallow-repository')).toBe('true');
        fx.commitIn(fx.checkout(), 'TASK.md', 'task work\n', 'the task commit');
        grow(120);
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });
        expect(git(fx.checkout(), 'log', '--format=%s')).toContain('the task commit');
        expect(git(fx.checkout(), 'merge-base', 'HEAD', 'origin/main')).toBe(git(fx.work(), 'rev-parse', 'main'));
    });

    it('keeps the deepened history on a re-claim', () => {
        forkPastTheDepth();
        expect(fx.sync()).toMatchObject({ ok: true });
        const deepened = git(fx.checkout(), 'rev-list', '--count', 'origin/main');
        expect(fx.sync()).toMatchObject({ ok: true, reason: null });
        expect(git(fx.checkout(), 'rev-list', '--count', 'origin/main')).toBe(deepened);
    });

    it('unshallows when deepening never finds a merge base', () => {
        grow(4200);
        git(fx.work(), 'switch', '--orphan', fx.branch());
        fx.commitIn(fx.work(), 'TASK.md', 'task work\n', 'the orphan task commit');
        git(fx.work(), 'push', 'origin', fx.branch());
        git(fx.work(), 'switch', '-f', 'main');
        expect(fx.sync()).toMatchObject({ ok: true });
        expect(git(fx.checkout(), 'rev-parse', '--is-shallow-repository')).toBe('false');
    });
});
