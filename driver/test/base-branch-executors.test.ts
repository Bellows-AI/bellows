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
import type { StepSink } from '../src/step-control.js';
import { type StepRequest, SUPERVISOR_ENV } from '../src/supervisor-contract.js';
import { runnerJobSpec } from '../src/k8s/k8s-podspec.js';
import { REPO_ROOT, readRepoFile } from './fixtures/repo-files.js';
import { k8sSyncStep } from './k8s-sync-step.js';

/**
 * A claim that names its base branch (a batch task's target) on BOTH executors: the startup sync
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
const onSandbox: BoardJob = { ...base, baseBranch: 'batch-sandbox' };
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
        expect(await dockerSync(onSandbox)).toMatchObject({ BASE_BRANCH: 'batch-sandbox' });
    });

    it('on kubernetes: the same literal, in the sync step’s env', async () => {
        expect(await k8sSyncEnv(onSandbox)).toMatchObject({ BASE_BRANCH: 'batch-sandbox' });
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
        expect(dockerRun(onSandbox)).toContain('BELLOWS_BASE_BRANCH=batch-sandbox');
        expect(dockerRun(onSandbox).some((arg) => arg.startsWith('BASE_BRANCH='))).toBe(false);
        const env = k8sRunEnv(onSandbox);
        expect(env).toEqual(expect.arrayContaining([{ name: 'BELLOWS_BASE_BRANCH', value: 'batch-sandbox' }]));
        expect(env.map((entry) => entry.name)).not.toContain('BASE_BRANCH');
    });

    it('hands it to an opencode run too', () => {
        const opencode = { ...onSandbox, executorType: 'opencode' } as BoardJob;
        const argv = dockerArgs(loadDriverConfig({}), opencode, null, { envFile: '/tmp/env-file' });
        expect(argv).toContain('BELLOWS_BASE_BRANCH=batch-sandbox');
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
    RUNNER_ENV: CANARY_MODEL_NAMES.join(','),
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
    // The board hands an OpenCode claim its model names empty: a blank name is no exposure, so the fixture omits them.
    const claimed = canaryJob.env ?? {};
    const env =
        type === 'opencode'
            ? Object.fromEntries(Object.entries(claimed).filter(([name]) => !CANARY_MODEL_NAMES.includes(name)))
            : claimed;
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
    it('gives the claude agent its model credentials, and the reviewer, tools and gates none', () => {
        expect(canaryEnvLines('docker', 'claude-code')).toEqual(canaryListedEnv('claude'));
        expect(canaryEnvLines('docker', 'claude-code').filter((line) => line.endsWith('/reviewer'))).toEqual([]);
    });

    it('gives the opencode reviewer its model credentials, and the agent, tools and gates none', () => {
        const lines = canaryEnvLines('docker', 'opencode');
        expect(lines.filter((line) => !line.endsWith('/reviewer'))).toEqual([]);
        expect(lines).toEqual(canaryListedEnv('opencode'));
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
