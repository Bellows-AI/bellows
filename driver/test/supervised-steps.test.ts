import { describe, expect, it, vi } from 'vitest';
import type { Bound } from '../src/poll.js';
import type { BoardJob } from '../src/board/board.js';
import { loadDriverConfig } from '../src/config.js';
import { runTimeoutMs } from '../src/claim.js';
import { dockerArgs } from '../src/docker/docker.js';
import { supervisorCreateArgs } from '../src/docker/docker-group.js';
import { runnerJobSpec } from '../src/k8s/k8s-podspec.js';
import { worktreeBranch, type PublishStep } from '../src/publish/publish.js';
import { pushWithLease } from '../src/publish/publish-stale.js';
import { TASK_MOUNT, TASK_VOLUME, taskVolumeName } from '../src/task-volume.js';
import { createStepBroker, StepChannelClosed, StepTimedOut, type StepSink } from '../src/step-control.js';
import {
    awaitFirstContact,
    GROUP_UP_POLL_MS,
    GROUP_UP_WAIT_MS,
    orderFinish,
    orderGo,
    runGateStep,
    runHelperStep,
    runServiceGenerationStep,
    runSyncStep,
    type SupervisedGroups,
    supervisedStepMembers,
    supervisedStepRunner,
} from '../src/supervisor/supervised-steps.js';
import { serviceRestartArgv } from '../src/container-scripts.js';
import { SOURCE_SCAN_DEADLINE_MS, scanSourceTree } from '../src/source-scan.js';
import {
    AGENT_CONTAINER,
    SUPERVISOR_CONTAINER,
    SUPERVISOR_CREDENTIAL_NAMES,
    SUPERVISOR_ENV,
    type StepRequest,
    type StepResult,
} from '../src/supervisor-contract.js';
import { type HelperPlan, lookupHelper } from '../src/supervisor/helpers.js';

/**
 * The supervised steps: what the sync, the probe, the publish, the helpers and the
 * reclaim ask of an attempt's supervisor, and the one rule about credentials — they ride the step,
 * and the agent container's spec never names, mounts or carries one.
 */
const USER = '44444444-4444-4444-8444-444444444444';
const SESSION = '33333333-3333-4333-8333-333333333333';
/** The board's token minted for one step (docs/connections.md). */
const MINTED_TOKEN = 'ghs_minted-for-step-0123456789';
/** A GitHub token a board still put on the claim: a reserved name, which the steps never forward. */
const CLAIM_TOKEN = 'ghs_claim-time-abcdef';
const CONTROL_TOKEN = 'supervisor-control-token-xyz';
const config = loadDriverConfig({ EXECUTOR: 'kubernetes' });

const job: BoardJob = {
    id: '11111111-1111-4111-8111-111111111111',
    command: 'fix the failing build',
    attempts: 1,
    maxAttempts: 1,
    lastAttempt: false,
    claimSeq: 1,
    leaseToken: '22222222-2222-4222-8222-222222222222',
    ingestToken: '33333333-3333-4333-8333-333333333333',
    leaseExpiresAt: '2026-08-29T12:05:00.000Z',
    executorType: 'claude-code',
    executorRefusal: null,
    providerKeyFromConnection: false,
    planRefusal: null,
    skillRefusal: null,
    masterPrompt:
        'Factory execution contract (factory-master-prompt/v1)\n\nFactory execution context\n- Mode: standalone',
    resumeSessionId: null,
    followUp: false,
    ownSession: false,
    continuesInterrupted: false,
    userId: USER,
    workspacePath: `bellows/${USER}`,
    rootCommand: 'fix the failing build',
    repo: 'Bellows-AI/bellows',
    env: { GITHUB_TOKEN: CLAIM_TOKEN, MEMBER_VAR: 'member' },
    supervisorEnv: { [SUPERVISOR_ENV.controlUrl]: 'http://driver:8130', [SUPERVISOR_ENV.controlToken]: CONTROL_TOKEN },
} as BoardJob;
const WORKTREE = `${TASK_MOUNT}/bellows`;

const ok = (stdout = ''): StepResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false });

/** A sink that records every submitted step and answers with `answer`. */
function sink(answer: (step: StepRequest, call: number) => StepResult | Error = () => ok()) {
    const submitted: StepRequest[] = [];
    const tokens: string[] = [];
    const impl: StepSink = {
        submit: async (token, step) => {
            tokens.push(token);
            submitted.push(step);
            const given = answer(step, submitted.length);
            if (given instanceof Error) throw given;
            return given;
        },
        awaitReport: () => Promise.reject(new Error('not used')),
        agentEnded: () => undefined,
        contacted: () => true,
        release: () => undefined,
        attach: () => undefined,
        cancel: (token, id) => cancels.push([token, id]),
    };
    const cancels: [string, string][] = [];
    return { host: { config, sink: impl }, submitted, tokens, cancels };
}

const publishStep = (over: Partial<PublishStep> = {}): PublishStep => ({
    label: 'git push',
    entrypoint: 'git',
    args: ['push'],
    env: true,
    inRepo: true,
    ...over,
});

describe('the publish steps over the supervisor', () => {
    it('hands the claim env to the step that reads it and never a GitHub token', async () => {
        const s = sink();
        const run = supervisedStepRunner(s.host, job, { kind: 'publish' });

        await run(publishStep({ label: 'git push', env: true }));
        await run(publishStep({ label: 'git commit', env: false, args: ['commit'] }));

        const [push, commit] = s.submitted;
        // A claim value under a reserved name never rides along.
        expect(push!.env).toMatchObject({ MEMBER_VAR: 'member' });
        expect(push!.env.GITHUB_TOKEN).toBeUndefined();
        expect(push!.env.GH_TOKEN).toBeUndefined();
        expect(JSON.stringify(s.submitted)).not.toContain(CLAIM_TOKEN);
        expect(commit!.env).toEqual({});
        // Addressed to this attempt's supervisor by its control token, run in the task worktree.
        expect(s.tokens).toEqual([CONTROL_TOKEN, CONTROL_TOKEN]);
        expect(push!.cwd).toBe(WORKTREE);
        expect(push!.argv).toEqual(['git', 'push']);
    });

    it('keeps the literal env a step names (paths and code, never credentials)', async () => {
        const s = sink();
        await supervisedStepRunner(s.host, job, { kind: 'probe' })(
            publishStep({ label: 'probe', env: false, inRepo: false, envLiterals: { REPO: WORKTREE } })
        );
        expect(s.submitted[0]).toMatchObject({ kind: 'probe', env: { REPO: WORKTREE } });
        expect(s.submitted[0]!.cwd).toBeUndefined();
    });

    it('derives a step with a remote effect from its operation, so a retried publish asks the same push', async () => {
        const first = sink();
        const second = sink();
        const op = 'fix/10@' + 'a'.repeat(40);
        await supervisedStepRunner(first.host, job, { kind: 'publish' })(publishStep({ op }));
        await supervisedStepRunner(second.host, job, { kind: 'publish' })(publishStep({ op }));
        expect(second.submitted[0]!.id).toBe(first.submitted[0]!.id);

        // A step without an operation reads the tree as it is now: it never replays an earlier answer.
        await supervisedStepRunner(first.host, job, { kind: 'probe' })(publishStep({ label: 'probe', env: false }));
        await supervisedStepRunner(second.host, job, { kind: 'probe' })(publishStep({ label: 'probe', env: false }));
        expect(second.submitted[1]!.id).not.toBe(first.submitted[1]!.id);
    });

    it('scopes a step identity to the attempt: another lease never names a live attempt’s step', async () => {
        const a = sink();
        const b = sink();
        const op = 'fix/10@' + 'b'.repeat(40);
        await supervisedStepRunner(a.host, job, { kind: 'publish' })(publishStep({ op }));
        await supervisedStepRunner(
            b.host,
            { ...job, leaseToken: '55555555-5555-4555-8555-555555555555' },
            { kind: 'publish' }
        )(publishStep({ op }));
        expect(b.submitted[0]!.id).not.toBe(a.submitted[0]!.id);
    });

    it('names a taken-over attempt’s step by the group’s lease, so it is the same step the lost driver asked (#829)', async () => {
        const prior = sink();
        const taken = sink();
        const op = 'fix/10@' + 'c'.repeat(40);
        const newLease = '66666666-6666-4666-8666-666666666666';
        await supervisedStepRunner(prior.host, job, { kind: 'publish' })(publishStep({ op }));
        await supervisedStepRunner(
            taken.host,
            { ...job, leaseToken: newLease, groupLease: job.leaseToken },
            { kind: 'publish' }
        )(publishStep({ op }));
        expect(taken.submitted[0]!.id).toBe(prior.submitted[0]!.id);
    });

    it('asks an unanswered step again under the same identity, and gives up after three asks', async () => {
        let calls = 0;
        const s = sink((_step, call) => {
            calls = call;
            return call < 3 ? new StepTimedOut('x') : ok('landed');
        });
        const result = await supervisedStepRunner(s.host, job, { kind: 'publish' })(publishStep({ op: 'fix/10@c' }));
        expect(result.stdout).toBe('landed');
        expect(calls).toBe(3);
        // Three deliveries of one call: the same effect and the same invocation, so a supervisor that
        // already ran it answers from its ledger.
        expect(new Set(s.submitted.map((step) => step.id)).size).toBe(1);
        expect(new Set(s.submitted.map((step) => step.invocation)).size).toBe(1);

        const hopeless = sink(() => new StepTimedOut('x'));
        await expect(supervisedStepRunner(hopeless.host, job, { kind: 'publish' })(publishStep())).rejects.toThrow(
            /was not answered in time/
        );
        expect(hopeless.submitted).toHaveLength(3);
    });

    it('gives every call its own invocation, a retried publish of the same operation included', async () => {
        const s = sink();
        const run = supervisedStepRunner(s.host, job, { kind: 'publish' });
        await run(publishStep({ op: 'fix/10@d' }));
        await run(publishStep({ op: 'fix/10@d' }));
        const [first, again] = s.submitted;
        expect(again!.id).toBe(first!.id);
        expect(again!.invocation).not.toBe(first!.invocation);
        expect(first!.invocation).toMatch(/^[A-Za-z0-9_.:-]{1,160}$/);
    });

    // The stale-lease recovery asks the same push again after it refreshed the remote: a deliberate
    // new call of the same effect, which a cached answer to the first call must never stand in for.
    it('runs the stale-push recovery’s second push over the step channel, under the same effect', async () => {
        const broker = createStepBroker();
        broker.open(CONTROL_TOKEN);
        const pushes: StepRequest[] = [];
        let serving = true;
        const supervisorLoop = (async () => {
            while (serving) {
                const pulled = await broker.next(CONTROL_TOKEN, 20, new AbortController().signal);
                if (!pulled || pulled === 'closed') continue;
                const [, verb] = pulled.argv;
                let answer: StepResult = ok();
                if (verb === 'push') {
                    pushes.push(pulled);
                    answer =
                        pushes.length === 1
                            ? { exitCode: 1, stdout: '', stderr: 'rejected (stale info)', timedOut: false }
                            : ok();
                }
                if (verb === 'rev-parse')
                    answer = ok(`${pulled.argv[2] === 'HEAD' ? 'a'.repeat(40) : 'b'.repeat(40)}\n`);
                if (verb === 'rev-list') answer = ok('0\n');
                broker.settle(CONTROL_TOKEN, pulled.id, pulled.invocation, answer);
            }
        })();
        const run = supervisedStepRunner({ config, sink: broker }, job, { kind: 'publish' });
        try {
            await pushWithLease(run, publishStep({ op: 'fix/10@e', args: ['push'] }), {
                branch: 'fix/10',
                sha: 'a'.repeat(40),
            });
        } finally {
            serving = false;
            await supervisorLoop;
        }
        expect(pushes).toHaveLength(2);
        expect(pushes[1]!.id).toBe(pushes[0]!.id);
        expect(pushes[1]!.invocation).not.toBe(pushes[0]!.invocation);
    });

    it('does not ask again once the attempt’s channel is closed', async () => {
        const s = sink(() => new StepChannelClosed('its step was answered'));
        await expect(supervisedStepRunner(s.host, job, { kind: 'publish' })(publishStep())).rejects.toThrow(
            /supervisor channel closed/
        );
        expect(s.submitted).toHaveLength(1);
    });

    it('fails a step in the tool’s own words, stderr first', async () => {
        const s = sink(() => ({
            exitCode: 1,
            stdout: 'out',
            stderr: 'remote: Permission to x denied\n',
            timedOut: false,
        }));
        await expect(supervisedStepRunner(s.host, job, { kind: 'publish' })(publishStep())).rejects.toThrow(
            /^remote: Permission to x denied\nout$/
        );
        const timedOut = sink(() => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }));
        await expect(supervisedStepRunner(timedOut.host, job, { kind: 'publish' })(publishStep())).rejects.toThrow(
            /exceeded its 600000ms deadline/
        );
    });

    it('refuses to submit anything for an attempt with no supervisor control channel', async () => {
        const s = sink();
        const { supervisorEnv: _gone, ...bare } = job;
        await expect(
            supervisedStepRunner(s.host, bare as BoardJob, { kind: 'publish' })(publishStep())
        ).rejects.toThrow(/no supervisor control channel/);
        expect(s.submitted).toEqual([]);
    });
});

describe('the sync and the helpers over the supervisor', () => {
    it('syncs a starting claim with the checkout and the remote and no GitHub credential', async () => {
        const s = sink(() => ok('{"ok":true,"reason":null,"fingerprint":"fp"}\n'));
        const result = await runSyncStep(s.host, job);

        expect(result).toEqual({ ok: true, reason: null, fingerprint: 'fp' });
        const [sync] = s.submitted;
        expect(sync).toMatchObject({ kind: 'sync', timeoutMs: 600_000 });
        expect(sync!.env).toMatchObject({
            MEMBER_VAR: 'member',
            CHECKOUT: WORKTREE,
            REMOTE: `${config.cloneBase}/Bellows-AI/bellows.git`,
            BRANCH: worktreeBranch(job),
        });
        for (const name of ['GITHUB_TOKEN', 'GH_TOKEN', 'CRED_HELPER', 'RESTORE']) {
            expect(sync!.env, name).not.toHaveProperty(name);
        }
    });

    it('syncs a starting replay claim at its start revision', async () => {
        const START = '2222222222222222222222222222222222222222';
        const s = sink(() => ok('{"ok":true,"reason":null,"fingerprint":"fp"}\n'));
        await runSyncStep(s.host, { ...job, replayStartRevision: START } as BoardJob);

        expect(s.submitted[0]!.env).toMatchObject({ START_REVISION: START });
        expect(s.submitted[0]!.env).not.toHaveProperty('RESTORE');
    });

    it('keeps a continuing replay claim in restore mode', async () => {
        const s = sink(() => ok('{"ok":true,"reason":null}\n'));
        await runSyncStep(s.host, {
            ...job,
            replayStartRevision: '2222222222222222222222222222222222222222',
            resumeSessionId: SESSION,
            followUp: true,
        } as BoardJob);

        expect(s.submitted[0]!.env).toMatchObject({ RESTORE: '1' });
        expect(s.submitted[0]!.env).not.toHaveProperty('START_REVISION');
    });

    it('drops a member START_REVISION from the sync env', async () => {
        const s = sink(() => ok('{"ok":true,"reason":null,"fingerprint":"fp"}\n'));
        await runSyncStep(s.host, {
            ...job,
            env: { ...job.env, START_REVISION: '3333333333333333333333333333333333333333' },
        } as BoardJob);

        expect(s.submitted[0]!.env).not.toHaveProperty('START_REVISION');
        expect(s.submitted[0]!.env).toMatchObject({ MEMBER_VAR: 'member' });
    });

    it('restores a continued session with no credential at all: nothing that touches the remote', async () => {
        const s = sink(() => ok('{"ok":true,"reason":null}\n'));
        await runSyncStep(s.host, { ...job, resumeSessionId: SESSION, followUp: true } as BoardJob);
        const env = s.submitted[0]!.env;
        expect(env.RESTORE).toBe('1');
        expect(env.GITHUB_TOKEN).toBeUndefined();
        expect(env.MEMBER_VAR).toBeUndefined();
        expect(env.CRED_HELPER).toBeUndefined();
    });

    it('reads a sync that printed no verdict, or timed out, as a failed sync saying why', async () => {
        const silent = sink(() => ok('npm warn\n'));
        expect(await runSyncStep(silent.host, job)).toMatchObject({
            ok: false,
            reason: expect.stringContaining('answered nothing readable'),
        });
        for (const verdict of ['null', '[]']) {
            expect(await runSyncStep(sink(() => ok(`${verdict}\n`)).host, job)).toMatchObject({
                ok: false,
                reason: expect.stringContaining('answered nothing readable'),
            });
        }
        const slow = sink(() => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }));
        expect(await runSyncStep(slow.host, job)).toMatchObject({
            ok: false,
            reason: expect.stringContaining('deadline'),
        });
    });

    it('has nothing to sync for a job with no repository', async () => {
        const s = sink();
        const commandOnly = { ...job, repo: undefined } as unknown as BoardJob;
        expect(await runSyncStep(s.host, commandOnly)).toEqual({ ok: true, reason: null });
        expect(s.submitted).toEqual([]);
    });

    it('gives a helper the claim env and no GitHub token, whether or not it writes to GitHub', async () => {
        const descriptor = lookupHelper('merge-conflict-probe');
        expect(descriptor).toBeTruthy();
        const reading = sink(() => ok('{}'));
        await runHelperStep(reading.host, job, {
            phase: 'pre',
            helperId: 'merge-conflict-probe',
            input: {},
            githubWriting: false,
        } as never);
        expect(reading.submitted[0]!.env.GITHUB_TOKEN).toBeUndefined();
        expect(reading.submitted[0]!.env.GH_TOKEN).toBeUndefined();
        expect(reading.submitted[0]!.env.HELPER_INPUT).toBeDefined();

        const writing = sink(() => ok('{}'));
        await runHelperStep(writing.host, job, {
            phase: 'pre',
            helperId: 'merge-conflict-probe',
            input: {},
            githubWriting: true,
        } as never);
        expect(writing.submitted[0]!.env.GITHUB_TOKEN).toBeUndefined();
        expect(writing.submitted[0]!.env.GH_TOKEN).toBeUndefined();
        expect(writing.submitted[0]!.env.HELPER_INPUT).toBeDefined();
        expect(writing.submitted[0]!.cwd).toBe(WORKTREE);
    });

    it('marks the publish step and a github-writing helper as github steps, and nothing else', async () => {
        const s = sink();
        await supervisedStepRunner(s.host, job, { kind: 'publish' })(publishStep());
        await supervisedStepRunner(s.host, job, { kind: 'probe' })(publishStep({ env: false, inRepo: false }));
        expect(s.submitted[0]!.github).toBe(true);
        expect(s.submitted[1]).not.toHaveProperty('github');

        const helper = async (githubWriting: boolean) => {
            const h = sink(() => ok('{}'));
            await runHelperStep(h.host, job, {
                phase: 'pre',
                helperId: 'merge-conflict-probe',
                input: {},
                githubWriting,
            } as never);
            return h.submitted[0]!;
        };
        expect((await helper(true)).github).toBe(true);
        expect(await helper(false)).not.toHaveProperty('github');
    });

    it('answers an unknown helper before anything is submitted', async () => {
        const s = sink();
        expect(await runHelperStep(s.host, job, { phase: 'pre', helperId: 'rm-rf', input: {} } as never)).toMatchObject(
            {
                ok: false,
                reason: 'unknown_helper',
            }
        );
        expect(s.submitted).toEqual([]);
    });

    it('releases the agent with what is left of the run budget, and ends the group by order', async () => {
        const s = sink();
        await orderGo(s.host, { ...job, setupMs: 120_000 } as BoardJob);
        await orderFinish(s.host, job);
        expect(s.submitted.map((step) => step.kind)).toEqual(['go', 'finish']);
        const budget = Number(s.submitted[0]!.env.BUDGET_MS);
        expect(budget).toBeGreaterThan(0);
        expect(budget).toBe(runTimeoutMs(config, job) - 120_000);
    });
});

describe('the declared gates over the supervisor (issue #773)', () => {
    const gate = { command: 'npm test', cwd: WORKTREE, env: { CI: 'true' }, timeoutMs: 600_000 };

    it('hands the gate container the command, the worktree and the env, as a step of its own', async () => {
        const s = sink(() => ok('passed'));
        expect(await runGateStep(s.host, job, gate)).toEqual(ok('passed'));
        expect(s.submitted).toEqual([
            expect.objectContaining({
                kind: 'gate',
                argv: ['npm test'],
                cwd: WORKTREE,
                env: { CI: 'true' },
                timeoutMs: 600_000,
            }),
        ]);
        expect(s.tokens).toEqual([CONTROL_TOKEN]);
    });

    it('gives every execution its own step, the same named gate run twice included', async () => {
        const s = sink();
        await runGateStep(s.host, job, gate);
        await runGateStep(s.host, job, gate);
        const [first, second] = s.submitted;
        expect(first?.id).not.toBe(second?.id);
        expect(first?.id.startsWith('gate-')).toBe(true);
        // The attempt scopes it, as every step id: another lease never names this one's.
        const other = sink();
        await runGateStep(other.host, { ...job, leaseToken: '99999999-9999-4999-8999-999999999999' }, gate);
        expect(other.submitted[0]?.id.split('-')[1]).not.toBe(first?.id.split('-')[1]);
    });

    it('cancels its step through the channel when the signal aborts, and rejects', async () => {
        const controller = new AbortController();
        let release = (): void => undefined;
        const s = sink();
        s.host.sink.submit = (_token, step, signal) =>
            new Promise((_resolve, reject) => {
                s.submitted.push(step);
                release = () => reject(new Error(`step ${step.id} was cancelled`));
                signal?.addEventListener('abort', release, { once: true });
            });
        const running = runGateStep(s.host, job, gate, controller.signal);
        controller.abort();
        await expect(running).rejects.toThrow(/cancelled/);
        expect(s.cancels).toEqual([[CONTROL_TOKEN, s.submitted[0]?.id]]);
    });

    it('submits nothing for a signal already aborted', async () => {
        const s = sink();
        await expect(runGateStep(s.host, job, gate, AbortSignal.abort())).rejects.toThrow(/cancelled/);
        expect(s.submitted).toEqual([]);
    });
});

describe('the supervised-step members both executors share', () => {
    const NOOP: HelperPlan = { phase: 'pre', helperId: 'noop', input: {}, githubWriting: false };

    /** An executor's groups stood in: whether the attempt has one, and every group it was asked to create. */
    function groupsOver(s: ReturnType<typeof sink>, opts: { has?: boolean; refuse?: Error } = {}) {
        const created: BoardJob[] = [];
        let has = opts.has ?? false;
        const groups: SupervisedGroups = {
            host: s.host,
            hasGroup: () => has,
            createGroup: async (attempt) => {
                created.push(attempt);
                if (opts.refuse) throw opts.refuse;
                has = true;
            },
            errorDetail: (e) => `in the executor's words: ${(e as Error).message}`,
        };
        return { members: supervisedStepMembers(groups), created };
    }

    it('creates a supervisor-only group once, and only for an attempt that has none', async () => {
        const s = sink(() => ok('{}'));
        const fresh = groupsOver(s);
        await fresh.members.probeTree(job);
        await fresh.members.snapshotTree(job, 'review-1');
        expect(fresh.created).toEqual([{ ...job, agent: false }]);

        const synced = groupsOver(s, { has: true });
        await synced.members.probeTree(job);
        expect(synced.created).toEqual([]);
        expect(s.submitted.map((step) => step.kind)).toEqual(['probe', 'snapshot', 'probe']);
    });

    // Issue #983: the gate manager's probes around a recorded gate, on either executor's transport.
    it('probes the tree around a gate: the fingerprint, the content key, and the mutation guard only when asked since a moment', async () => {
        const s = sink(() => ok('{"fingerprint":"h:1","content":"c:1","mutatedSince":false}\n'));
        const { members } = groupsOver(s, { has: true });

        expect(await members.probeGateTree(job, null)).toEqual({
            fingerprint: 'h:1',
            content: 'c:1',
            mutatedSince: false,
        });
        expect(await members.probeGateTree(job, 1_700_000_000_000.9)).toEqual({
            fingerprint: 'h:1',
            content: 'c:1',
            mutatedSince: false,
        });
        const [before, after] = s.submitted;
        expect(before).toMatchObject({ kind: 'probe', env: { REPO: WORKTREE } });
        expect((before as { env: Record<string, string> }).env).not.toHaveProperty('MUTATED_SINCE_MS');
        expect(after).toMatchObject({ kind: 'probe', env: { REPO: WORKTREE, MUTATED_SINCE_MS: '1700000000000' } });
    });

    it.each([
        ['a probe that failed', () => ok('')],
        ['an answer that is not JSON', () => ok('<html>')],
        ['a guard that is not a boolean', () => ok('{"fingerprint":"h:1","mutatedSince":"no"}')],
        ['an empty fingerprint', () => ok('{"fingerprint":"","mutatedSince":false}')],
    ])('reads %s as unknown, never as a clean tree', async (_what, answer) => {
        const { members } = groupsOver(sink(answer), { has: true });
        const probed = await members.probeGateTree(job, 5);
        expect(probed.mutatedSince === false && probed.fingerprint !== null).toBe(false);
    });

    it.each([
        ['missing', '{"fingerprint":"h:1","mutatedSince":false}'],
        ['empty', '{"fingerprint":"h:1","content":"","mutatedSince":false}'],
        ['not a string', '{"fingerprint":"h:1","content":7,"mutatedSince":false}'],
    ])('reads a content key that is %s as unknown', async (_what, answer) => {
        const { members } = groupsOver(
            sink(() => ok(answer)),
            { has: true }
        );
        expect((await members.probeGateTree(job, 5)).content).toBeNull();
    });

    it('creates nothing and submits nothing for an unknown helper id', async () => {
        const s = sink();
        const { members, created } = groupsOver(s);
        expect(await members.runHelper(job, { ...NOOP, helperId: 'rm-rf' })).toMatchObject({
            ok: false,
            reason: 'unknown_helper',
        });
        expect(created).toEqual([]);
        expect(s.submitted).toEqual([]);
    });

    it('fails a helper whose group is refused in the executor’s words, and throws a lost supervisor', async () => {
        const refused = sink();
        const { members } = groupsOver(refused, { refuse: new Error('the group was refused') });
        expect(await members.runHelper(job, NOOP)).toEqual({
            ok: false,
            reason: 'runner_error',
            message: "in the executor's words: the group was refused",
        });
        expect(refused.submitted).toEqual([]);

        const lost = groupsOver(
            sink(() => new StepChannelClosed('the helper')),
            { has: true }
        );
        await expect(lost.members.runHelper(job, NOOP)).rejects.toBeInstanceOf(StepChannelClosed);
    });

    it('throws a refused group from the publish, the probe and the snapshot, submitting nothing', async () => {
        const refusal = new Error('the group was refused');
        const s = sink();
        const { members } = groupsOver(s, { refuse: refusal });
        await expect(members.publishGit(job)).rejects.toBe(refusal);
        await expect(members.probeTree(job)).rejects.toBe(refusal);
        await expect(members.snapshotTree(job, 'review-1')).rejects.toBe(refusal);
        expect(s.submitted).toEqual([]);
    });
});

describe('which supervised steps the supervisor may end on a cancel', () => {
    const request = (cancelOnAbort: boolean) => {
        const s = sink();
        const run = supervisedStepRunner(s.host, job, { kind: 'probe' });
        return run({
            label: 'x',
            entrypoint: 'node',
            args: [],
            env: false,
            inRepo: false,
            ...(cancelOnAbort ? { cancelOnAbort: true as const } : {}),
        }).then(() => s.submitted[0]);
    };

    it('marks a step the caller may cancel, and no other', async () => {
        expect(await request(true)).toMatchObject({ cancellable: true });
        expect(await request(false)).not.toHaveProperty('cancellable');
    });

    it('never marks the startup sync or a publish step', async () => {
        const s = sink();
        await runSyncStep(s.host, job);
        const publish = supervisedStepRunner(s.host, job, { kind: 'publish' });
        await publish({ label: 'push', entrypoint: 'git', args: ['push'], env: true, inRepo: true });
        expect(s.submitted.length).toBeGreaterThan(1);
        for (const step of s.submitted) expect(step).not.toHaveProperty('cancellable');
    });
});

describe('the services’ generations over the supervisor (issue #773 D9)', () => {
    /** A sink whose steps never answer: only the signal of the call ends one. */
    const hanging = () => {
        const base = sink().host;
        return {
            ...base,
            sink: {
                ...base.sink,
                submit: (_token: string, _step: StepRequest, signal?: AbortSignal) =>
                    new Promise<StepResult>((_resolve, reject) =>
                        signal?.addEventListener('abort', () => reject(new Error('the step was cancelled')))
                    ),
            },
        };
    };

    it('ends at the absolute deadline of the wait it runs in (#869)', async () => {
        const call = runServiceGenerationStep(
            hanging(),
            job,
            { mode: 'bump', names: ['db'] },
            { deadline: Date.now() + 30 }
        );

        await expect(call).rejects.toThrow('the step was cancelled');
    });

    it('ends on the kill of the wait it runs in (#869)', async () => {
        const kill = new AbortController();
        const call = runServiceGenerationStep(
            hanging(),
            job,
            { mode: 'acked', names: ['db'] },
            { deadline: Date.now() + 600_000, signal: kill.signal }
        );
        kill.abort();

        await expect(call).rejects.toThrow('the step was cancelled');
    });

    it('is refused outright once the deadline has passed (#869)', async () => {
        const s = sink();

        await expect(
            runServiceGenerationStep(s.host, job, { mode: 'bump', names: ['db'] }, { deadline: Date.now() - 1 })
        ).rejects.toThrow(/out of time/);
        expect(s.submitted).toEqual([]);
    });

    it('reads or bumps the generations as a `restart` step of its own, a fresh one every call', async () => {
        const s = sink();
        expect(await runServiceGenerationStep(s.host, job, { mode: 'acked', names: ['db', 'cache'] })).toEqual(ok());
        await runServiceGenerationStep(s.host, job, { mode: 'bump', names: ['db', 'cache'] });
        const [read, bump] = s.submitted;
        expect(read).toMatchObject({ kind: 'restart', argv: serviceRestartArgv('acked', ['db', 'cache']), env: {} });
        expect(bump).toMatchObject({ kind: 'restart', argv: serviceRestartArgv('bump', ['db', 'cache']) });
        expect(read?.id).not.toBe(bump?.id);
        // A few files: well inside the broker's grace, never holding a step behind it for long.
        expect(read?.timeoutMs).toBeLessThanOrEqual(30_000);
        expect(s.tokens).toEqual([CONTROL_TOKEN, CONTROL_TOKEN]);
        // The re-arm before a bump is a `restart` step of the same shape.
        await runServiceGenerationStep(s.host, job, { mode: 'reset', names: ['db', 'cache'] });
        const reset = s.submitted[2];
        expect(reset).toMatchObject({ kind: 'restart', argv: serviceRestartArgv('reset', ['db', 'cache']) });
        expect(reset?.id).not.toBe(bump?.id);
    });
});

/** Everything a container of the group is handed, as one string: its env, args and the Secret keys it names. */
const holds = (container: unknown): string => JSON.stringify(container);

describe('the agent environment holds no publish token', () => {
    const group = runnerJobSpec(config, job, { id: SESSION, resume: false });
    const containers = group.spec.template.spec.containers;
    const agent = containers.find((c) => c.name === AGENT_CONTAINER)!;
    const supervisor = containers.find((c) => c.name === SUPERVISOR_CONTAINER)!;

    it('names no GitHub token in the pod spec or in a publish step', async () => {
        // No GitHub token reaches a spec builder or a step request; a claim value under the
        // reserved name reaches neither.
        expect(JSON.stringify(group)).not.toContain(MINTED_TOKEN);
        expect(JSON.stringify(group)).not.toContain(CLAIM_TOKEN);
        const s = sink();
        await supervisedStepRunner(s.host, job, { kind: 'publish' })(publishStep());
        expect(JSON.stringify(s.submitted)).not.toContain(MINTED_TOKEN);
        expect(s.submitted[0]!.env.GITHUB_TOKEN).toBeUndefined();
        expect(s.submitted[0]!.env.GH_TOKEN).toBeUndefined();
        expect(holds(agent)).not.toContain(MINTED_TOKEN);
    });

    it('gives the agent container neither the supervisor’s credential nor a route to the step channel', () => {
        const env = JSON.stringify(agent.env);
        for (const name of SUPERVISOR_CREDENTIAL_NAMES) expect(env).not.toContain(name);
        expect(env).not.toContain(CONTROL_TOKEN);
        expect(env).not.toContain('http://driver:8130');
        // What the agent finds its supervisor through is three mailbox paths: no URL, no token.
        expect(
            agent.env
                .filter((e) => e.name.startsWith('FACTORY_CTL_'))
                .map((e) => e.name)
                .sort()
        ).toEqual(['FACTORY_CTL_GO', 'FACTORY_CTL_IN', 'FACTORY_CTL_OUT']);
    });

    it('delivers no claim env to the supervisor container: a step carries its own', () => {
        const names = supervisor.env.map((e) => e.name);
        expect(names).not.toContain('GITHUB_TOKEN');
        expect(names).not.toContain('MEMBER_VAR');
        expect(holds(supervisor)).not.toContain(CLAIM_TOKEN);
        // It mounts the thread's task volume — the steps work on the task checkout — and the mailboxes.
        expect(supervisor.volumeMounts.some((m) => m.name === TASK_VOLUME && m.mountPath === TASK_MOUNT)).toBe(true);
    });

    it('holds the same line on docker: the agent container’s argv names no step credential', () => {
        const args = dockerArgs(config, job, { id: SESSION, resume: false }, { envFile: '/tmp/agent.env' }).join(' ');
        expect(args).not.toContain(MINTED_TOKEN);
        expect(args).not.toContain(CONTROL_TOKEN);
        for (const name of SUPERVISOR_CREDENTIAL_NAMES) expect(args).not.toContain(name);
        expect(args).toContain('FACTORY_CTL_GO=');
        // The supervisor mounts the task volume there too, and carries the control pair by env file, never argv.
        const supervisorArgs = supervisorCreateArgs(
            config,
            job,
            { exporting: false, agentless: false },
            '/tmp/env'
        ).join(' ');
        expect(supervisorArgs).toContain(taskVolumeName(job));
        expect(supervisorArgs).not.toContain(CONTROL_TOKEN);
        expect(supervisorArgs).not.toContain(CLAIM_TOKEN);
    });

    it('specs an agentless attempt’s group with no agent container at all', () => {
        const agentless = runnerJobSpec(config, { ...job, agent: false } as BoardJob, null);
        expect(agentless.spec.template.spec.containers.map((c) => c.name)).toEqual([SUPERVISOR_CONTAINER]);
    });
});

describe('awaitFirstContact', () => {
    const withToken: BoardJob = { ...job, supervisorEnv: { [SUPERVISOR_ENV.controlToken]: CONTROL_TOKEN } };
    /** A host whose sink answers `contacts` in turn, then the last one for ever. */
    const hostOf = (contacts: boolean[]) => {
        let calls = 0;
        const base = sink().host;
        return {
            host: {
                ...base,
                sink: { ...base.sink, contacted: () => contacts[Math.min(calls++, contacts.length - 1)]! },
            },
            calls: () => calls,
        };
    };
    const noSleep = () => {
        const slept: number[] = [];
        return { slept, sleep: async (ms: number) => void slept.push(ms) };
    };

    it('answers true at once for a supervisor that already pulled, without sleeping', async () => {
        const { slept, sleep } = noSleep();
        expect(
            await awaitFirstContact(hostOf([true]).host, withToken, { sleep, signal: new AbortController().signal })
        ).toBe(true);
        expect(slept).toEqual([]);
    });

    it('answers true for a job with no control token: there is no supervisor to wait for', async () => {
        const { slept, sleep } = noSleep();
        const never = hostOf([false]);
        expect(
            await awaitFirstContact(
                never.host,
                { ...job, supervisorEnv: {} },
                { sleep, signal: new AbortController().signal }
            )
        ).toBe(true);
        expect(never.calls()).toBe(0);
        expect(slept).toEqual([]);
    });

    it('polls until the first contact, probing between polls', async () => {
        const { slept, sleep } = noSleep();
        const probe = vi.fn(async () => undefined);
        const h = hostOf([false, false, false, false, true]); // read before and after each probe
        expect(await awaitFirstContact(h.host, withToken, { sleep, signal: new AbortController().signal, probe })).toBe(
            true
        );
        expect(slept).toEqual([GROUP_UP_POLL_MS, GROUP_UP_POLL_MS]);
        expect(probe).toHaveBeenCalledTimes(2);
    });

    /** A contact flag the test flips from inside a probe, as a supervisor polling during the probe's request would. */
    const contactDuring = () => {
        let contacted = false;
        const base = sink().host;
        return {
            host: { ...base, sink: { ...base.sink, contacted: () => contacted } },
            land: () => {
                contacted = true;
            },
        };
    };

    it('counts a contact that lands during a probe which eats the rest of the wait', async () => {
        const { sleep } = noSleep();
        const c = contactDuring();
        const probe = async () => c.land();
        expect(
            await awaitFirstContact(c.host, withToken, { sleep, signal: new AbortController().signal, probe, ms: 1 })
        ).toBe(true);
    });

    it('counts a contact that lands during a probe which then throws', async () => {
        const { sleep } = noSleep();
        const c = contactDuring();
        const probe = async () => {
            c.land();
            throw new Error('the earlier supervisor stopped serving');
        };
        expect(
            await awaitFirstContact(c.host, withToken, { sleep, signal: new AbortController().signal, probe, ms: 1 })
        ).toBe(true);
    });

    it('hands each probe the deadline and the kill of the wait, for its requests to end by (#869)', async () => {
        const { sleep } = noSleep();
        const kill = new AbortController();
        const probe = vi.fn(async (_bound: Bound) => undefined);

        await awaitFirstContact(hostOf([false, true]).host, withToken, { sleep, signal: kill.signal, probe });

        expect(probe).toHaveBeenCalledWith({ deadline: expect.any(Number), signal: kill.signal });
    });

    it('ends on elapsed time, probe time included, not on a count of polls', async () => {
        const { slept, sleep } = noSleep();
        let now = 0;
        const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
            now += 120_000;
            return now;
        });
        try {
            expect(
                await awaitFirstContact(hostOf([false]).host, withToken, {
                    sleep,
                    signal: new AbortController().signal,
                })
            ).toBe(false);
        } finally {
            spy.mockRestore();
        }
        expect(slept.length).toBeLessThan(20);
        expect(GROUP_UP_WAIT_MS / GROUP_UP_POLL_MS).toBeGreaterThan(slept.length);
    });

    it('throws the killed error at once for a stopped job, before any contact is read', async () => {
        const { slept, sleep } = noSleep();
        const h = hostOf([true]);
        await expect(awaitFirstContact(h.host, withToken, { sleep, signal: AbortSignal.abort() })).rejects.toThrow(
            /killed while its task group came up/
        );
        expect(h.calls()).toBe(0);
        expect(slept).toEqual([]);
    });

    it('throws killed, not true, when the supervisor answered but the job was killed', async () => {
        await expect(
            awaitFirstContact(hostOf([true]).host, withToken, {
                sleep: async () => undefined,
                signal: AbortSignal.abort(),
            })
        ).rejects.toThrow(/killed while its task group came up/);
    });

    it('throws killed, not false, when the kill lands in the last sleep before the bound', async () => {
        let now = 0;
        const killed = new AbortController();
        const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
        try {
            await expect(
                awaitFirstContact(hostOf([false]).host, withToken, {
                    sleep: async () => {
                        now += GROUP_UP_WAIT_MS;
                        killed.abort();
                    },
                    signal: killed.signal,
                })
            ).rejects.toThrow(/killed while its task group came up/);
        } finally {
            spy.mockRestore();
        }
    });

    it('lets the killed error win over what the probe threw after the kill', async () => {
        const killed = new AbortController();
        await expect(
            awaitFirstContact(hostOf([false]).host, withToken, {
                sleep: async () => undefined,
                signal: killed.signal,
                probe: async () => {
                    killed.abort();
                    throw new Error('the container is held: CreateContainerConfigError');
                },
            })
        ).rejects.toThrow(/killed while its task group came up/);
    });

    it('propagates what the probe threw when the job was not killed', async () => {
        await expect(
            awaitFirstContact(hostOf([false]).host, withToken, {
                sleep: async () => undefined,
                signal: new AbortController().signal,
                probe: async () => {
                    throw new Error('held');
                },
            })
        ).rejects.toThrow('held');
    });
});

describe('the source scan over the supervisor', () => {
    /** A sink whose first step (the scan) hangs until its wait is given up; every later step answers at once. */
    function hangingSink() {
        const submitted: StepRequest[] = [];
        const cancels: [string, string][] = [];
        const impl: StepSink = {
            submit: (_token, step, signal) => {
                submitted.push(step);
                if (submitted.length > 1) return Promise.resolve(ok('{"ok":true}'));
                return new Promise((_, reject) => {
                    signal?.addEventListener('abort', () => reject(new Error('the wait was given up')), { once: true });
                });
            },
            awaitReport: () => Promise.reject(new Error('not used')),
            agentEnded: () => undefined,
            contacted: () => true,
            release: () => undefined,
            attach: () => undefined,
            cancel: (token, id) => cancels.push([token, id]),
        };
        return { host: { config, sink: impl }, submitted, cancels };
    }
    const subtask = {
        ...job,
        sourceVolume: { rootJobId: '99999999-9999-4999-8999-999999999999', repo: job.repo },
    } as BoardJob;

    it('carries its own 120 s limit, so the supervisor ends the scan itself and not after the inherited 600 s', async () => {
        const s = sink(() => ok('{"ok":true,"digest":"abc"}'));
        const digest = await scanSourceTree(subtask, supervisedStepRunner(s.host, subtask, { kind: 'probe' }));
        expect(digest).toBe('abc');
        expect(s.submitted[0]?.timeoutMs).toBe(SOURCE_SCAN_DEADLINE_MS);
    });

    it("scans the source's checkout, and the whole volume for a coordinator's subtask on a repository", async () => {
        const envOf = async (source: BoardJob) => {
            const s = sink(() => ok('{"ok":true,"digest":"abc"}'));
            await scanSourceTree(source, supervisedStepRunner(s.host, source, { kind: 'probe' }));
            return s.submitted[0]?.env;
        };
        expect(job.repo).toBeTruthy();
        const own = await envOf(subtask);
        expect(own?.SOURCE_CHECKOUT).toBe(`/source/${job.repo?.split('/')[1]}`);
        // The run names a repository, its source has none: the checkout it would look for is not there.
        const coordinators = await envOf({ ...subtask, sourceVolume: { ...subtask.sourceVolume!, repo: null } });
        expect(coordinators?.SOURCE_ROOT).toBe('/source');
        expect(coordinators && 'SOURCE_CHECKOUT' in coordinators).toBe(false);
    });

    it('cancels a scan nobody waits for any more, not only stops waiting, and the next step starts at once', async () => {
        const s = hangingSink();
        const bound = AbortSignal.timeout(20);
        const run = supervisedStepRunner(s.host, subtask, { kind: 'probe', signal: bound });
        expect(await scanSourceTree(subtask, run)).toBeNull();
        expect(s.cancels).toEqual([[CONTROL_TOKEN, s.submitted[0]!.id]]);
        // The next step of the attempt is not held behind the scan.
        await supervisedStepRunner(s.host, subtask, { kind: 'probe' })(
            publishStep({ entrypoint: 'node', args: ['-e', '1'] })
        );
        expect(s.submitted).toHaveLength(2);
    });

    it('does not cancel a scan that answered', async () => {
        const s = sink(() => ok('{"ok":true,"digest":"abc"}'));
        await scanSourceTree(
            subtask,
            supervisedStepRunner(s.host, subtask, { kind: 'probe', signal: AbortSignal.timeout(5_000) })
        );
        expect(s.cancels).toEqual([]);
    });
});
