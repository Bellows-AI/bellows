import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { pushRecorded } from '../src/publish/publish-pr.js';
import type { BoardJob } from '../src/board/board.js';
import { StepChannelClosed } from '../src/step-control.js';
import {
    PUBLISH_MOVED_REASON,
    type PublishOptions,
    type PublishStep,
    type RunPublishStep,
    checkoutDir,
    publishCheckout,
} from '../src/publish/publish.js';
import { attachmentsDir, TASK_MOUNT } from '../src/task-volume.js';

/**
 * The publish workflow both executors run (`publishCheckout`), over a fake transport: every
 * decision — step order, branch, commit, push, PR reuse, draft, the no-ops, the stale refusal and
 * the failure causes — is pinned here once. docker/ and k8s/ keep one end-to-end
 * publish each plus what only their transport decides (`docker run` argv and env file; step Jobs
 * and the publish Secret).
 */
const USER = '44444444-4444-4444-8444-444444444444';
const ISSUE_JOB = {
    id: '11111111-1111-4111-8111-111111111111',
    command: '/fix https://github.com/Bellows-AI/bellows/issues/10',
    attempts: 1,
    claimSeq: 1,
    leaseToken: '22222222-2222-4222-8222-222222222222',
    leaseExpiresAt: '2026-08-29T12:05:00.000Z',
    executorType: 'claude-code',
    resumeSessionId: null,
    followUp: false,
    userId: USER,
    workspacePath: `bellows/${USER}`,
    repo: 'Bellows-AI/bellows',
    env: { GITHUB_TOKEN: 't0k-3n' } as Record<string, string>,
} as BoardJob;
const WT = `${TASK_MOUNT}/bellows`;
const PR_URL = 'https://github.com/Bellows-AI/bellows/pull/42';
const PLAN_TITLE = '/fix https://github.com/Bellows-AI/bellows/issues/10 (#10)';
const GATES_LINE = 'Published by the factory board after the declared gates passed.';

const DIRTY_ON_MAIN = {
    cloned: true,
    branch: 'main',
    defaultBranch: 'main',
    dirty: true,
    unpushed: 0,
    hasIdentity: false,
};
const ON_TASK_BRANCH = { ...DIRTY_ON_MAIN, branch: 'fix/10', hasIdentity: true, dirty: false };
/** What the PR summarizer answers: what the branch did, not what was asked. */
const SUMMARY = { title: 'Fix the sync re-claim fence', body: '## Commits\n\n- Fix the sync re-claim fence' };

const LANDED = {
    ok: true,
    published: true,
    branch: 'fix/10',
    prUrl: PR_URL,
    reason: null,
    repository: 'Bellows-AI/bellows',
    baseBranch: 'main',
    prNumber: 42,
    cause: null,
};
const nothing = (reason: string) => ({
    ok: true,
    published: false,
    branch: null,
    prUrl: null,
    reason,
    repository: null,
    baseBranch: null,
    prNumber: null,
    cause: null,
});

/** The tree a bound publish stages and, unless a test says a hook moved it, commits. */
const TREE = 't'.repeat(40);

/**
 * A fake transport: the probe answers `state` (then each of `reprobes` in turn), `git switch`
 * without `-c` finds no branch, `gh pr view` finds a PR only when `prExists`, the staged and
 * committed trees answer `trees`, and `fail` rejects a step the way a transport does — with the
 * tool's own words. Every step is recorded, so the flow is the assertion.
 */
const transport = (
    state: Record<string, unknown>,
    opts: {
        prExists?: boolean;
        /** What `gh pr base` answers: the reused PR's state and base. */
        prBase?: string;
        /** What `gh pr draft` answers: the reused PR's state and draft flag; default unread (empty). */
        prDraft?: string;
        summary?: unknown;
        fail?: (step: PublishStep) => string | null;
        /** What the probes after the first answer, in order; the last repeats. Default: `state`. */
        reprobes?: Record<string, unknown>[];
        /** What `git write-tree` and `git rev-parse HEAD^{tree}` answer; default both TREE. */
        trees?: { staged?: string; committed?: string };
    } = {}
) => {
    const steps: PublishStep[] = [];
    let probes = 0;
    const run = async (step: PublishStep): Promise<{ stdout: string }> => {
        steps.push(step);
        const refused = opts.fail?.(step);
        if (refused) throw new Error(refused);
        if (step.label === 'probe') {
            const answer =
                probes === 0 ? state : (opts.reprobes?.[Math.min(probes, opts.reprobes.length) - 1] ?? state);
            probes += 1;
            return { stdout: `${JSON.stringify(answer)}\n` };
        }
        if (step.label === 'git write-tree') return { stdout: `${opts.trees?.staged ?? TREE}\n` };
        if (step.label === 'git rev-parse HEAD^{tree}') return { stdout: `${opts.trees?.committed ?? TREE}\n` };
        // The publication's own identity: the commit it pushes, and its ledger — pinned
        // in publish-reconcile.test.ts; here they only have to answer.
        if (step.label === 'git rev-parse HEAD') return { stdout: `${'a'.repeat(40)}\n` };
        if (step.label === 'publication ledger') return { stdout: '{}\n' };
        if (step.label === 'git switch' && !step.args.includes('-c')) throw new Error('invalid reference: fix/10');
        if (step.label === 'gh pr view') {
            if (opts.prExists) return { stdout: `${PR_URL}\n` };
            throw new Error('no pull requests found');
        }
        if (step.label === 'gh pr draft') return { stdout: `${opts.prDraft ?? ''}\n` };
        if (step.label === 'gh pr base') return { stdout: `${opts.prBase ?? ''}\n` };
        if (step.label === 'pr summary') return { stdout: JSON.stringify(opts.summary ?? SUMMARY) };
        if (step.label === 'gh pr create') return { stdout: `${PR_URL}\n` };
        return { stdout: '' };
    };
    // The publication's identity steps (the commit read, the ledger) are pinned in publish-reconcile.test.ts.
    const IDENTITY = new Set(['git rev-parse HEAD', 'publication ledger']);
    const labels = () => steps.map((s) => s.label).filter((label) => !IDENTITY.has(label));
    const find = (label: string) => steps.find((s) => s.label === label)!;
    return { run, steps, labels, find };
};

const publish = (t: ReturnType<typeof transport>, options?: PublishOptions, job: BoardJob = ISSUE_JOB) =>
    publishCheckout(job, options, t.run);

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

describe('the publish workflow', () => {
    it('never stages the task inputs: their directory lies outside the checkout and no step names it', async () => {
        const t = transport(DIRTY_ON_MAIN);
        await publish(t);
        const inputs = attachmentsDir(ISSUE_JOB);
        const checkout = checkoutDir(ISSUE_JOB) ?? '';

        expect(inputs.startsWith(`${checkout}/`)).toBe(false);
        expect(inputs).not.toBe(checkout);
        expect(
            t.steps.some((s) => [...s.args, ...Object.values(s.envLiterals ?? {})].some((x) => x.includes(inputs)))
        ).toBe(false);
    });

    it('commits as the board’s bot identity when the claim carries one', async () => {
        const t = transport(DIRTY_ON_MAIN);
        const gitIdentity = { name: 'app[bot]', email: '1+app[bot]@users.noreply.github.com' };

        await publish(t, undefined, { ...ISSUE_JOB, gitIdentity });

        expect(t.find('git commit').envLiterals).toMatchObject({
            GIT_AUTHOR_NAME: 'app[bot]',
            GIT_COMMITTER_EMAIL: '1+app[bot]@users.noreply.github.com',
        });
    });

    it('branches, commits, pushes and opens the PR — in that order', async () => {
        const t = transport(DIRTY_ON_MAIN);

        expect(await publish(t)).toEqual(LANDED);

        expect(t.labels()).toEqual([
            'probe',
            'git switch',
            'git switch',
            'git add',
            'git reset',
            'git commit',
            'git push',
            'gh pr view',
            'pr summary',
            'gh pr create',
        ]);
        // The probe reads the worktree by its REPO literal; every other step runs inside it.
        expect(t.find('probe')).toMatchObject({ inRepo: false, env: false, envLiterals: { REPO: WT } });
        expect(t.steps.slice(1).every((s) => s.inRepo || s.label === 'publication ledger')).toBe(true);
        // The operation is recorded around the push: pushing before it, pushed after it, opened last.
        expect(
            t.steps.filter((s) => s.label === 'publication ledger').map((s) => s.envLiterals?.STATE ?? 'read')
        ).toEqual(['pushing', 'pushed', 'opened']);
        // Only the push and the two PR calls are handed the claim env — the token they read.
        expect(t.steps.filter((s) => s.env).map((s) => s.label)).toEqual(['git push', 'gh pr view', 'gh pr create']);
        // The plain switch finds no branch; `-c` creates it.
        expect(t.steps.filter((s) => s.label === 'git switch')[1]?.args).toEqual(['switch', '-c', 'fix/10']);
        // The commit carries the plan title and the author as env: the fallback identity without a board one.
        expect(t.find('git commit').args).toEqual(['commit', '-m', PLAN_TITLE]);
        expect(t.find('git commit').envLiterals).toEqual({
            GIT_AUTHOR_NAME: 'Bellows',
            GIT_AUTHOR_EMAIL: 'bellows@users.noreply.invalid',
            GIT_COMMITTER_NAME: 'Bellows',
            GIT_COMMITTER_EMAIL: 'bellows@users.noreply.invalid',
        });
        // force-with-lease: the startup sync may have rewritten the task branch's base, and the
        // lease refuses to clobber a remote that moved under us. The helper reads the token from
        // the env; no step's argv carries it.
        const push = t.find('git push').args;
        expect(push).toContain('--force-with-lease');
        expect(push).toEqual(['push', '-u', '--force-with-lease', '--force-if-includes', 'origin', 'HEAD']);
        expect(JSON.stringify(t.steps)).not.toContain('t0k-3n');
        // The PR speaks for the work: the summarizer reads the branch with literal
        // envs only — the BASE and the backstop commit's subject, which must never win the title
        // — and its title, issue ref appended, heads the PR over its body.
        expect(t.find('pr summary')).toMatchObject({
            entrypoint: 'node',
            env: false,
            envLiterals: { BASE: 'origin/main', BACKSTOP_TITLE: PLAN_TITLE },
        });
        const create = t.find('gh pr create').args;
        expect(flag(create, '--head')).toBe('fix/10');
        // No base on the claim: gh picks the repository default, as it always has.
        expect(create).not.toContain('--base');
        expect(flag(create, '--title')).toBe('Fix the sync re-claim fence (#10)');
        expect(flag(create, '--body')).toBe(`${SUMMARY.body}\n\nCloses #10.\n\n${GATES_LINE}`);
        expect(create).not.toContain('--draft');
    });

    it('bases the probe and the PR on a claim’s base branch, and reports it', async () => {
        // The probe answers the base it was handed as the branch to compare against.
        const t = transport({ ...DIRTY_ON_MAIN, branch: 'batch-sandbox', defaultBranch: 'batch-sandbox' });

        expect(await publish(t, undefined, { ...ISSUE_JOB, baseBranch: 'batch-sandbox' })).toEqual({
            ...LANDED,
            baseBranch: 'batch-sandbox',
        });
        expect(t.find('probe').envLiterals).toEqual({ REPO: WT, BASE_BRANCH: 'batch-sandbox' });
        expect(t.find('pr summary').envLiterals).toMatchObject({ BASE: 'origin/batch-sandbox' });
        expect(flag(t.find('gh pr create').args, '--base')).toBe('batch-sandbox');
    });

    it('opens the PR on the claim’s base even when the probe could not name it', async () => {
        const t = transport({ ...DIRTY_ON_MAIN, branch: 'fix/10', defaultBranch: 'main' });
        expect(await publish(t, undefined, { ...ISSUE_JOB, baseBranch: 'batch-sandbox' })).toMatchObject({
            baseBranch: 'batch-sandbox',
        });
        expect(t.find('pr summary').envLiterals).toMatchObject({ BASE: 'origin/batch-sandbox' });
        expect(flag(t.find('gh pr create').args, '--base')).toBe('batch-sandbox');
    });

    // The agent may have opened the PR itself with gh's default base: a reused PR is retargeted
    // to the claim's base before the board records it, so automerge never lands on the default.
    it.each([
        [
            'reused after a push',
            { ...ON_TASK_BRANCH, unpushed: 1 },
            ['probe', 'git push', 'gh pr view', 'gh pr base', 'gh pr edit', 'gh pr draft'],
        ],
        [
            'reconciled on a clean tree',
            { ...ON_TASK_BRANCH, unpushed: 0 },
            ['probe', 'gh pr view', 'gh pr base', 'gh pr edit', 'gh pr draft'],
        ],
    ])('retargets an open PR %s to the claim’s base branch', async (_case, state, labels) => {
        const t = transport({ ...state, defaultBranch: 'batch-sandbox' }, { prExists: true, prBase: 'OPEN main' });

        expect(await publish(t, undefined, { ...ISSUE_JOB, baseBranch: 'batch-sandbox' })).toEqual({
            ...LANDED,
            baseBranch: 'batch-sandbox',
        });
        expect(t.labels()).toEqual(labels);
        expect(t.find('gh pr edit')).toMatchObject({
            args: ['pr', 'edit', 'fix/10', '--base', 'batch-sandbox'],
            env: true,
            inRepo: true,
        });
    });

    it.each([
        ['already on the base', 'OPEN batch-sandbox'],
        ['merged', 'MERGED main'],
        ['closed', 'CLOSED main'],
    ])('leaves a reused PR %s as it is', async (_case, prBase) => {
        const t = transport(
            { ...ON_TASK_BRANCH, unpushed: 1, defaultBranch: 'batch-sandbox' },
            { prExists: true, prBase }
        );

        expect(await publish(t, undefined, { ...ISSUE_JOB, baseBranch: 'batch-sandbox' })).toMatchObject({ ok: true });
        expect(t.labels()).toEqual(['probe', 'git push', 'gh pr view', 'gh pr base', 'gh pr draft']);
    });

    it.each(['gh pr base', 'gh pr edit'])('fails the publish when the retarget’s %s step fails', async (label) => {
        const t = transport(
            { ...ON_TASK_BRANCH, unpushed: 0, defaultBranch: 'batch-sandbox' },
            { prExists: true, prBase: 'OPEN main', fail: (step) => (step.label === label ? 'HTTP 422' : null) }
        );

        expect(await publish(t, undefined, { ...ISSUE_JOB, baseBranch: 'batch-sandbox' })).toMatchObject({
            ok: false,
            reason: expect.stringContaining(`${label}: HTTP 422`),
        });
    });

    describe('a reused draft PR', () => {
        it.each([
            ['reused after a push', { ...ON_TASK_BRANCH, unpushed: 1 }],
            ['reconciled on a clean tree', { ...ON_TASK_BRANCH, unpushed: 0 }],
        ])('is marked ready by a non-draft publish (%s)', async (_case, state) => {
            const t = transport(state, { prExists: true, prDraft: 'OPEN true' });
            expect(await publish(t)).toMatchObject({ ok: true });
            expect(t.find('gh pr ready')).toMatchObject({
                args: ['pr', 'ready', 'fix/10'],
                env: true,
                inRepo: true,
            });
        });

        it.each([
            ['a draft publish', 'OPEN true', true],
            ['an already ready PR', 'OPEN false', false],
            ['a merged PR', 'MERGED true', false],
            ['a closed PR', 'CLOSED true', false],
            ['an unreadable state', '', false],
        ])('is left alone for %s', async (_case, prDraft, draft) => {
            const t = transport({ ...ON_TASK_BRANCH, unpushed: 0 }, { prExists: true, prDraft });
            expect(await publish(t, { draft })).toMatchObject({ ok: true });
            expect(t.labels()).not.toContain('gh pr ready');
        });

        it('does not fail the publish when the read or the ready step fails', async () => {
            for (const label of ['gh pr draft', 'gh pr ready']) {
                const t = transport(
                    { ...ON_TASK_BRANCH, unpushed: 0 },
                    { prExists: true, prDraft: 'OPEN true', fail: (step) => (step.label === label ? 'HTTP 502' : null) }
                );
                expect(await publish(t)).toMatchObject({ ok: true, prUrl: PR_URL });
            }
        });
        it.each(['gh pr draft', 'gh pr ready'])('rethrows a supervisor lost during %s', async (label) => {
            const t = transport({ ...ON_TASK_BRANCH, unpushed: 0 }, { prExists: true, prDraft: 'OPEN true' });
            const lost: typeof t.run = (step) =>
                step.label === label ? Promise.reject(new StepChannelClosed('the publish')) : t.run(step);
            await expect(publishCheckout(ISSUE_JOB, undefined, lost)).rejects.toBeInstanceOf(StepChannelClosed);
        });
    });

    it('keeps a member-configured committer identity', async () => {
        const t = transport({ ...DIRTY_ON_MAIN, hasIdentity: true });
        await publish(t);
        expect(t.find('git commit').args).toEqual(['commit', '-m', PLAN_TITLE]);
    });

    it('reuses an existing task branch and an existing PR, with no summarizer', async () => {
        const t = transport({ ...ON_TASK_BRANCH, unpushed: 1 }, { prExists: true });

        expect(await publish(t)).toEqual(LANDED);
        expect(t.labels()).toEqual(['probe', 'git push', 'gh pr view', 'gh pr draft']);
    });

    it('opens the agent’s PR as a draft, and reuses one that exists without a second create', async () => {
        const fresh = transport(DIRTY_ON_MAIN);
        await publish(fresh, { draft: true });
        const create = fresh.find('gh pr create').args;
        expect(create).toContain('--draft');
        expect(flag(create, '--body')).toContain('Draft published by the agent');
        expect(flag(create, '--body')).not.toContain('declared gates passed');

        const again = transport({ ...ON_TASK_BRANCH, unpushed: 1 }, { prExists: true });
        expect(await publish(again, { draft: true })).toMatchObject({ ok: true, published: true, prNumber: 42 });
        expect(again.labels()).toEqual(['probe', 'git push', 'gh pr view']);
    });

    // Issue #573: the agent opened the PR itself and pushed everything, so the checkout is clean —
    // the publish still names that PR, so the board records the one link.
    it('reconciles a pull request the agent opened itself on a clean, pushed task branch', async () => {
        const reconciled = transport({ ...ON_TASK_BRANCH, unpushed: 0 }, { prExists: true });
        expect(await publish(reconciled)).toEqual(LANDED);
        expect(reconciled.labels()).toEqual(['probe', 'gh pr view', 'gh pr draft']);

        const none = transport({ ...ON_TASK_BRANCH, unpushed: 0 });
        expect(await publish(none)).toEqual(nothing('no uncommitted changes and nothing unpushed'));
    });

    it.each([
        [
            'a clean, fully pushed tree',
            { ...DIRTY_ON_MAIN, dirty: false },
            'no uncommitted changes and nothing unpushed',
        ],
        ['an uncloned checkout', { cloned: false }, 'the checkout has not been cloned yet'],
    ])('answers %s as a no-op after the probe alone', async (_name, state, reason) => {
        const t = transport(state ?? {});

        expect(await publish(t)).toEqual(nothing(reason));
        expect(t.labels()).toEqual(['probe']);
    });

    it('fails the publish, naming the probe, when the probe cannot run', async () => {
        const t = transport({}, { fail: (s) => (s.label === 'probe' ? 'boom' : null) });

        expect(await publish(t)).toMatchObject({ ok: false, reason: expect.stringContaining('probe: boom') });
        expect(t.labels()).toEqual(['probe']);
    });

    it('lets a lost probe step propagate as the attempt’s interruption', async () => {
        const t = transport({});
        const lost = new StepChannelClosed('its step was answered');
        const run: typeof t.run = async (s) => {
            if (s.label === 'probe') throw lost;
            return t.run(s);
        };

        await expect(publishCheckout(ISSUE_JOB, undefined, run)).rejects.toBe(lost);
    });

    it('publishes nothing for a command-only job, without a probe', async () => {
        const t = transport(DIRTY_ON_MAIN);
        const { repo: _repo, ...commandOnly } = ISSUE_JOB;
        expect(await publish(t, undefined, commandOnly)).toEqual(
            nothing('the job names no checkout — nothing to publish')
        );
        expect(t.steps).toEqual([]);
    });

    // Revision-bound evidence: a publish bound to a revision pushes only that tree.
    it('refuses a publish bound to a revision the checkout no longer holds, after the probe alone', async () => {
        const t = transport({ ...DIRTY_ON_MAIN, fingerprint: 'h:2' });

        expect(await publish(t, { revision: 'h:1' })).toMatchObject({ ok: false, published: false, stale: true });
        expect(t.labels()).toEqual(['probe']);
    });

    it('publishes a bound revision the checkout still holds, and an unbound publish ignores the fingerprint', async () => {
        const bound = transport({ ...DIRTY_ON_MAIN, fingerprint: 'h:1' });
        expect(await publish(bound, { revision: 'h:1' })).toMatchObject({ ok: true, published: true });
        const unbound = transport({ ...DIRTY_ON_MAIN, fingerprint: 'h:2' });
        expect(await publish(unbound)).toMatchObject({ ok: true, published: true });
    });
});

/**
 * The publish's own git steps run the repository's hooks: a bound publish ships only
 * the content its evidence assessed, so a hook that moves it — the switch's post-checkout, the
 * commit's pre- or post-commit — is refused stale, nothing pushed. The staging runs hook-free, so
 * the staged tree is the verified content the commit is held to.
 */
describe('a bound publish over hooks that move its content', () => {
    const BOUND = { ...DIRTY_ON_MAIN, fingerprint: 'h:1' };
    const STALE = { ok: false, published: false, stale: true, reason: PUBLISH_MOVED_REASON };
    const HOOKLESS = ['-c', 'core.hooksPath=/dev/null'];

    it('pushes when the committed tree is the staged one, re-probing after its switch and staging hook-free', async () => {
        const t = transport(BOUND);

        expect(await publish(t, { revision: 'h:1' })).toEqual(LANDED);

        expect(t.labels()).toEqual([
            'probe',
            'git switch',
            'git switch',
            'probe',
            'git add',
            'git reset',
            'git write-tree',
            'git commit',
            'git rev-parse HEAD^{tree}',
            'git push',
            'gh pr view',
            'pr summary',
            'gh pr create',
        ]);
        for (const label of ['git add', 'git reset', 'git write-tree']) {
            expect(t.find(label).args.slice(0, 2)).toEqual(HOOKLESS);
        }
        // The commit keeps the repository's hooks: they run, they just may not move the content.
        expect(t.find('git commit').args).not.toContain('core.hooksPath=/dev/null');
    });

    it('refuses a commit whose hook moved the staged tree, before anything is pushed', async () => {
        const t = transport(BOUND, { trees: { committed: 'b'.repeat(40) } });

        expect(await publish(t, { revision: 'h:1' })).toMatchObject(STALE);
        expect(t.labels().at(-1)).toBe('git rev-parse HEAD^{tree}');
        expect(t.steps.some((s) => s.label === 'git push' || s.label === 'publication ledger')).toBe(false);
    });

    it('refuses a branch switch whose hook moved the fingerprint, before anything is staged', async () => {
        const t = transport(BOUND, { reprobes: [{ ...BOUND, fingerprint: 'h:2' }] });

        expect(await publish(t, { revision: 'h:1' })).toMatchObject(STALE);
        expect(t.labels()).toEqual(['probe', 'git switch', 'git switch', 'probe']);
    });

    it('re-probes nothing when already on its task branch, and still holds the commit to the staged tree', async () => {
        const t = transport({ ...ON_TASK_BRANCH, dirty: true, fingerprint: 'h:1' });

        expect(await publish(t, { revision: 'h:1' })).toEqual(LANDED);
        expect(t.labels().slice(0, 6)).toEqual([
            'probe',
            'git add',
            'git reset',
            'git write-tree',
            'git commit',
            'git rev-parse HEAD^{tree}',
        ]);
    });

    it('leaves an unbound publish as it was: hooks live on the staging, no tree held', async () => {
        const t = transport(DIRTY_ON_MAIN, { trees: { committed: 'b'.repeat(40) } });

        expect(await publish(t)).toEqual(LANDED);
        expect(t.find('git add').args).toEqual(['add', '-A', '--', ':/']);
        expect(t.labels()).not.toContain('git write-tree');
    });
});

describe('a failed publish step', () => {
    // Issue #581: the board recovers a failed publish by its cause, read from the step's own words.
    it.each([
        ['a refused step', 'step refused', 'unknown'],
        [
            'a rejected non-fast-forward push',
            ' ! [rejected]        HEAD -> fix/10 (non-fast-forward)\nerror: failed to push some refs',
            'conflict',
        ],
        [
            'a denied push',
            'remote: Permission to Bellows-AI/bellows.git denied to bellows-ai[bot]\nfatal: Authentication failed',
            'denied',
        ],
    ])('fails %s naming the step and the tool’s own words', async (_name, words, cause) => {
        const t = transport(DIRTY_ON_MAIN, { fail: (s) => (s.label === 'git push' ? words : null) });

        const result = await publish(t);

        expect(result).toMatchObject({ ok: false, published: false, cause });
        expect(result.reason).toBe(`git push: ${words}`);
        // The remote is asked whether the push landed anyway before the failure stands.
        expect(t.labels().slice(-2)).toEqual(['git push', 'git ls-remote']);
    });
});

// The summary is decoration, never worth the publish: the command-derived plan
// title and the plain body are the fallback.
describe('the PR summary', () => {
    const created = async (opts: Parameters<typeof transport>[1]) => {
        const t = transport(DIRTY_ON_MAIN, opts);
        const result = await publish(t);
        const create = t.find('gh pr create').args;
        return { result, title: flag(create, '--title'), body: flag(create, '--body') };
    };

    it('falls back to the command-derived title and body when the summarizer fails', async () => {
        const { result, title, body } = await created({ fail: (s) => (s.label === 'pr summary' ? 'boom' : null) });

        expect(result).toEqual(LANDED);
        expect(title).toBe(PLAN_TITLE);
        expect(body).toBe(`Closes #10.\n\n${GATES_LINE}`);
    });

    it('does not append the issue ref to a title that already ends with it', async () => {
        const { title } = await created({
            summary: { title: 'Fix the sync re-claim fence (#10)', body: '## Commits' },
        });
        expect(title).toBe('Fix the sync re-claim fence (#10)');
    });

    it('falls back per half when the summary answers nulls on one side', async () => {
        const { title, body } = await created({ summary: { title: null, body: SUMMARY.body } });

        expect(title).toBe(PLAN_TITLE);
        expect(body).toBe(`${SUMMARY.body}\n\nCloses #10.\n\n${GATES_LINE}`);
    });
});

const exec = promisify(execFile);
const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'a',
    GIT_AUTHOR_EMAIL: 'a@x',
    GIT_COMMITTER_NAME: 'a',
    GIT_COMMITTER_EMAIL: 'a@x',
};

/** A bare remote with a task branch holding `base`, and an agent checkout of it. */
async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'lease-'));
    const git = async (cwd: string, ...args: string[]) =>
        (await exec('git', args, { cwd: join(dir, cwd), env })).stdout.trim();
    const commit = async (cwd: string, file: string, message: string) => {
        writeFileSync(join(dir, cwd, file), message);
        await git(cwd, 'add', '.');
        await git(cwd, 'commit', '-qm', message);
    };
    const publish = async (cwd: string) => {
        const run = (async (step: { entrypoint: string; args: string[] }) => {
            if (step.entrypoint !== 'git') return { stdout: '{}' };
            return exec('git', step.args, { cwd: join(dir, cwd), env });
        }) as unknown as RunPublishStep;
        const sha = await git(cwd, 'rev-parse', 'HEAD');
        return pushRecorded(run, run, { repo: 'x', branch: 'task', op: `task@${sha}`, sha }).then(
            () => 'pushed',
            (e: Error) => e.message
        );
    };
    const remoteLog = async () => (await git('r.git', 'log', '--format=%s', 'task')).split('\n');
    await git('.', 'init', '-q', '--bare', 'r.git');
    await git('.', 'clone', '-q', 'r.git', 'agent');
    await git('agent', 'checkout', '-qb', 'task');
    await commit('agent', 'a', 'base');
    await git('agent', 'push', '-qu', 'origin', 'HEAD');
    return {
        git,
        commit,
        publish,
        remoteLog,
        clone: (to: string) => git('.', 'clone', '-q', '-b', 'task', 'r.git', to),
    };
}

describe('pushRecorded against real git', () => {
    it.each([false, true])(
        "a person's commit on the task branch survives the publish (agent fetched: %s)",
        async (fetched) => {
            const f = await fixture();
            await f.clone('person');
            await f.commit('person', 'p', 'person');
            await f.git('person', 'push', '-q');
            await f.commit('agent', 'b', 'agent');
            if (fetched) await f.git('agent', 'fetch', '-q', 'origin');
            const outcome = await f.publish('agent');
            expect(outcome).not.toBe('pushed');
            expect(outcome).toContain(await f.git('person', 'rev-parse', 'HEAD'));
            expect(await f.remoteLog()).toContain('person');
        }
    );

    it("publishes a rebase of the agent's own pushed commits", async () => {
        const f = await fixture();
        await f.commit('agent', 'b', 'agent');
        await f.git('agent', 'push', '-q');
        await f.git('agent', 'commit', '-q', '--amend', '-m', 'agent rebased');
        expect(await f.publish('agent')).toBe('pushed');
        expect(await f.remoteLog()).toEqual(['agent rebased', 'base']);
    });

    it('publishes a rebase from a restored checkout, whose reflog is new', async () => {
        const f = await fixture();
        await f.commit('agent', 'b', 'agent');
        await f.git('agent', 'push', '-q');
        // How the checkout scripts build a tree: init, fetch the task branch by refspec, check it out.
        await f.git('.', 'init', '-q', 'restored');
        await f.git('restored', 'remote', 'add', 'origin', '../r.git');
        await f.git('restored', 'fetch', '-q', '--no-tags', 'origin', '+refs/heads/task:refs/remotes/origin/task');
        await f.git('restored', 'checkout', '-q', '-b', 'task', 'origin/task');
        await f.git('restored', 'commit', '-q', '--amend', '-m', 'agent rebased');
        expect(await f.publish('restored')).toBe('pushed');
        expect(await f.remoteLog()).toEqual(['agent rebased', 'base']);
    });
});
