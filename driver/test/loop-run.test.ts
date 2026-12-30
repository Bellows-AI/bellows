/**
 * `runJob` driven directly, with no claim loop around it: the module's own contracts — the order in
 * which claim refusals are decided, how a checkout sync's answer becomes a verdict or a
 * fault, and what each way a run can end leaves on the board. The claim loop's behavior end to end
 * is `loop/`; the phase-boundary faults are `loop-phase-faults.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { newJobState } from '../src/loop/loop-attempt.js';
import { confirmOnProof, confirmOnProofAtTail, launchConfirmer } from '../src/loop/loop-launch.js';
import { runJob } from '../src/loop/loop-run.js';
import { PUBLISH_BACKOFF_MS } from '../src/loop/loop-publish-retry.js';
import { publishFailed, STALE_REVISION_REASON, type PublishResult, type SyncResult } from '../src/publish/publish.js';
import { LeftoverTerminating, type RunOutcome } from '../src/runner.js';
import { StartupRefused } from '../src/startup-cause.js';
import { SUPERVISOR_ENV } from '../src/supervisor-contract.js';
import {
    gatedJob,
    job,
    ok,
    stubBoard,
    stubGateStack,
    stubRunner,
    stubRuntime,
    config,
    drive,
} from './fixtures/loop-stubs.js';
import { settleStartCommit } from '../src/loop/loop-start-commit.js';

type RunnerOptions = NonNullable<Parameters<typeof stubRunner>[1]>;

/** One attempt of `claimed` through `runJob`, with every call recorded. */
async function attempt(
    claimed: BoardJob,
    options: RunnerOptions = {},
    run: (claimed: BoardJob) => Promise<RunOutcome> = async () => ok()
) {
    const board = stubBoard([]).board;
    const runner = stubRunner(run, options);
    const logs: string[] = [];
    const rt = stubRuntime(board, runner, { log: (m) => logs.push(m) });
    await runJob(rt, claimed);
    return { board, runner, logs };
}

const nothingLaunched = (r: Awaited<ReturnType<typeof attempt>>) => {
    expect(r.board.beats).toBe(0);
    expect(r.runner.synced).toEqual([]);
    expect(r.board.sessions).toEqual([]);
};

describe('the claim refusals, decided before anything launches', () => {
    it('fails an executor selection as config, launching nothing', async () => {
        const r = await attempt({ ...job(1), executorRefusal: 'executor "x" is archived' });

        expect(r.board.completed).toHaveLength(1);
        expect(r.board.completed[0]).toMatchObject({
            status: 'failed',
            failureKind: 'config',
            output: 'executor "x" is archived',
        });
        nothingLaunched(r);
    });

    it('writes exactly one setup>ended attempt-transition line for a refusal, with no JobState behind it', async () => {
        for (const refused of [{ skillRefusal: 'skill "s" is gone' }, { masterPrompt: '' }]) {
            const claimed = { ...job(1), ...refused };
            const r = await attempt(claimed);

            const lines = r.logs.filter((m) => m.includes('"event":"attempt-transition"')).map((m) => JSON.parse(m));
            expect(lines).toEqual([
                {
                    event: 'attempt-transition',
                    job: claimed.id,
                    claimSeq: claimed.claimSeq,
                    from: 'setup',
                    to: 'ended',
                    ending: null,
                    at: expect.any(Number),
                },
            ]);
        }
    });

    it('names a deleted executor when the claim carries none', async () => {
        const r = await attempt({ ...job(1), executorType: null });

        expect(r.board.completed[0]).toMatchObject({ failureKind: 'config' });
        expect(r.board.completed[0]?.output).toContain('no longer exists');
        nothingLaunched(r);
    });

    it('fails a skill refusal as config', async () => {
        const r = await attempt({ ...job(1), skillRefusal: 'skill "s" is gone' });

        expect(r.board.completed[0]).toMatchObject({ failureKind: 'config', output: 'skill "s" is gone' });
        nothingLaunched(r);
    });

    it('fails a plan refusal as config', async () => {
        const r = await attempt({ ...job(1), planRefusal: '.bellows.yaml line 3: unknown key' });

        expect(r.board.completed[0]).toMatchObject({ failureKind: 'config' });
        expect(r.board.completed[0]?.output).toContain('unknown key');
        nothingLaunched(r);
    });

    it('fails a master prompt the board broke as runner_error, not config', async () => {
        const r = await attempt({ ...job(1), masterPrompt: '' });

        expect(r.board.completed).toHaveLength(1);
        expect(r.board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
        nothingLaunched(r);
    });

    it('decides the executor first, then the skills, then the plan, then the prompt', async () => {
        const all = {
            ...job(1),
            executorRefusal: 'E',
            skillRefusal: 'S',
            planRefusal: 'P',
            masterPrompt: '',
        };
        const outputs: (string | undefined)[] = [];
        for (const claimed of [
            all,
            { ...all, executorRefusal: null },
            { ...all, executorRefusal: null, skillRefusal: null },
        ]) {
            outputs.push((await attempt(claimed)).board.completed[0]?.output);
        }
        const last = await attempt({ ...all, executorRefusal: null, skillRefusal: null, planRefusal: null });

        expect(outputs).toEqual(['E', 'S', 'P']);
        expect(last.board.completed[0]?.failureKind).toBe('runner_error');
    });

    it('a claim naming a class this driver lacks fails config naming the class and launches nothing', async () => {
        let launched = 0;
        const r = await attempt({ ...job(1), runnerClass: 'sandbox' }, {}, async () => {
            launched += 1;
            return ok();
        });

        expect(r.board.completed).toHaveLength(1);
        expect(r.board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'config' });
        expect(r.board.completed[0]?.output).toContain('the runner class "sandbox" is not declared on this driver');
        expect(launched).toBe(0);
        expect(r.runner.synced).toEqual([]);
        expect(r.board.sessions).toEqual([]);
    });
});

// A class removed by a chart upgrade while a run survived must not fail the task: a live group is
// taken over, a finished one is handed back until the class is declared again.
describe('a runner class no longer declared, on a group that survived', () => {
    const retired = { runnerClass: 'retired' } as const;

    // A finished run's gates, publish and readouts each need a new pod, which no class this driver
    // declares may host: the attempt is handed back as an interruption naming the class (within the
    // board's budget), its group left, so the next claim finishes the run once the class is declared
    // again. Never a failure, and never moved into another class.
    it('hands back an adopted finished run whose class is no longer declared, as an interruption naming it', async () => {
        const r = await attempt(
            { ...job(1), ...retired },
            { adopt: async () => ({ outcome: ok({ output: 'the adopted run' }), claimSeq: 4 }) }
        );

        expect(r.board.completed).toEqual([]);
        expect(r.board.interrupted).toContainEqual(
            expect.objectContaining({
                reason: expect.stringContaining('the runner class "retired" is not declared on this driver'),
                refused: true,
            })
        );
        expect(r.runner.finished).toEqual([]);
        expect(r.runner.synced).toEqual([]);
    });

    it('a takeover of a live group whose class is no longer declared adopts it', async () => {
        const prior = { ...job(1), ...retired, leaseToken: 'lease-prior' };
        const live = {
            live: true as const,
            prior,
            claimSeq: 4,
            session: 'ses_live',
            startedAt: 'then',
            forget: () => {},
        };
        const board = stubBoard([]).board;
        const runner = stubRunner(async () => ok({ output: 'the live run' }), { adopt: async () => live });
        const { gates } = stubGateStack({}, { control: true, polled: true });
        await runJob(stubRuntime(board, runner, { gates }), {
            ...job(1),
            ...retired,
            claimSeq: 5,
            supervisorEnv: { [SUPERVISOR_ENV.controlUrl]: 'http://driver:1/', [SUPERVISOR_ENV.controlToken]: 'tok' },
        });

        expect(board.completed).toHaveLength(1);
        expect(board.completed[0]).toMatchObject({ status: 'succeeded' });
        expect(board.completed[0]?.failureKind ?? null).toBeNull();
    });
});

describe('a taken-over subtask whose source moved', () => {
    it('is watched like the run its first claim launched: one interruption, a node loss', async () => {
        const prior = { ...job(1), leaseToken: 'lease-prior' };
        const live = {
            live: true as const,
            prior,
            claimSeq: 4,
            session: 'ses_live',
            startedAt: 'then',
            forget: () => {},
        };
        const board = stubBoard([]).board;
        const { gates, stack } = stubGateStack({}, { control: true, polled: true });
        const runner = stubRunner(
            async () => {
                for (let i = 0; i < 2_000 && stack.stopsRaised.length === 0; i++)
                    await new Promise((r) => setTimeout(r, 0));
                return ok();
            },
            { adopt: async () => live, sourceMoved: async () => 'moved' }
        );
        await runJob(stubRuntime(board, runner, { gates }), {
            ...job(1),
            claimSeq: 5,
            sourceVolume: {
                rootJobId: '99999999-9999-4999-8999-999999999999',
                repo: null,
                recorded: 'id-1',
                identity: 'id-1',
            },
            supervisorEnv: { [SUPERVISOR_ENV.controlUrl]: 'http://driver:1/', [SUPERVISOR_ENV.controlToken]: 'tok' },
        });
        // A taken-over run has no "before" to measure: the board is asked for the first digest, and a `failed` is stored
        // where the first attempt stored none. The run yielded, so nothing was scanned after it either.
        expect(runner.scans).toEqual([]);
        expect(board.sourceFingerprints).toEqual([{ id: job(1).id, fingerprint: 'failed' }]);
        expect(runner.killRecords).toEqual([{ reason: 'source_moved', detail: expect.any(String) }]);
        expect(stack.stopsRaised).toHaveLength(1);
        expect(board.completed).toEqual([]);
        // The takeover reported its own interruption first; the last one is the yield.
        expect(board.interrupted.at(-1)).toMatchObject({
            id: job(1).id,
            nodeLoss: true,
            release: true,
            reason: expect.stringContaining('source'),
        });
    });
});

describe('whether the files a subtask read changed (sourceChanged)', () => {
    const SOURCE = '99999999-9999-4999-8999-999999999999';
    const subtask = (over: object = {}) =>
        ({ ...job(1), sourceVolume: { rootJobId: SOURCE, recorded: 'id-1', identity: 'id-1' }, ...over }) as BoardJob;
    /** One attempt of a subtask whose scans answer `scans`, one per call, null for a scan that failed. */
    async function scanned(scans: (string | null)[], boardOptions: Parameters<typeof stubBoard>[1] = {}, rtOver = {}) {
        const stubbed = stubBoard([], boardOptions);
        return { ...(await again(stubbed, scans, rtOver)), stubbed };
    }
    async function again(
        stubbed: ReturnType<typeof stubBoard>,
        scans: (string | null)[],
        rtOver: object = {},
        runnerOptions: RunnerOptions = {}
    ) {
        const queue = [...scans];
        const runner = stubRunner(async () => ok(), {
            scanSource: async () => queue.shift() ?? null,
            ...runnerOptions,
        });
        const completed = stubbed.board.completed.length;
        await runJob(stubRuntime(stubbed.board, runner, rtOver), subtask());
        return { board: stubbed.board, runner, verdict: stubbed.board.completed[completed] };
    }

    it('says yes when the digests differ and no when they match, and stores the first one on the board', async () => {
        const changed = await scanned(['A', 'B']);
        expect(changed.verdict).toMatchObject({ status: 'succeeded', sourceChanged: 'yes' });
        expect(changed.runner.scans).toHaveLength(2);
        expect(changed.board.sourceFingerprints).toEqual([{ id: job(1).id, fingerprint: 'A' }]);
        expect((await scanned(['A', 'A'])).verdict).toMatchObject({ sourceChanged: 'no' });
    });

    it('a second attempt compares with the first digest, not with what it saw itself', async () => {
        const stubbed = stubBoard([]);
        expect((await again(stubbed, ['A', 'B'])).verdict).toMatchObject({ sourceChanged: 'yes' });
        // The files changed meanwhile and stay changed: the second attempt starts on B, but the first saw A.
        expect((await again(stubbed, ['B', 'B'])).verdict).toMatchObject({ sourceChanged: 'yes' });
    });

    it('is unknown only for a check that failed: a scan before or after, or a first value that failed', async () => {
        const before = await scanned([null, 'B']);
        expect(before.verdict).toMatchObject({ sourceChanged: 'unknown' });
        // A failed first scan is stored as `failed`, for a later attempt to read as unknown too.
        expect(before.board.sourceFingerprints).toEqual([{ id: job(1).id, fingerprint: 'failed' }]);
        expect((await scanned(['A', null])).verdict).toMatchObject({ sourceChanged: 'unknown' });
        const stubbed = stubBoard([]);
        await again(stubbed, [null, 'B']);
        expect((await again(stubbed, ['B', 'B'])).verdict).toMatchObject({ sourceChanged: 'unknown' });
    });

    it('is unknown when the board could not be asked for the first digest, and the verdict still lands', async () => {
        const { verdict } = await scanned(['A', 'A'], {
            sourceFingerprint: { state: 'unconfirmed', reason: 'HTTP 500', retry: false },
        });
        expect(verdict).toMatchObject({ status: 'succeeded', sourceChanged: 'unknown' });
    });

    it('the deadline gives unknown and the verdict still lands', async () => {
        const stubbed = stubBoard([]);
        const runner = stubRunner(async () => ok(), { scanSource: () => new Promise<string | null>(() => {}) });
        await runJob(stubRuntime(stubbed.board, runner, { sourceScanBoundMs: 20 }), subtask());
        expect(stubbed.board.completed).toHaveLength(1);
        expect(stubbed.board.completed[0]).toMatchObject({ status: 'succeeded', sourceChanged: 'unknown' });
    });

    it('an ended run adopted without a supervisor is unknown, and nothing is scanned', async () => {
        const stubbed = stubBoard([]);
        const adopted = { outcome: ok({ output: 'the adopted run' }), claimSeq: 4 };
        const runner = stubRunner(async () => ok(), { adopt: async () => adopted, scanSource: async () => 'A' });
        await runJob(stubRuntime(stubbed.board, runner), subtask({ claimSeq: 5 }));
        expect(runner.scans).toEqual([]);
        expect(stubbed.board.completed[0]).toMatchObject({ sourceChanged: 'unknown' });
    });

    it('a task that is no subtask is not scanned and its verdict carries no such field', async () => {
        const r = await attempt(job(1), { scanSource: async () => 'A' });
        expect(r.runner.scans).toEqual([]);
        expect(r.board.sourceFingerprints).toEqual([]);
        expect(r.board.completed[0]).not.toHaveProperty('sourceChanged');
    });
});

describe('the checkout sync answer', () => {
    const refused = (over: Partial<SyncResult>): SyncResult => ({ ok: false, reason: 'boom', ...over });

    it('fails a kind the script named as config', async () => {
        const r = await attempt(job(1), { sync: refused({ kind: 'missing_base_branch' }) });

        expect(r.board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'config' });
        expect(r.board.completed[0]?.output).toContain('boom');
        expect(r.runner.synced).toHaveLength(1);
    });

    it('fails a refusal with no kind as runner_error', async () => {
        const r = await attempt(job(1), { sync: refused({}) });

        expect(r.board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
    });

    it.each([
        ['a repo on a starting claim', { ...job(1), repo: 'org/repo' }],
        ['no repo', job(1)],
        ['a follow-up restoring its tree', { ...job(1), repo: 'org/repo', followUp: true }],
    ])('asks the board for no GitHub token for the sync of %s', async (_label, claimed) => {
        // A refused sync ends the attempt there, so the sync is the only call the board sees.
        const r = await attempt(claimed, { sync: { ok: false, reason: 'boom' } });

        expect(r.runner.synced).toHaveLength(1);
    });
});

describe('a subtask with a protected checkout', () => {
    const protectedClaim = () =>
        ({
            ...job(1),
            repo: 'org/repo',
            access: 'read',
            publish: false,
            startRevision: 'a'.repeat(40),
            sourceVolume: { rootJobId: '99999999-9999-4999-8999-999999999999', repo: null },
        }) as BoardJob;

    it.each([
        ['fails', 'the checkout script said no'],
        ['times out', 'the worktree sync failed: timed out after 600000 ms'],
    ])('starts no agent when its sync %s', async (_how, reason) => {
        const r = await attempt(protectedClaim(), { sync: { ok: false, reason } });

        expect(r.runner.synced).toHaveLength(1);
        expect(r.board.sessions).toEqual([]);
        // A read-only run that cannot sync is handed back, never completed as having done its work.
        expect(r.board.completed).toEqual([]);
        expect(r.board.interrupted[0]?.reason).toContain(reason);
    });

    it('is not synced again when its group is adopted: the checkout is as the group left it', async () => {
        const prior = { ...protectedClaim(), leaseToken: 'lease-prior' };
        const live = {
            live: true as const,
            prior,
            claimSeq: 4,
            session: 'ses_live',
            startedAt: 'then',
            forget: () => {},
        };
        const board = stubBoard([]).board;
        const runner = stubRunner(async () => ok({ output: 'the live run' }), { adopt: async () => live });
        const { gates } = stubGateStack({}, { control: true, polled: true });
        await runJob(stubRuntime(board, runner, { gates }), {
            ...protectedClaim(),
            claimSeq: 5,
            supervisorEnv: { [SUPERVISOR_ENV.controlUrl]: 'http://driver:1/', [SUPERVISOR_ENV.controlToken]: 'tok' },
        });

        expect(runner.synced).toEqual([]);
        expect(board.completed).toHaveLength(1);
    });
});

describe('the plan check', () => {
    it('refuses a package cache the driver will not set, as config', async () => {
        const claimed = { ...job(1), repo: null, gates: { image: 'node:24', gates: [], cache: ['npm'] } } as BoardJob;
        const r = await attempt(claimed);

        expect(r.board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'config' });
        expect(r.board.completed[0]?.output).toContain('will not run');
        expect(r.runner.synced).toHaveLength(1);
    });

    it('refuses declared gates when the driver has no gate environment, as runner_error', async () => {
        const r = await attempt(gatedJob(1));

        expect(r.board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
        expect(r.board.completed[0]?.output).toContain('GATE_*');
    });
});

describe('how a run ends', () => {
    it('hands a run that never started back as an interruption: no verdict, no gates', async () => {
        const r = await attempt(job(1), {}, async () => ok({ started: false, output: 'daemon refused' }));

        expect(r.board.interrupted).toHaveLength(1);
        expect(r.board.interrupted[0]?.reason).toContain('never started');
        expect(r.board.completed).toEqual([]);
        expect(r.board.gatesReported).toEqual([]);
    });

    it('reports a throw from a run on a non-final attempt as nothing: left to the lease', async () => {
        const r = await attempt(job(1), {}, async () => {
            throw new Error('apiserver said 401');
        });

        expect(r.board.completed).toEqual([]);
        expect(r.board.interrupted).toEqual([]);
        expect(r.logs.some((m) => m.includes('could not run: Error'))).toBe(true);
    });

    it('fails a throw from the last attempt as runner_error, saying the driver could not run it', async () => {
        const r = await attempt({ ...job(1), lastAttempt: true }, {}, async () => {
            throw new Error('apiserver said 401');
        });

        expect(r.board.completed).toHaveLength(1);
        expect(r.board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
        expect(r.board.completed[0]?.output).toContain('[driver] could not run');
    });

    it('interrupts a transient start refusal thrown by the run', async () => {
        const r = await attempt(job(1), {}, async () => {
            throw new StartupRefused('registry unreachable', 'transient');
        });

        expect(r.board.interrupted).toHaveLength(1);
        expect(r.board.interrupted[0]?.reason).toContain('registry unreachable');
        expect(r.board.completed).toEqual([]);
    });
});

describe('the session an attempt runs under, reported to the board (issue #845)', () => {
    it('reports a resumed session as well as a new one', async () => {
        const resumed = job(1, 'sess-prev');
        const r = await attempt(resumed);

        // Once before the spawn, once as the launch evidence of the run that followed.
        expect(r.board.sessions).toEqual(new Array(2).fill({ id: resumed.id, sessionId: 'sess-prev' }));
    });

    it('reports the image and the claimed gate configuration with the launch evidence', async () => {
        const gates = { image: 'img', gates: [] };
        const claimed = { ...job(1), gates, services: [] } as BoardJob;
        const r = await attempt(claimed, { agentImage: 'sha256:img1' });

        // The pre-launch report carries no environment; the launch-observed one carries both values.
        expect(r.board.environments).toEqual([
            undefined,
            { imageId: 'sha256:img1', gateConfig: JSON.stringify({ gates, services: [] }) },
        ]);

        const unreadable = await attempt(claimed, { agentImage: new Error('inspect failed') });
        expect(unreadable.board.environments.at(-1)).toMatchObject({ imageId: null });
        expect(unreadable.board.completed).toHaveLength(1);
    });

    it('reports the environment of a fresh opencode run with no upfront session, scrape failed or not', async () => {
        const claimed = { ...job(1), executorType: 'opencode' } as BoardJob;
        for (const outcome of [ok(), ok({ sessionId: 'ses_ran' })]) {
            const r = await attempt(claimed, { agentImage: 'sha256:img1' }, async () => outcome);

            const reported = r.board.environments.filter((e) => e !== undefined);
            expect(reported).toHaveLength(1);
            expect(reported[0]?.imageId).toBe('sha256:img1');
            // The environment report names no session: it never clears one.
            const at = r.board.environments.findIndex((e) => e !== undefined);
            expect(r.board.sessions[at]?.sessionId).toBeNull();
            expect(r.board.completed).toHaveLength(1);
        }
    });

    // The report precedes the spawn: a start the platform then refuses must stay "requested".
    it('sends the pre-launch report without launch evidence', async () => {
        const r = await attempt(job(1, 'sess-prev'));

        expect(r.board.sessionEvidence[0]).toBe(false);
    });

    it('sends the scraped session of a finished run as launch evidence', async () => {
        const r = await attempt({ ...job(1), executorType: 'opencode' }, {}, async () => ok({ sessionId: 'ses_ran' }));

        expect(r.board.sessions.at(-1)).toEqual({ id: job(1).id, sessionId: 'ses_ran' });
        expect(r.board.sessionEvidence.at(-1)).toBe(true);
    });

    it('does not claim launch evidence for a session scraped from a start that never ran', async () => {
        const r = await attempt({ ...job(1), executorType: 'opencode' }, {}, async () =>
            ok({ sessionId: 'ses_never', started: false })
        );

        // A start that never ran reports no session at all, so no launch is claimed for it.
        expect(r.board.sessions.some((s) => s.sessionId === 'ses_never')).toBe(false);
        expect(r.board.sessionEvidence).not.toContain(true);
    });

    it('does not claim launch evidence for the session of an adopted run: adoption launches nothing', async () => {
        const r = await attempt(
            { ...job(1), executorType: 'opencode' },
            { adopt: async () => ({ outcome: ok({ sessionId: 'ses_adopted' }), claimSeq: 4 }) }
        );

        const at = r.board.sessions.findIndex((s) => s.sessionId === 'ses_adopted');
        expect(at).toBeGreaterThanOrEqual(0);
        expect(r.board.sessionEvidence[at]).toBe(false);
    });

    it('does not claim launch evidence for the session of a taken-over run', async () => {
        const prior = { ...job(1), leaseToken: 'lease-prior' };
        const live = {
            live: true as const,
            prior,
            claimSeq: 4,
            session: 'ses_live',
            startedAt: 'then',
            forget: () => {},
        };
        const board = stubBoard([]).board;
        const runner = stubRunner(async () => ok({ sessionId: 'ses_live' }), { adopt: async () => live });
        const { gates } = stubGateStack({}, { control: true, polled: true });
        const rt = stubRuntime(board, runner, { gates });
        await runJob(rt, {
            ...job(1),
            executorType: 'opencode',
            claimSeq: 5,
            supervisorEnv: { [SUPERVISOR_ENV.controlUrl]: 'http://driver:1/', [SUPERVISOR_ENV.controlToken]: 'tok' },
        });

        const at = board.sessions.findIndex((s) => s.sessionId === 'ses_live');
        expect(at).toBeGreaterThanOrEqual(0);
        expect(board.sessionEvidence[at]).toBe(false);
    });

    it('runs and completes the attempt when the board cannot take the resumed session report', async () => {
        const resumed = job(1, 'sess-prev');
        const board = stubBoard([], { failSession: true }).board;
        const logs: string[] = [];
        await runJob(
            stubRuntime(
                board,
                stubRunner(async () => ok()),
                { log: (m) => logs.push(m) }
            ),
            resumed
        );

        expect(logs.some((m) => m.includes('could not report the session, continuing'))).toBe(true);
        expect(board.completed).toHaveLength(1);
        expect(board.completed[0]).toMatchObject({ status: 'succeeded' });
    });
});

describe('a normal run reaches observed before its verdict (issue #845, plan F6)', () => {
    /** Runs `run` for `claimed` and records, per board call, what the board had been told by then. */
    async function trace(claimed: BoardJob, run: Parameters<typeof stubRunner>[0], options: RunnerOptions = {}) {
        const board = stubBoard([]).board;
        const complete = board.complete.bind(board);
        const evidenceAtComplete: boolean[][] = [];
        board.complete = async (...args: Parameters<typeof complete>) => {
            evidenceAtComplete.push([...board.sessionEvidence]);
            return complete(...args);
        };
        await runJob(stubRuntime(board, stubRunner(run, options)), claimed);
        return { board, evidenceAtComplete };
    }

    for (const executorType of ['claude-code', 'opencode'] as const) {
        it(`${executorType}: the first output of the known session is reported as observed, mid-run`, async () => {
            const resumed = { ...job(1, 'sess-known'), executorType };
            const board = stubBoard([]).board;
            let during: boolean[] = [];
            const runner = stubRunner(async (_job, _session, onOutput) => {
                onOutput?.('agent is working');
                await new Promise((resolve) => setTimeout(resolve, 20));
                during = [...board.sessionEvidence];
                return ok();
            });
            await runJob(stubRuntime(board, runner), resumed);
            expect(during).toEqual([false, true]);
            expect(board.sessions.filter((s) => s.sessionId === 'sess-known').length).toBeGreaterThanOrEqual(2);
        });
    }

    it('claude-code: a silent run that finishes is still reported observed before its complete', async () => {
        const t = await trace(job(1), async () => ok());

        expect(t.evidenceAtComplete[0]).toContain(true);
        expect(t.board.sessionEvidence[0]).toBe(false);
    });

    it('the runner proof alone observes the launch of a silent, long run', async () => {
        const board = stubBoard([]).board;
        let during: boolean[] = [];
        const runner = stubRunner(async () => {
            // The pump's period is compressed to nothing by the stub runtime: wait for its report.
            for (let i = 0; i < 200 && !board.sessionEvidence.includes(true); i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            during = [...board.sessionEvidence];
            return ok();
        });
        await runJob(stubRuntime(board, runner), job(1));

        expect(during).toContain(true);
    });

    it('a runtime sample without agent-container proof (sidecars up, agent not started) is no launch', async () => {
        const board = stubBoard([]).board;
        const runner = stubRunner(
            async (_job, _session, onOutput) => {
                onOutput?.('daemon says: exec not found');
                await new Promise((resolve) => setTimeout(resolve, 50));
                return ok({ started: false, refused: true });
            },
            { sample: { cpuPercent: 1, memUsedMb: 1, memPercent: 1 }, agentStarted: false }
        );
        await runJob(stubRuntime(board, runner), job(1));

        expect(board.sessionEvidence).not.toContain(true);
    });

    it('a launch report that failed is retried by the tail, so the claim is not left unknown', async () => {
        const board = stubBoard([]).board;
        const session = board.session.bind(board);
        let observedAttempts = 0;
        board.session = async (...args: Parameters<typeof session>) => {
            if (args[2] === true) observedAttempts += 1;
            if (args[2] === true && observedAttempts === 1) throw new Error('board blip');
            return session(...args);
        };
        // The mid-run report fails; the run ends only after it was tried, so the tail is the retry.
        const runner = stubRunner(async () => {
            for (let i = 0; i < 200 && observedAttempts === 0; i += 1) {
                await new Promise((resolve) => setTimeout(resolve, 5));
            }
            return ok();
        });
        await runJob(stubRuntime(board, runner), job(1));

        expect(observedAttempts).toBeGreaterThanOrEqual(2);
        expect(board.sessionEvidence).toContain(true);
    });

    it('never reports observed for a start the platform refused', async () => {
        const t = await trace(job(1), async () => ok({ started: false, refused: true }));

        expect(t.board.sessionEvidence).not.toContain(true);
    });

    it('never reports observed for a taken-over run, even one that streams output', async () => {
        const prior = { ...job(1), leaseToken: 'lease-prior' };
        const live = {
            live: true as const,
            prior,
            claimSeq: 4,
            session: 'ses_live',
            startedAt: 'then',
            forget: () => {},
        };
        const board = stubBoard([]).board;
        const runner = stubRunner(
            async (_job, _session, onOutput) => {
                onOutput?.('still going');
                return ok();
            },
            { adopt: async () => live }
        );
        const { gates } = stubGateStack({}, { control: true, polled: true });
        await runJob(stubRuntime(board, runner, { gates }), {
            ...job(1, 'sess-prev'),
            claimSeq: 5,
            supervisorEnv: { [SUPERVISOR_ENV.controlUrl]: 'http://driver:1/', [SUPERVISOR_ENV.controlToken]: 'tok' },
        });

        expect(board.sessionEvidence).not.toContain(true);
    });

    it('a failing launch report never fails or ends the run', async () => {
        const board = stubBoard([], { failSession: true }).board;
        await runJob(
            stubRuntime(
                board,
                stubRunner(async (_job, _session, onOutput) => {
                    onOutput?.('x');
                    return ok();
                })
            ),
            job(1)
        );

        expect(board.completed).toHaveLength(1);
        expect(board.completed[0]).toMatchObject({ status: 'succeeded' });
    });
});

describe('the end-of-run publish retries a rejected or missing token', () => {
    const landed: PublishResult = {
        ok: true,
        published: true,
        branch: 'fix/1',
        prUrl: 'https://github.com/o/r/pull/1',
        reason: null,
        cause: null,
        repository: 'o/r',
        baseBranch: 'main',
        prNumber: 1,
    };
    const rejected = publishFailed(
        "git push: remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/o/r.git/'",
        'denied'
    );

    /** One attempt with the publish answers and token asks scripted; `sleeps` records the backoff. */
    async function publishing(publishSequence: PublishResult[]) {
        const board = stubBoard([]).board;
        const runner = stubRunner(async () => ok(), { publishSequence });
        // The backoff between tries, read off the retry's own log line: the heartbeat sleeps too.
        const sleeps: number[] = [];
        const rt = stubRuntime(board, runner, {
            log: (line) => {
                const wait = /retrying in (\d+) ms/.exec(line)?.[1];
                if (wait) sleeps.push(Number(wait));
            },
        });
        await runJob(rt, job(1));
        return { board, runner, sleeps, verdict: board.completed[0] };
    }

    it('retries a rejected credential and publishes, asking the board for nothing', async () => {
        const r = await publishing([rejected, landed]);

        expect(r.runner.published).toHaveLength(2);
        expect(r.verdict).toMatchObject({ status: 'succeeded', publication: { prNumber: 1 } });
        expect(r.sleeps).toEqual([PUBLISH_BACKOFF_MS[0]]);
    });

    it('retries when git found no credential, then publishes', async () => {
        const noToken = publishFailed("git push: fatal: could not read Username for 'https://github.com'", 'denied');
        const r = await publishing([noToken, landed]);

        expect(r.runner.published).toHaveLength(2);
        expect(r.verdict).toMatchObject({ status: 'succeeded' });
    });

    it('retries a GitHub server error after the push landed', async () => {
        const server = publishFailed(
            'gh pr create: GraphQL: Something went wrong while executing your query',
            'unknown'
        );
        const r = await publishing([server, landed]);

        expect(r.runner.published).toHaveLength(2);
        expect(r.verdict).toMatchObject({ status: 'succeeded' });
    });

    // Guard, not RED: a real refusal already failed at once before the retry existed.
    it('fails at once on a real refusal', async () => {
        const refusal = publishFailed(
            'git push: remote: Permission to acme/app.git denied to bot.\nfatal: Authentication failed',
            'denied'
        );
        const r = await publishing([refusal]);

        expect(r.runner.published).toHaveLength(1);
        expect(r.verdict).toMatchObject({ status: 'failed', failureKind: 'publish', failureCause: 'denied' });
        expect(r.sleeps).toEqual([]);
    });

    // Guard, not RED: a conflict and a stale revision were never retried.
    it.each([
        ['a conflict', publishFailed('git push: ! [rejected] HEAD (non-fast-forward)', 'conflict'), 'publish'],
        ['a stale revision', { ...publishFailed(STALE_REVISION_REASON, null), stale: true as const }, 'policy'],
    ])('fails at once on %s', async (_name, result, failureKind) => {
        const r = await publishing([result]);

        expect(r.runner.published).toHaveLength(1);
        expect(r.verdict).toMatchObject({ status: 'failed', failureKind });
    });

    it('gives up after three tries with the last reason', async () => {
        const first = publishFailed('git push: fatal: unable to access: returned error: 502', 'transport');
        const second = publishFailed('git push: fatal: unable to access: returned error: 503', 'transport');
        const third = publishFailed('gh pr create: HTTP 500: Internal Server Error', 'transport');
        const r = await publishing([first, second, third]);

        expect(r.runner.published).toHaveLength(3);
        expect(r.sleeps).toEqual([...PUBLISH_BACKOFF_MS]);
        expect(r.verdict).toMatchObject({ status: 'failed', failureKind: 'publish' });
        expect(r.verdict?.output).toContain('HTTP 500');
        expect(r.verdict?.output).not.toContain('returned error: 502');
    });
});

describe('the launch report and the end of the run', () => {
    function pending(agentImage: () => Promise<string | null>) {
        const board = stubBoard([]).board;
        const runner = Object.assign(
            stubRunner(async () => ok()),
            { agentImage }
        );
        const rt = stubRuntime(board, runner);
        const claimed = job(1);
        const state = newJobState();
        state.confirmLaunch = launchConfirmer(rt, claimed, null);
        return { board, rt, claimed, state };
    }

    it('lets the tail wait for a sample probe still in flight, reporting the launch once with the image', async () => {
        const noop = () => {};
        let release: (image: string) => void = noop;
        const { board, rt, claimed, state } = pending(() => new Promise((resolve) => (release = resolve)));

        void confirmOnProof(rt, claimed, state);
        expect(state.launchProbe).not.toBeNull();
        const tail = confirmOnProofAtTail(rt, claimed, state);
        await vi.waitFor(() => expect(release).not.toBe(noop));
        expect(board.environments).toEqual([]);
        release('sha256:img1');
        await tail;

        expect(board.environments).toHaveLength(1);
        expect(board.environments[0]?.imageId).toBe('sha256:img1');
        expect(state.confirmLaunch).toBeNull();
    });

    it('does not hold the tail on a launch-proof read that never answers', async () => {
        vi.useFakeTimers();
        try {
            const { board, rt, claimed, state } = pending(async () => 'sha256:img1');
            rt.runner.agentStarted = () => new Promise(() => {});
            void confirmOnProof(rt, claimed, state);
            let done = false;
            const tail = confirmOnProofAtTail(rt, claimed, state).then(() => {
                done = true;
            });
            await vi.advanceTimersByTimeAsync(4999);
            expect(done).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            await tail;
            expect(done).toBe(true);
            expect(board.environments).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('reports the launch with a null image when the image read never answers', async () => {
        vi.useFakeTimers();
        try {
            const { board, rt, claimed, state } = pending(() => new Promise(() => {}));
            const tail = confirmOnProofAtTail(rt, claimed, state);
            await vi.advanceTimersByTimeAsync(5000);
            await tail;

            expect(board.environments).toHaveLength(1);
            expect(board.environments[0]?.imageId).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });
});

/** The loop writes the start commit the sync reported before the agent runs, and a refused write never stops the run. */
const HEAD = 'a1'.repeat(20);
const BASE = 'b2'.repeat(20);

describe('the start commit the sync reports', () => {
    it('records the sync’s start commit and base before the agent runs', async () => {
        const claimed = job(1);
        const board = stubBoard([claimed]);
        let writtenWhenRunStarted = -1;
        const runner = stubRunner(
            async () => {
                writtenWhenRunStarted = board.board.startRevisionsWritten.length;
                return ok();
            },
            { sync: { ok: true, reason: null, fingerprint: 'h:before', head: HEAD, base: BASE } }
        );

        await drive({ ...board, runner });

        expect(board.board.startRevisionsWritten).toEqual([
            { id: claimed.id, leaseToken: claimed.leaseToken, head: HEAD, base: BASE },
        ]);
        expect(writtenWhenRunStarted).toBe(1);
    });

    it('writes nothing when the sync reports no start commit', async () => {
        const board = stubBoard([job(1)]);
        const runner = stubRunner(async () => ok(), {
            sync: { ok: true, reason: null, fingerprint: 'h:before' },
        });

        await drive({ ...board, runner });

        expect(board.board.startRevisionsWritten).toEqual([]);
    });

    it('runs the agent when the board refuses the start-commit write', async () => {
        const board = stubBoard([job(1)], { startRevisionWrite: 'rejected' });
        let ran = false;
        const runner = stubRunner(
            async () => {
                ran = true;
                return ok();
            },
            { sync: { ok: true, reason: null, fingerprint: 'h:before', head: HEAD, base: BASE } }
        );

        await drive({ ...board, runner });

        expect(ran).toBe(true);
        expect(board.board.completed).toHaveLength(1);
    });
});

/** A read-only thread stays on one commit, so its agent starts only once the board confirms which. */
describe('the start commit of a read-only run', () => {
    const OTHER = 'c3'.repeat(20);
    const SYNCED = { ok: true, reason: null, fingerprint: 'h:before', head: HEAD, base: BASE };
    type Options = NonNullable<Parameters<typeof stubBoard>[1]>;

    async function attempt(
        options: Options,
        { over = {}, sync = SYNCED, events = [] }: { over?: object; sync?: object; events?: string[] } = {}
    ) {
        const { board } = stubBoard([], options);
        const runner = stubRunner(
            async () => {
                events.push('launched');
                return ok();
            },
            { sync: sync as never }
        );
        runner.releaseFence = async () => {
            events.push('released');
        };
        const claimed = { ...job(1), repo: 'acme/widgets', access: 'read', publish: false, ...over } as BoardJob;
        const logs: string[] = [];
        // Half of this lease bounds the whole wait.
        await runJob(
            stubRuntime(board, runner, { log: (m) => logs.push(m), config: config({ DRIVER_LEASE_SECONDS: '30' }) }),
            claimed
        );
        return { board, events, logs };
    }
    const stored = (revision = HEAD) => ({ state: 'stored' as const, revision });
    const unconfirmed = { state: 'unconfirmed' as const, reason: 'the board is down' };

    it('is confirmed before the agent is launched, once', async () => {
        const events: string[] = [];
        const startConfirmation = async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            events.push('confirmed');
            return stored();
        };
        const run = await attempt({ startConfirmation }, { events });
        expect(events.slice(0, 2)).toEqual(['confirmed', 'launched']);
        expect(run.board.startRevisionsWritten).toHaveLength(1);
    });

    it('is asked for again after a lost answer, with the same commit, and starts no second checkout', async () => {
        const run = await attempt({ startConfirmation: (call) => (call < 3 ? unconfirmed : stored()) });
        expect(run.events).toContain('launched');
        expect(new Set(run.board.startRevisionsWritten.map((write) => write.head))).toEqual(new Set([HEAD]));
        expect(run.board.startRevisionsWritten).toHaveLength(3);
    });

    it('that is already recorded lets the run start when it is the tree’s', async () => {
        expect((await attempt({ startConfirmation: () => stored(HEAD) })).events).toContain('launched');
    });

    it('that differs from the tree’s ends the run with both named, and launches nothing', async () => {
        const run = await attempt({ startConfirmation: () => stored(OTHER) });
        expect(run.events).toEqual(['released']);
        expect(run.board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
        expect(run.board.completed[0]?.output).toContain(HEAD);
        expect(run.board.completed[0]?.output).toContain(OTHER);
    });

    it('the board refuses ends the run with a reason, and launches nothing', async () => {
        const run = await attempt({ startConfirmation: () => ({ state: 'refused', reason: 'BAD_BODY' }) });
        expect(run.events).toEqual(['released']);
        expect(run.board.completed[0]).toMatchObject({ status: 'failed' });
        expect(run.board.completed[0]?.output).toContain('BAD_BODY');
        expect(run.board.startRevisionsWritten).toHaveLength(1);
    });

    it('that a sync does not name hands the run back instead of starting unpinned', async () => {
        const run = await attempt({}, { sync: { ok: true, reason: null, fingerprint: 'h:before' } });
        expect(run.events).toEqual(['released']);
        expect(run.board.completed).toEqual([]);
        expect(run.board.interrupted[0]?.reason).toContain('no start commit');
        expect(run.board.startRevisionsWritten).toEqual([]);
    });

    it('of a run with no repository is none: it starts, and records nothing', async () => {
        const run = await attempt({}, { over: { repo: null }, sync: { ok: true, reason: null } });
        expect(run.events).toContain('launched');
        expect(run.board.interrupted).toEqual([]);
        expect(run.board.startRevisionsWritten).toEqual([]);
    });

    it('a stop during the wait parks the run at once and launches nothing', async () => {
        const options: Options = {
            startConfirmation: (_call, signal) => {
                options.cancelRequested = true;
                return new Promise((resolve) => {
                    signal?.addEventListener('abort', () => resolve(unconfirmed), { once: true });
                });
            },
        };
        const run = await attempt(options);
        expect(run.events).toEqual(['released']);
        expect(run.board.startRevisionsWritten).toHaveLength(1);
        expect(run.board.completed).toEqual([]);
    });

    it('a lost lease leaves the run to its holder', async () => {
        const run = await attempt({ startConfirmation: () => ({ state: 'lost' }) });
        expect(run.events).toEqual(['released']);
        expect([run.board.completed, run.board.interrupted]).toEqual([[], []]);
    });

    it('recorded before the claim is not asked for, and a writable run never waits', async () => {
        const never = { startConfirmation: () => Promise.reject(new Error('asked')) };
        const pinned = await attempt(never, { over: { startRevision: HEAD }, sync: { ok: true, reason: null } });
        expect([pinned.events[0], pinned.board.startRevisionsWritten]).toEqual(['launched', []]);
        const writable = await attempt({ ...never, startRevisionWrite: 'rejected' }, { over: { access: 'write' } });
        expect(writable.events[0]).toBe('launched');
    });
});

describe('a group the platform refused to start for a read-only run', () => {
    const read = { ...job(1), repo: 'acme/widgets', access: 'read', publish: false } as BoardJob;
    const refusedFor = async (syncError: Error) => {
        const { board } = stubBoard([], {});
        await runJob(
            stubRuntime(
                board,
                stubRunner(async () => ok(), { syncError })
            ),
            read
        );
        return board;
    };

    it('is a configuration fault for a permanent cause, and an ordinary interruption for a transient one', async () => {
        const permanent = await refusedFor(new StartupRefused('no such image', 'image'));
        expect([permanent.interrupted, permanent.completed]).toMatchObject([[], [{ failureKind: 'config' }]]);
        const transient = await refusedFor(new StartupRefused('no room', 'transient'));
        expect([transient.completed, transient.interrupted]).toMatchObject([[], [{ refused: true }]]);
        expect(transient.interrupted[0]).not.toHaveProperty('deferred');
    });

    it('waits, blocked, for an earlier runner still ending', async () => {
        const board = await refusedFor(new LeftoverTerminating('pod x is terminating'));
        expect(board.interrupted).toMatchObject([{ blocked: true }]);
        expect(board.interrupted[0]).not.toHaveProperty('deferred');
    });
});

describe('the bound on the wait for the start commit', () => {
    const read = { ...job(1), repo: 'acme/widgets', access: 'read', publish: false } as BoardJob;

    it('hands the run back once one deadline over every request and pause has passed', async () => {
        const { board } = stubBoard([], {});
        // A request that never answers is cut by the deadline too.
        board.confirmStartRevision = (_job, _revisions, signal) =>
            new Promise((resolve) => {
                signal?.addEventListener('abort', () => resolve({ state: 'unconfirmed', reason: 'timed out' }), {
                    once: true,
                });
            });
        const ctx = {
            rt: stubRuntime(
                board,
                stubRunner(async () => ok())
            ),
            job: read,
            state: { signal: new AbortController().signal },
        } as unknown as Parameters<typeof settleStartCommit>[0];
        const started = Date.now();
        const halt = await settleStartCommit(ctx, { ok: true, reason: null, head: HEAD, base: BASE }, 80);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(halt).toMatchObject({ halt: 'interrupt', refused: true, deferred: true });
        // Inside the budget: a board that never confirms ends the task with the reason, not never.
        expect(halt).not.toHaveProperty('blocked');
        expect((halt as { reason: string }).reason).toContain('timed out');
    });
});
