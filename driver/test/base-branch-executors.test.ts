import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { RESERVED_ENV_NAMES, runnerClaimEnv } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { dockerArgs } from '../src/docker/docker.js';
import { gateCreateArgs, reviewerCreateArgs } from '../src/docker/docker-group.js';
import { createDockerRunner } from '../src/docker/docker-runner.js';
import { withTaskVolume } from './fixtures/task-volume-daemon.js';
import { type StepSink, StepChannelClosed, StepTokenUnanswered } from '../src/step-control.js';
import { type StepRequest, SUPERVISOR_ENV, type StepResult } from '../src/supervisor-contract.js';
import { runnerJobSpec } from '../src/k8s/k8s-podspec.js';
import { REPO_ROOT, readRepoFile } from './fixtures/repo-files.js';
import { k8sSyncStep } from './k8s-sync-step.js';
import type { CheckpointRead } from '../src/board/board-checkpoint.js';
import { taskVolumeName } from '../src/task-volume.js';
import { EXECUTORS, type Read } from './fixtures/read-only-executors.js';
import { readOnlyClaim } from './fixtures/read-only-claim.js';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { StartConfirmation } from '../src/board/board-start-revision.js';
import { runJob } from '../src/loop/loop-run.js';
import { SYNC_FAILURE_KINDS } from '../src/publish/publish.js';
import { git, hasGit, runScript, setupWorktreeFixture } from './fixtures/git-worktree-support.js';
import { config, ok, stubBoard, stubRunner, stubRuntime } from './fixtures/loop-stubs.js';

/**
 * A claim that names its base branch on BOTH executors: the startup sync
 * carries BASE_BRANCH as a literal on docker and kubernetes alike, and a claim without one, or
 * with a value no branch can have, carries none.
 */

const USER = '44444444-4444-4444-8444-444444444444';
const ROOT = '55555555-5555-4555-8555-555555555555';

const base: BoardJob = {
    id: ROOT,
    rootJobId: ROOT,
    command: 'do the work',
    rootCommand: 'do the work',
    attempts: 1,
    maxAttempts: 3,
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
    masterPrompt: 'Factory execution contract (factory-master-prompt/v1)',
    resumeSessionId: null,
    followUp: false,
    ownSession: false,
    continuesInterrupted: false,
    userId: USER,
    workspacePath: `bellows/${USER}`,
    repo: 'Bellows-AI/bellows',
    env: {},
};
const onSandbox: BoardJob = { ...base, baseBranch: 'sandbox-base' };
const malformed: BoardJob = { ...base, baseBranch: '-x;rm' };

/** The env of the sync step the docker runner submits to the attempt's supervisor for `job`. */
const dockerSync = async (job: BoardJob): Promise<Record<string, string>> => {
    const steps: StepRequest[] = [];
    const sink: StepSink = {
        submit: async (_token, step) => {
            steps.push(step);
            return { exitCode: 0, stdout: '{"ok":true,"reason":null}', stderr: '', timedOut: false };
        },
        awaitReport: () => new Promise(() => undefined),
        agentEnded: () => undefined,
        contacted: () => true,
        release: () => undefined,
        attach: () => undefined,
        cancel: () => undefined,
    };
    const supervised: BoardJob = {
        ...job,
        supervisorEnv: { [SUPERVISOR_ENV.controlUrl]: 'http://driver:8130', [SUPERVISOR_ENV.controlToken]: 'tok' },
    };
    const exec = async () => ({ stdout: '' });
    await createDockerRunner(loadDriverConfig({}), undefined, withTaskVolume(exec), { steps: sink }).syncCheckout(
        supervised
    );
    return steps[0]!.env;
};
/** The env of the sync step the kubernetes runner submits to the attempt's supervisor for `job`. */
const k8sSyncEnv = async (job: BoardJob): Promise<Record<string, string>> => (await k8sSyncStep(job)).env;

describe('the startup sync of a claim with a base branch', () => {
    it('on docker: BASE_BRANCH in the sync step’s env', async () => {
        expect(await dockerSync(onSandbox)).toMatchObject({ BASE_BRANCH: 'sandbox-base' });
    });

    it('on kubernetes: the same literal, in the sync step’s env', async () => {
        expect(await k8sSyncEnv(onSandbox)).toMatchObject({ BASE_BRANCH: 'sandbox-base' });
    });

    it.each([
        ['no base branch', base],
        ['a value no branch can have', malformed],
    ])('carries none for %s, on either executor', async (_case, job) => {
        expect(await dockerSync(job)).not.toHaveProperty('BASE_BRANCH');
        expect(await k8sSyncEnv(job)).not.toHaveProperty('BASE_BRANCH');
    });
});

describe('the run of a claim with a base branch', () => {
    const SESSION = { id: '33333333-3333-4333-8333-333333333333', resume: false };
    const dockerRun = (job: BoardJob) => dockerArgs(loadDriverConfig({}), job, SESSION, { envFile: '/tmp/env-file' });
    const k8sRunEnv = (job: BoardJob) =>
        runnerJobSpec(loadDriverConfig({ EXECUTOR: 'kubernetes' }), job, SESSION).spec.template.spec.containers[0]!
            .env as { name: string; value?: string }[];

    it('hands the agent BELLOWS_BASE_BRANCH on both executors, never BASE_BRANCH', () => {
        expect(dockerRun(onSandbox)).toContain('BELLOWS_BASE_BRANCH=sandbox-base');
        expect(dockerRun(onSandbox).some((arg) => arg.startsWith('BASE_BRANCH='))).toBe(false);
        const env = k8sRunEnv(onSandbox);
        expect(env).toEqual(expect.arrayContaining([{ name: 'BELLOWS_BASE_BRANCH', value: 'sandbox-base' }]));
        expect(env.map((entry) => entry.name)).not.toContain('BASE_BRANCH');
    });

    it('hands it to an opencode run too', () => {
        const opencode = { ...onSandbox, executorType: 'opencode' } as BoardJob;
        const argv = dockerArgs(loadDriverConfig({}), opencode, null, { envFile: '/tmp/env-file' });
        expect(argv).toContain('BELLOWS_BASE_BRANCH=sandbox-base');
    });

    it('hands none without one', () => {
        expect(dockerRun(base).some((arg) => arg.includes('BASE_BRANCH='))).toBe(false);
        expect(k8sRunEnv(base).map((entry) => entry.name)).not.toContain('BELLOWS_BASE_BRANCH');
    });
});

it('reserves BASE_BRANCH from member env, so no member value can move a task’s base', () => {
    expect(RESERVED_ENV_NAMES).toEqual(expect.arrayContaining(['BASE_BRANCH', 'BELLOWS_BASE_BRANCH']));
});

it('reserves the gateway pair names a github step is handed', () => {
    expect(RESERVED_ENV_NAMES).toEqual(expect.arrayContaining(['FACTORY_GH_GATEWAY_URL', 'FACTORY_GH_GATEWAY_TOKEN']));
});

/*
 * The credential canary's in-process proof (scripts/credential-canary.mjs): the ratchet's `env` lines equal the exposures
 * the driver's own container builders produce, on docker and on kubernetes. It lives here, beside the other tests that
 * already import these builders, so the canary's own test stays off the driver reach budget.
 */
interface CanaryModule {
    RATCHET_FILE: string;
    CLASSES: Record<string, { env: string | null; roles: string[] }>;
    parseRatchet: (text: string) => string[];
    exposure: (cls: string, surface: string, vantage: string) => string | null;
}
const canaryModule = (await import(
    pathToFileURL(join(REPO_ROOT, 'scripts/credential-canary.mjs')).href
)) as CanaryModule;
const CANARY_RATCHET = canaryModule.parseRatchet(readRepoFile(canaryModule.RATCHET_FILE));
const CANARY_MODEL_NAMES = [
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_COMPATIBLE_API_KEY',
];
const CANARY_ROOT_ID = '55555555-5555-4555-8555-555555555555';
const CANARY_USER = '44444444-4444-4444-8444-444444444444';
const canaryJob: BoardJob = {
    id: CANARY_ROOT_ID,
    rootJobId: CANARY_ROOT_ID,
    command: 'do the work',
    rootCommand: 'do the work',
    attempts: 1,
    maxAttempts: 3,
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
    masterPrompt: 'Factory execution contract (factory-master-prompt/v1)',
    resumeSessionId: null,
    followUp: false,
    ownSession: false,
    continuesInterrupted: false,
    userId: CANARY_USER,
    workspacePath: `bellows/${CANARY_USER}`,
    repo: 'example-org/example-repo',
    gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
    reviewerProfiles: ['security'],
    env: {
        ...Object.fromEntries(CANARY_MODEL_NAMES.map((name) => [name, `value-of-${name}`])),
        OPENCODE_CONFIG_CONTENT: '{"provider":{"example":{"options":{"apiKey":"value-of-key"}}}}',
    },
};
const CANARY_FORWARDED = {
    SECRETS_OPERATION_KEY: 'x',
    ARTIFACTS_SECRET_ACCESS_KEY: 'x',
};
const canaryDockerCfg = loadDriverConfig(CANARY_FORWARDED);
const canaryK8sCfg = loadDriverConfig({
    ...CANARY_FORWARDED,
    EXECUTOR: 'kubernetes',
    RUNNER_CREDENTIALS_SECRET: 'runner-credentials',
});
/** Claude Code runs every job as a session; OpenCode refuses a minted one. */
const canarySessionOf = (job: BoardJob) =>
    job.executorType === 'opencode' ? null : { id: '33333333-3333-4333-8333-333333333333', resume: false };
const canaryDashE = (argv: string[]): string[] =>
    argv.flatMap((arg, i) => (argv[i - 1] === '-e' ? [arg.split('=')[0] as string] : []));
const CANARY_BROKER = createRequire(import.meta.url)(join(REPO_ROOT, 'docker/executor-common/factory-tool.cjs')) as {
    toolEnv: (env: Record<string, string>, sharedTmp?: string, mode?: { reviewer?: boolean }) => Record<string, string>;
};
type CanaryRole = 'agent' | 'tool' | 'reviewer' | 'gate';
const CANARY_ROLES: CanaryRole[] = ['agent', 'tool', 'reviewer', 'gate'];

/** The env names each container of one attempt is created with, per platform and role. */
function canaryEnvNames(platform: 'docker' | 'kubernetes', job: BoardJob): Record<CanaryRole, string[]> {
    let agent: string[];
    let reviewer: string[];
    let gate: string[];
    if (platform === 'docker') {
        const argv = dockerArgs(canaryDockerCfg, job, canarySessionOf(job), { envFile: '/tmp/env-file' });
        agent = [...canaryDashE(argv), ...Object.keys(runnerClaimEnv(job))];
        reviewer = canaryDashE(reviewerCreateArgs(canaryDockerCfg, job));
        gate = canaryDashE(gateCreateArgs(canaryDockerCfg, job, 'node:24'));
    } else {
        const spec = runnerJobSpec(canaryK8sCfg, job, canarySessionOf(job)).spec.template.spec;
        const named = (name: string): string[] =>
            (spec.initContainers ?? []).find((c) => c.name === name)?.env.map((e) => e.name) ?? [];
        agent = (spec.containers[0]?.env ?? []).map((e) => e.name);
        reviewer = named('reviewer');
        gate = named('gate');
    }
    const tool = Object.keys(CANARY_BROKER.toolEnv(Object.fromEntries(agent.map((name) => [name, 'v']))));
    return { agent, reviewer, gate, tool };
}

/** The `env` exposure lines of one executor: each class whose env name a container of that role is created with. */
function canaryEnvLines(platform: 'docker' | 'kubernetes', type: 'claude-code' | 'opencode'): string[] {
    const executor = type === 'opencode' ? 'opencode' : 'claude';
    // The board hands a claim no model credential (the gateway holds them): the fixture omits the names.
    const claimed = canaryJob.env ?? {};
    const env = Object.fromEntries(Object.entries(claimed).filter(([name]) => !CANARY_MODEL_NAMES.includes(name)));
    const names = canaryEnvNames(platform, { ...canaryJob, env, executorType: type });
    const lines: string[] = [];
    for (const [cls, { env }] of Object.entries(canaryModule.CLASSES)) {
        for (const role of CANARY_ROLES) {
            const line =
                env && names[role].includes(env) ? canaryModule.exposure(cls, 'env', `${executor}/${role}`) : null;
            if (line) lines.push(line);
        }
    }
    return lines.sort();
}

const canaryListedEnv = (executor: string): string[] =>
    CANARY_RATCHET.filter((line) => line.split(' ')[1] === 'env' && line.split(' ')[2]?.startsWith(`${executor}/`));

describe('the exposures of today, from the driver container builders', () => {
    it('gives no role of the claude executor a model credential', () => {
        expect(canaryEnvLines('docker', 'claude-code')).toEqual(canaryListedEnv('claude'));
        expect(canaryEnvLines('docker', 'claude-code')).toEqual([]);
    });

    it('gives no role of the opencode executor a model credential', () => {
        expect(canaryEnvLines('docker', 'opencode')).toEqual([]);
    });

    it('builds the same claude exposures on kubernetes as on docker', () => {
        expect(canaryEnvLines('kubernetes', 'claude-code')).toEqual(canaryEnvLines('docker', 'claude-code'));
    });

    it('builds the same opencode exposures on kubernetes as on docker', () => {
        expect(canaryEnvLines('kubernetes', 'opencode')).toEqual(canaryEnvLines('docker', 'opencode'));
    });

    it('forwards no secret-store key and no artifact-store credential to any container', () => {
        for (const platform of ['docker', 'kubernetes'] as const) {
            const names = Object.values(canaryEnvNames(platform, { ...canaryJob, executorType: 'opencode' })).flat();
            expect(names.filter((name) => /^(SECRETS_|ARTIFACTS_)/.test(name))).toEqual([]);
        }
    });
});

/**
 * Which claims of a read-only thread check out and which continue (docs/agents.md), through each executor's real
 * `syncCheckout`: the thread's recorded start commit (the pin), the session and the volume decide, never the branch.
 */
const PIN = 'a'.repeat(40);
const SESSION = '66666666-6666-4666-8666-666666666666';
const job = readOnlyClaim;

const checkpoint = (over: object = {}): CheckpointRead => ({
    state: 'found',
    checkpoint: {
        bytes: 4,
        truncated: false,
        superseded: false,
        chunks: [{ offset: 0, length: 4, sha256: 'd'.repeat(64) }],
        ...over,
    },
});
const NONE: CheckpointRead = { state: 'none' };

/** What the one sync step was told: the pin, `keep`, `restore`, or nothing of the three. */
const modeOf = (env: Record<string, string> | undefined) => ({
    ...(env?.START_REVISION === undefined ? {} : { pin: env.START_REVISION }),
    ...(env?.KEEP_TREE === undefined ? {} : { keep: env.KEEP_TREE }),
    ...(env?.RESTORE === undefined ? {} : { restore: env.RESTORE }),
});

const CLAIMS: [string, Partial<BoardJob>][] = [
    ['a retry', { followUp: false }],
    ['a follow-up', { followUp: true }],
];

describe.each(EXECUTORS)('a read-only claim on %s', (_executor, syncOn) => {
    const sync = (claimed: BoardJob, volumes: readonly number[], read: Read) => syncOn(claimed, { volumes, read });
    const volume = (generation: number) => taskVolumeName(job(), generation);

    describe.each(CLAIMS)('%s with no recorded commit', (_claim, over) => {
        it.each([[[1]], [[2]]])('keeps what is on the volume %j and asks for its commit', async (volumes) => {
            const run = await sync(job(over), volumes, checkpoint());
            expect(run.value).toMatchObject({ ok: true });
            expect(run.steps.map(modeOf)).toEqual([{ keep: '1' }]);
            expect([run.created, run.reads]).toEqual([[], 0]);
        });

        it('checks out on a new volume where it is lost, and reads no checkpoint', async () => {
            const run = await sync(job(over), [], checkpoint());
            expect(run.value).toMatchObject({ ok: true });
            expect(run.steps.map(modeOf)).toEqual([{ keep: '1' }]);
            expect([run.created, run.reads]).toEqual([[volume(1)], 0]);
        });

        it('is refused when it names a session, on either volume', async () => {
            for (const volumes of [[], [1]]) {
                const run = await sync(job({ ...over, resumeSessionId: SESSION }), volumes, checkpoint());
                expect(run.value).toMatchObject({ ok: false, kind: 'checkpoint_unrestorable' });
                expect(run.value?.reason).toContain('no start commit is recorded');
                expect([run.steps, run.created]).toEqual([[], []]);
            }
        });
    });

    describe.each(CLAIMS)('%s with a recorded commit and no session', (claim, over) => {
        const pinned = job({ ...over, startRevision: PIN });

        it.each([[[1]], [[2]]])('is given the commit on the volume %j: kept, or created there', async (volumes) => {
            const run = await sync({ ...pinned }, volumes, NONE);
            expect(run.value).toMatchObject({ ok: true });
            expect(run.steps.map(modeOf)).toEqual([{ pin: PIN, keep: '1' }]);
            expect(run.created).toEqual([]);
        });

        it('checks out at the commit where the volume is lost and no checkpoint is stored', async () => {
            const run = await sync({ ...pinned }, [], NONE);
            expect(run.value).toMatchObject({ ok: true });
            expect(run.steps.map(modeOf)).toEqual([{ pin: PIN, keep: '1' }]);
            expect(run.created).toHaveLength(1);
        });

        it('restores a stored checkpoint only as a follow-up', async () => {
            const run = await sync({ ...pinned }, [], checkpoint());
            expect(run.value).toMatchObject({ ok: true });
            if (claim === 'a follow-up') {
                expect(run.steps).toHaveLength(2);
                expect(run.steps[0]).toMatchObject({ RESTORE_FEED: '1' });
                expect(modeOf(run.steps[1])).toEqual({ restore: '1' });
                expect(run.created).toEqual([volume(2)]);
            } else {
                expect(run.steps.map(modeOf)).toEqual([{ pin: PIN, keep: '1' }]);
            }
        });
    });

    it.each([
        ['gone', { state: 'gone' } as CheckpointRead],
        ['cut', checkpoint({ truncated: true, chunks: [] })],
    ])('a follow-up whose checkpoint is %s ends with a reason and moves to no other commit', async (_name, read) => {
        const run = await sync(job({ followUp: true, startRevision: PIN }), [], read);
        expect(run.value).toMatchObject({ ok: false, kind: 'checkpoint_unrestorable' });
        expect([run.steps, run.created]).toEqual([[], []]);
    });

    it.each([
        ['failed', async () => Promise.reject(new Error('503'))],
        ['malformed', async () => ({ state: 'unread' }) as unknown as CheckpointRead],
    ])('a %s checkpoint read starts nothing and creates no volume', async (_name, read) => {
        const run = await sync(job({ followUp: true, startRevision: PIN }), [], read as () => Promise<CheckpointRead>);
        expect(run.value?.ok ?? false).toBe(false);
        expect([run.steps, run.created]).toEqual([[], []]);
    });

    describe.each(CLAIMS)('%s that resumes a session at a recorded commit', (_claim, over) => {
        const resumed = () => job({ ...over, startRevision: PIN, resumeSessionId: SESSION });

        it('continues the tree on the volume', async () => {
            const run = await sync(resumed(), [1], NONE);
            expect(run.steps.map(modeOf)).toEqual([{ restore: '1' }]);
        });

        it('restores the checkpoint where the volume is lost, else ends with a reason', async () => {
            const restored = await sync(resumed(), [], checkpoint());
            expect(restored.steps.map(modeOf).at(-1)).toEqual({ restore: '1' });
            const none = await sync(resumed(), [], NONE);
            expect(none.value).toMatchObject({ ok: false, kind: 'checkpoint_unrestorable' });
            expect(none.created).toEqual([]);
        });
    });

    it('a replay of a read-only run starts at its own commit', async () => {
        const run = await sync(job({ replayStartRevision: PIN, startRevision: 'b'.repeat(40) }), [], NONE);
        expect(run.steps.map(modeOf)).toEqual([{ pin: PIN, keep: '1' }]);
    });

    it('a writable claim is told what it was: a first one nothing, a follow-up to restore', async () => {
        const writable = (over: Partial<BoardJob>) => job({ access: 'write', startRevision: PIN, ...over });
        expect((await sync(writable({}), [], NONE)).steps.map(modeOf)).toEqual([{}]);
        const followUp = await sync(writable({ followUp: true }), [1], NONE);
        expect(followUp.steps.map(modeOf)).toEqual([{ restore: '1' }]);
        const lost = await sync(writable({ followUp: true }), [], NONE);
        expect(lost.value).toMatchObject({ ok: false, kind: 'checkpoint_unrestorable' });
    });
});

/**
 * Everything that may go wrong between a read-only claim and its agent's start, on both executors: the executor's real
 * `syncCheckout`, the real checkout script against a local origin and the real loop. A fault is handed back and the
 * next claim runs on the same commit once it clears, wherever the branch went; only a confirmed answer ends the task.
 */
const UNREACHABLE = 'file:///nonexistent/remote.git';
const result = (over: Partial<StepResult>): StepResult => ({
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    ...over,
});

describe.skipIf(!hasGit()).each(EXECUTORS)('a read-only run that has not started on %s', (_executor, syncOn) => {
    const fx = setupWorktreeFixture();
    const tip = () => git(fx.work(), 'rev-parse', 'HEAD');
    const head = () => git(fx.checkout(), 'rev-parse', 'HEAD');
    const marker = () => join(fx.checkout(), '.git', 'factory-start');
    const moveTip = () => fx.pushToOrigin(`N${Date.now()}.md`, 'x\n', 'main moves on');

    /** The commit the board holds for the thread, over every claim of a case. */
    const thread = () => ({ recorded: undefined as string | undefined });
    type Thread = ReturnType<typeof thread>;
    interface Fault {
        /** Laid over the env of the checkout script. */
        env?: Record<string, string>;
        /** The step's answer, in place of the script's. */
        step?: StepResult | string;
        /** The step has no answer: its supervisor is gone. */
        lost?: () => Error;
        confirmation?: StartConfirmation;
        over?: Partial<BoardJob>;
        exhausted?: boolean;
    }

    /** One claim of the thread, from the claim to its end, by the real loop. */
    async function claim(held: Thread, { env = {}, step, lost, confirmation, over = {}, exhausted }: Fault = {}) {
        const { board } = stubBoard([], {
            ...(exhausted ? { interruptVerdict: 'exhausted' as const } : {}),
            startConfirmation: () => {
                if (confirmation) return confirmation;
                held.recorded ??= head();
                return { state: 'stored', revision: held.recorded };
            },
        });
        const launched: string[] = [];
        const runner = stubRunner(async () => {
            launched.push(head());
            return ok();
        });
        const answer = (asked: StepRequest): StepResult | string => {
            if (lost !== undefined) throw lost();
            if (step !== undefined) return step;
            const local = { CHECKOUT: fx.checkout(), REMOTE: `file://${fx.bare()}` };
            return JSON.stringify(runScript({ ...asked.env, ...local, ...env }));
        };
        runner.syncCheckout = async (job) => {
            const run = await syncOn(job, { volumes: [1], answer });
            if (run.value) return run.value;
            throw run.error;
        };
        const job = readOnlyClaim({ ...(held.recorded ? { startRevision: held.recorded } : {}), ...over });
        // A short lease bounds the wait for the board's confirmation.
        await runJob(stubRuntime(board, runner, { config: { ...config(), leaseSeconds: 6 } }), job);
        return { launched, interrupted: board.interrupted, completed: board.completed };
    }

    /** A claim that met a fault: handed back inside the budget with `reason`, no verdict, nothing launched. */
    const expectHandedBack = (run: Awaited<ReturnType<typeof claim>>, reason: RegExp) => {
        expect([run.launched, run.completed]).toEqual([[], []]);
        expect(run.interrupted).toHaveLength(1);
        expect(run.interrupted[0]).toMatchObject({
            release: true,
            deferred: true,
            reason: expect.stringMatching(reason),
        });
        expect(run.interrupted[0]).not.toHaveProperty('blocked');
    };

    const TRANSPORT: [string, Fault, RegExp][] = [
        ['a remote nobody reaches', { env: { REMOTE: UNREACHABLE } }, /checkout.*nonexistent/s],
        ['a sync past its deadline', { step: result({ exitCode: null, timedOut: true }) }, /checkout.*deadline/s],
        ['a sync that answers nothing', { step: result({}) }, /checkout/],
        ['a sync that answers garbage', { step: '<html>502</html>' }, /checkout.*502/s],
        ['a sync that exits non-zero', { step: result({ exitCode: 137, stderr: 'killed' }) }, /checkout.*killed/s],
        ['a lost supervisor', { lost: () => new StepChannelClosed('its step was queued') }, /checkout.*its step/s],
        ['a step nobody answered', { lost: () => new StepTokenUnanswered() }, /checkout.*unanswered/s],
        ...[null, false, 'not_a_kind_yet', 'constructor'].map((kind): [string, Fault, RegExp] => [
            `a verdict of the unknown kind ${JSON.stringify(kind)}`,
            { step: JSON.stringify({ ok: false, reason: 'cut short', kind }) },
            /checkout.*cut short/s,
        ]),
    ];

    it.each(TRANSPORT)(
        'hands back %s, and the next claim checks out the recorded commit',
        async (_n, fault, reason) => {
            const held: Thread = { recorded: tip() };
            moveTip();
            expectHandedBack(await claim(held, fault), reason);
            moveTip();
            expect((await claim(held)).launched).toEqual([held.recorded]);
            expect(tip()).not.toBe(held.recorded);
        }
    );

    it.each(TRANSPORT)(
        'hands back %s before any commit is recorded, and records one after',
        async (_n, fault, reason) => {
            const held = thread();
            expectHandedBack(await claim(held, fault), reason);
            expect(held.recorded).toBeUndefined();
            const run = await claim(held);
            expect(run.launched).toEqual([held.recorded]);
        }
    );

    it.each<[string, () => () => void]>([
        [
            'is malformed',
            () => {
                const was = readFileSync(marker(), 'utf8');
                writeFileSync(marker(), 'main\n');
                return () => writeFileSync(marker(), was);
            },
        ],
        [
            'is empty',
            () => {
                const was = readFileSync(marker(), 'utf8');
                writeFileSync(marker(), '');
                return () => writeFileSync(marker(), was);
            },
        ],
        [
            'cannot be read',
            () => {
                const was = readFileSync(marker(), 'utf8');
                rmSync(marker());
                mkdirSync(marker());
                return () => {
                    rmSync(marker(), { recursive: true });
                    writeFileSync(marker(), was);
                };
            },
        ],
        [
            'belongs to a tree whose HEAD cannot be read',
            () => {
                const path = join(fx.checkout(), '.git', 'HEAD');
                const was = readFileSync(path, 'utf8');
                writeFileSync(path, `${'0'.repeat(40)}\n`);
                return () => writeFileSync(path, was);
            },
        ],
    ])('hands back a written-down commit that %s, and keeps the tree', async (_name, damage) => {
        const held = thread();
        const start = tip();
        // The tree is made, and the record is lost with the attempt.
        await claim(held, { confirmation: { state: 'unconfirmed', reason: 'the board is down' } });
        moveTip();
        const heal = damage();
        expectHandedBack(await claim(held), /checkout/);
        heal();
        const run = await claim(held);
        expect([run.launched, held.recorded]).toEqual([[start], start]);
    });

    it('hands back a clean sync that names no commit', async () => {
        const held = thread();
        expectHandedBack(await claim(held, { step: '{"ok":true,"reason":null}' }), /no start commit/);
        expect((await claim(held)).launched).toEqual([held.recorded]);
    });

    it('hands back a commit the board did not confirm, and starts on it once the board does', async () => {
        const held = thread();
        const start = tip();
        const run = await claim(held, { confirmation: { state: 'unconfirmed', reason: 'HTTP 503' } });
        expectHandedBack(run, /start commit.*HTTP 503/);
        moveTip();
        expect([(await claim(held)).launched, held.recorded]).toEqual([[start], start]);
    });

    it('ends the task on a commit the remote confirms it does not have, and hands nothing back', async () => {
        const absent = '0123456789'.repeat(4);
        const run = await claim({ recorded: absent });
        expect([run.launched, run.interrupted]).toEqual([[], []]);
        expect(run.completed).toHaveLength(1);
        expect(run.completed[0]).toMatchObject({ status: 'failed', failureKind: 'config' });
        expect(run.completed[0]?.output).toContain(absent);
    });

    it.each([...SYNC_FAILURE_KINDS, 'checkpoint_unrestorable', 'attachment_unavailable', 'skill_unavailable'])(
        'ends the task on the refusal %s, and hands nothing back',
        async (kind) => {
            const run = await claim(thread(), {
                step: JSON.stringify({ ok: false, reason: 'refused for good', kind }),
            });
            expect([run.launched, run.interrupted]).toEqual([[], []]);
            expect(run.completed).toMatchObject([
                { status: 'failed', output: expect.stringContaining('refused for good') },
            ]);
        }
    );

    it('leaves a writable task whose step was lost to its lease', async () => {
        const lost = () => new StepChannelClosed('its step was queued');
        const run = await claim(thread(), { lost, over: { access: 'write' } });
        expect([run.launched, run.interrupted, run.completed]).toEqual([[], [], []]);
    });

    it('names the checkout, not the agent, once the attempts run out', async () => {
        const held: Thread = { recorded: tip() };
        const spent = { exhausted: true, over: { lastAttempt: true, attempts: 3 } };
        const run = await claim(held, { env: { REMOTE: UNREACHABLE }, ...spent });
        expect(run.launched).toEqual([]);
        expect(run.completed).toHaveLength(1);
        expect(run.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
        expect(run.completed[0]?.output).toMatch(/checkout.*nonexistent.*attempt 3 of 3/s);
    });

    it('leaves a writable task as it was: the same fault is its verdict', async () => {
        const run = await claim(thread(), { env: { REMOTE: UNREACHABLE }, over: { access: 'write' } });
        expect(run.interrupted).toEqual([]);
        expect(run.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
    });
});
