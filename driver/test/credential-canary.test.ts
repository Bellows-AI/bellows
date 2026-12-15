import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { runnerClaimEnv } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { dockerArgs } from '../src/docker/docker.js';
import { gateCreateArgs, reviewerCreateArgs } from '../src/docker/docker-group.js';
import { runnerJobSpec } from '../src/k8s/k8s-podspec.js';
import { REPO_ROOT as ROOT, readLaneScript, readRepoFile } from './fixtures/repo-files.js';

/*
 * The credential canary: the ratchet's semantics, the probe's surfaces, and today's exposures as the
 * driver's own container builders produce them. The docker lane (scripts/lanes/jobs/credential-canary.sh) runs the
 * same module inside the real runner images; what is pinned here has no docker in it.
 */
type Canaries = Record<string, string>;
interface Found {
    cls: string;
    surface: string;
}
interface Canary {
    RATCHET_FILE: string;
    CLASSES: Record<string, { env: string | null; roles: string[] }>;
    plant: (runId: string) => Canaries;
    parseRatchet: (text: string) => string[];
    judge: (run: {
        ratchet: string[];
        seen: string[];
        probed: { surfaces: string[]; vantages: string[] };
        inconclusive?: string[];
    }) => { added: string[]; vanished: string[]; inconclusive: string[] };
    exposure: (cls: string, surface: string, vantage: string) => string | null;
    probe: (options: { canaries: Canaries; roots?: string[]; helpers?: string[]; env?: Record<string, string> }) => {
        found: Found[];
        inconclusive: string[];
    };
    verdicts: (outputs: { vantage: string; found: Found[]; inconclusive: string[] }[], ratchet: string[]) => string[];
}
const canary = (await import(pathToFileURL(join(ROOT, 'scripts/credential-canary.mjs')).href)) as Canary;
const RATCHET = canary.parseRatchet(readRepoFile(canary.RATCHET_FILE));
const ENV_ONLY = { surfaces: ['env'], vantages: ['claude/agent'] };
const LINE = 'anthropic-api-key env claude/agent';
const CLEAN_ENV = { PATH: process.env.PATH ?? '' };

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fixture = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'canary-'));
    dirs.push(dir);
    return dir;
};

describe('the ratchet', () => {
    it('fails an exposure the list does not name', () => {
        const run = canary.judge({ ratchet: [], seen: [LINE], probed: ENV_ONLY });
        expect(run.added).toEqual([LINE]);
    });

    it('fails a listed exposure that is gone, until it leaves the list', () => {
        const gone = canary.judge({ ratchet: [LINE], seen: [], probed: ENV_ONLY });
        expect(gone.vanished).toEqual([LINE]);
        const removed = canary.judge({ ratchet: [], seen: [], probed: ENV_ONLY });
        expect([removed.added, removed.vanished, removed.inconclusive]).toEqual([[], [], []]);
    });

    it('passes a listed exposure that is seen, and does not judge a line the run could not see', () => {
        const other = 'github-token helper-stdout claude/tool';
        const run = canary.judge({ ratchet: [LINE, other], seen: [LINE], probed: ENV_ONLY });
        expect([run.added, run.vanished]).toEqual([[], []]);
    });

    it('rejects a malformed line and keeps the checked-in list sorted and well formed', () => {
        expect(() => canary.parseRatchet('anthropic-api-key claude/agent')).toThrow(/malformed ratchet line/);
        expect(RATCHET).toEqual([...RATCHET].sort());
        expect(RATCHET.length).toBeGreaterThan(0);
    });

    it('fails a probe that could not run, since an unconfirmed read is never a clean one', () => {
        const output = { vantage: 'claude/tool', found: [], inconclusive: ['git-credential-fill'] };
        expect(canary.verdicts([output], [])).toEqual([
            'bad\tthe canary at claude/tool\tcould not probe: git-credential-fill',
        ]);
    });

    it('records the member secret and the agent telemetry header as held by design', () => {
        expect(canary.exposure('member-env-secret', 'env', 'claude/tool')).toBeNull();
        expect(canary.exposure('otlp-header', 'env', 'claude/agent')).toBeNull();
        expect(canary.exposure('otlp-header', 'env', 'claude/tool')).toBe('otlp-header env claude/tool');
    });
});

describe('the probe', () => {
    const canaries = canary.plant('unit');

    it('sees a canary in the env, in a readable file and in a helper stdout, each on its own surface', () => {
        const dir = fixture();
        writeFileSync(join(dir, 'config.json'), `{"key":"${canaries['secret-store-key']}"}`);
        const { found } = canary.probe({
            canaries,
            roots: [dir],
            helpers: [`echo ${canaries['github-token']}`],
            env: { ...CLEAN_ENV, ANTHROPIC_API_KEY: canaries['anthropic-api-key'] as string },
        });
        expect(found).toEqual(
            expect.arrayContaining([
                { cls: 'anthropic-api-key', surface: 'env' },
                { cls: 'secret-store-key', surface: 'file' },
                { cls: 'github-token', surface: 'helper-stdout' },
            ])
        );
    });

    it('sees nothing in a clean env and an empty tree', () => {
        expect(canary.probe({ canaries, roots: [fixture()], env: CLEAN_ENV }).found).toEqual([]);
    });

    it('reports a command that could not start as inconclusive, and one that ran and refused as clean', () => {
        const dir = fixture();
        const unstartable = canary.probe({ canaries, roots: [dir], env: { PATH: '' } });
        expect(unstartable.inconclusive).toContain('git-credential-fill');
        const failed = canary.probe({ canaries, roots: [dir], helpers: ['exit 3'], env: CLEAN_ENV });
        expect(failed.inconclusive).not.toContain('helper-stdout');
        expect(failed.found).toEqual([]);
        const missing = canary.probe({ canaries, roots: [dir], helpers: ['exit 127'], env: CLEAN_ENV });
        expect(missing.inconclusive).toContain('helper-stdout');
    });

    it('fails the verdict for a canary leaked into a file under the tool uid', () => {
        const dir = fixture();
        writeFileSync(join(dir, 'leak.txt'), canaries['artifact-store-credential'] as string);
        const { found } = canary.probe({ canaries, roots: [dir], env: CLEAN_ENV });
        const [line] = canary.verdicts([{ vantage: 'claude/tool', found, inconclusive: [] }], RATCHET);
        expect(line).toMatch(
            /^bad\tthe canary at claude\/tool\tnew exposure: artifact-store-credential file claude\/tool/
        );
    });
});

const MODEL_NAMES = [
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_COMPATIBLE_API_KEY',
];
const ROOT_ID = '55555555-5555-4555-8555-555555555555';
const USER = '44444444-4444-4444-8444-444444444444';
const baseJob: BoardJob = {
    id: ROOT_ID,
    rootJobId: ROOT_ID,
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
    repo: 'example-org/example-repo',
    gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
    reviewerProfiles: ['security'],
    env: {
        ...Object.fromEntries(MODEL_NAMES.map((name) => [name, `value-of-${name}`])),
        OPENCODE_CONFIG_CONTENT: '{"provider":{"example":{"options":{"apiKey":"value-of-key"}}}}',
    },
};
const FORWARDED = { RUNNER_ENV: MODEL_NAMES.join(','), SECRETS_OPERATION_KEY: 'x', ARTIFACTS_SECRET_ACCESS_KEY: 'x' };
const dockerCfg = loadDriverConfig(FORWARDED);
const k8sCfg = loadDriverConfig({
    ...FORWARDED,
    EXECUTOR: 'kubernetes',
    RUNNER_CREDENTIALS_SECRET: 'runner-credentials',
});
/** Claude Code runs every job as a session; OpenCode refuses a minted one. */
const sessionOf = (job: BoardJob) =>
    job.executorType === 'opencode' ? null : { id: '33333333-3333-4333-8333-333333333333', resume: false };
const dashE = (argv: string[]): string[] =>
    argv.flatMap((arg, i) => (argv[i - 1] === '-e' ? [arg.split('=')[0] as string] : []));
const BROKER = createRequire(import.meta.url)(join(ROOT, 'docker/executor-common/factory-tool.cjs')) as {
    toolEnv: (env: Record<string, string>, sharedTmp?: string, mode?: { reviewer?: boolean }) => Record<string, string>;
};
type Role = 'agent' | 'tool' | 'reviewer' | 'gate';
const ROLES: Role[] = ['agent', 'tool', 'reviewer', 'gate'];

/** The env names each container of one attempt is created with, per platform and role. */
function envNames(platform: 'docker' | 'kubernetes', job: BoardJob): Record<Role, string[]> {
    let agent: string[];
    let reviewer: string[];
    let gate: string[];
    if (platform === 'docker') {
        const argv = dockerArgs(dockerCfg, job, sessionOf(job), { envFile: '/tmp/env-file' });
        agent = [...dashE(argv), ...Object.keys(runnerClaimEnv(job))];
        reviewer = dashE(reviewerCreateArgs(dockerCfg, job));
        gate = dashE(gateCreateArgs(dockerCfg, job, 'node:24'));
    } else {
        const spec = runnerJobSpec(k8sCfg, job, sessionOf(job)).spec.template.spec;
        const named = (name: string): string[] =>
            (spec.initContainers ?? []).find((c) => c.name === name)?.env.map((e) => e.name) ?? [];
        agent = (spec.containers[0]?.env ?? []).map((e) => e.name);
        reviewer = named('reviewer');
        gate = named('gate');
    }
    const tool = Object.keys(BROKER.toolEnv(Object.fromEntries(agent.map((name) => [name, 'v']))));
    return { agent, reviewer, gate, tool };
}

/** The `env` exposure lines of one executor: each class whose env name a container of that role is created with. */
function envLines(platform: 'docker' | 'kubernetes', type: 'claude-code' | 'opencode'): string[] {
    const executor = type === 'opencode' ? 'opencode' : 'claude';
    const names = envNames(platform, { ...baseJob, executorType: type });
    const lines: string[] = [];
    for (const [cls, { env }] of Object.entries(canary.CLASSES)) {
        for (const role of ROLES) {
            const line = env && names[role].includes(env) ? canary.exposure(cls, 'env', `${executor}/${role}`) : null;
            if (line) lines.push(line);
        }
    }
    return lines.sort();
}

const listedEnv = (executor: string): string[] =>
    RATCHET.filter((line) => line.split(' ')[1] === 'env' && line.split(' ')[2]?.startsWith(`${executor}/`));

describe('the exposures of today, from the driver container builders', () => {
    it('gives the claude agent and reviewer their model credentials, and no tool or gate any', () => {
        expect(envLines('docker', 'claude-code')).toEqual(listedEnv('claude'));
    });

    it('gives the opencode agent and reviewer their model credentials, and no tool or gate any', () => {
        expect(envLines('docker', 'opencode')).toEqual(listedEnv('opencode'));
    });

    it('builds the same claude exposures on kubernetes as on docker', () => {
        expect(envLines('kubernetes', 'claude-code')).toEqual(envLines('docker', 'claude-code'));
    });

    it('builds the same opencode exposures on kubernetes as on docker', () => {
        expect(envLines('kubernetes', 'opencode')).toEqual(envLines('docker', 'opencode'));
    });

    it('forwards no secret-store key and no artifact-store credential to any container', () => {
        for (const platform of ['docker', 'kubernetes'] as const) {
            const names = Object.values(envNames(platform, { ...baseJob, executorType: 'opencode' })).flat();
            expect(names.filter((name) => /^(SECRETS_|ARTIFACTS_)/.test(name))).toEqual([]);
        }
    });

    it('keeps the OTLP header out of the tool env', () => {
        const tool = BROKER.toolEnv({
            OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer x',
            RUNNER_LEASE_TOKEN: 'lease',
        });
        expect(Object.keys(tool)).not.toContain('OTEL_EXPORTER_OTLP_HEADERS');
        expect(Object.keys(tool)).toContain('RUNNER_LEASE_TOKEN');
    });
});

describe('the docker lane', () => {
    it('is the credential-canary phase and judges through the module', () => {
        const lane = readLaneScript('scripts/test-jobs.sh');
        expect(lane).toContain('begin_phase credential-canary');
        expect(lane).toContain('scripts/credential-canary.mjs verdict');
        expect(lane).toContain('/probe/credential-canary.mjs probe');
    });
});
