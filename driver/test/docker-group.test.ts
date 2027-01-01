import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { claimEnv, RESERVED_ENV_NAMES, REVIEWER_HOME, REVIEWER_TREE_DIR } from '../src/claim.js';
import { executorImage, loadDriverConfig } from '../src/config.js';
import { dockerArgs } from '../src/docker/docker.js';
import {
    awaitSupervisor,
    createGroup,
    rebindGroup,
    ctlVolumeArgs,
    exporterCreateArgs,
    exporterName,
    gateCreateArgs,
    gateName,
    removeGroup,
    reviewerCreateArgs,
    reviewerName,
    startGroup,
    supervisorCreateArgs,
    supervisorLossOf,
} from '../src/docker/docker-group.js';
import { bindingVolumeName, ctlVolumeName, supervisorName } from '../src/docker/docker-mailbox.js';
import { recordDockerKill } from '../src/docker/docker-teardown.js';
import { serviceRunArgs } from '../src/services/services.js';
import { type RunnerFiles, startupRefusalOf } from '../src/docker/docker-runner-support.js';
import { StartupRefused } from '../src/startup-cause.js';
import { telemetryConfig, telemetryConfigTar } from '../src/telemetry-config.js';
import { TASK_MOUNT, TASK_ROOT_LABEL, boardIdentity, taskRootOf, taskVolumeName } from '../src/task-volume.js';
import {
    ARG_SAFE_BYTES,
    bindingWriteArgv,
    gateLoopArgv,
    nodeEvalArgv,
    reviewLoopArgv,
    supervisorScript,
} from '../src/container-scripts.js';
import {
    EXPORT_RELAY_SOCKET,
    MAILBOXES,
    SUPERVISOR_BINDING,
    SUPERVISOR_BINDING_PATH,
    SUPERVISOR_CREDENTIAL_NAMES,
    SUPERVISOR_EXIT,
} from '../src/supervisor-contract.js';
import {
    bindingBody,
    finishRelayBoundMs,
    heartbeatPeriodMs,
    orphanBoundMs,
    takeoverBoundMs,
} from '../src/supervisor/supervisor-plan.js';
import { ownGroup, REBIND_DEADLINE_MS } from '../src/runner.js';
import { oneClass } from './fixtures/runner-classes.js';

/*
 * The docker twin of the runner pod: the supervisor, the agent and the exporter as one container
 * group, the four mailboxes as named volumes. What is pinned is the shape the acceptance names —
 * the group holds all three, and the agent container reaches neither the supervisor's control nor
 * its credential. The pod's half is `k8s/`; the supervisor's own behavior is `supervisor.test.ts`.
 */
const USER = '44444444-4444-4444-8444-444444444444';
const SESSION = { id: '33333333-3333-4333-8333-333333333333', resume: false };
const config = loadDriverConfig({});
const job: BoardJob = {
    id: '11111111-1111-4111-8111-111111111111',
    command: 'fix the failing build',
    rootCommand: 'fix the failing build',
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
    masterPrompt:
        'Factory execution contract (factory-master-prompt/v1)\n\nFactory execution context\n- Mode: standalone',
    resumeSessionId: null,
    followUp: false,
    ownSession: false,
    continuesInterrupted: false,
    userId: USER,
    workspacePath: `bellows/${USER}`,
    gateEnv: { OTHER: 'x' },
    supervisorEnv: {
        SUPERVISOR_CONTROL_URL: 'http://driver:7000',
        SUPERVISOR_CONTROL_TOKEN: 'tok-supervisor',
        SUPERVISOR_AGENT_TOKEN: 'tok-agent',
        SUPERVISOR_EXPORT_TOKEN: 'tok-export',
    },
};

const mounts = (argv: string[]): string[] => argv.filter((_arg, i) => argv[i - 1] === '--mount');
/** The same attempt, whose checkout declares a gate: its group holds a gate container. */
const gated: BoardJob = {
    ...job,
    repo: 'Bellows-AI/bellows',
    gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
};
/** The same attempt, whose claim lists a reviewer profile: its group holds a reviewer container. */
const reviewing: BoardJob = { ...job, reviewerProfiles: ['security'] };
const volumeOf = (box: keyof typeof MAILBOXES): string => `src=${ctlVolumeName(job, MAILBOXES[box])},`;

describe('the supervisor container', () => {
    const argv = supervisorCreateArgs(config, job, { exporting: true, agentless: false }, '/tmp/supervisor.env');

    // The supervisor runs the attempt's steps (sync, probe, publish, helpers, reclaim) as children
    // of its own container, so it mounts the member's workspace — only the member's own subtree.
    it('mounts every mailbox and the thread’s own task volume, nothing broader', () => {
        const mounted = mounts(argv);
        expect(mounted).toHaveLength(7);
        for (const box of ['in', 'out', 'export', 'supervisor', 'gate'] as const) {
            expect(mounted.some((mount) => mount.includes(volumeOf(box)))).toBe(true);
        }
        // The review mailbox is the reviewer container's and the supervisor's alone.
        expect(mounted.some((mount) => mount.includes(volumeOf('review')))).toBe(false);
        const task = mounted.filter((mount) => mount.includes(taskVolumeName(reviewing)));
        expect(task).toEqual([`type=volume,src=${taskVolumeName(reviewing)},volume-nocopy,target=${TASK_MOUNT}`]);
    });

    it('runs the supervisor script split across argv, no element near the kernel’s per-string cap', () => {
        const [image, ...command] = argv.slice(argv.indexOf('--entrypoint') + 2);
        expect(argv[argv.indexOf('--entrypoint') + 1]).toBe('node');
        expect(image).toBe(executorImage(config, job.executorType));
        expect(command).toEqual(nodeEvalArgv(supervisorScript).slice(1));
        expect(argv.filter((arg) => Buffer.byteLength(arg) >= ARG_SAFE_BYTES)).toEqual([]);
    });

    it('mounts the review mailbox too, and is told of the reviewer, when the claim lists reviewer profiles', () => {
        const withReviewer = supervisorCreateArgs(
            config,
            reviewing,
            { exporting: true, agentless: false, reviewing: true },
            '/tmp/supervisor.env'
        );
        expect(mounts(withReviewer)).toHaveLength(8);
        expect(mounts(withReviewer).some((mount) => mount.includes(volumeOf('review')))).toBe(true);
        expect(withReviewer).toContain('SUPERVISOR_REVIEWER=1');
        expect(argv).not.toContain('SUPERVISOR_REVIEWER=1');
    });

    it('is told the orphan bound the lease allows, and the exporter waits out a takeover before giving up', () => {
        expect(argv).toContain(`SUPERVISOR_ORPHAN_MS=${orphanBoundMs(config)}`);
        const exporter = exporterCreateArgs(config, job);
        const bound = takeoverBoundMs(config);
        expect(exporter).toContain(`EXPORT_DRAIN_GIVEUP_MS=${bound}`);
        expect(exporter).toContain(`EXPORT_GIVEUP_MS=${Math.max(600_000, bound)}`);
        expect(exporter).toContain(`EXPORT_CONTROL_SOCKET=${EXPORT_RELAY_SOCKET}`);
    });

    it('is told its claim and where a newer holder names itself, which the control pair is not', () => {
        expect(argv).toContain(`SUPERVISOR_CLAIM_SEQ=${job.claimSeq}`);
        expect(argv).toContain(`SUPERVISOR_BINDING_FILE=${SUPERVISOR_BINDING_PATH}`);
        expect(argv).toContain(`SUPERVISOR_TAKEOVER_MS=${takeoverBoundMs(config)}`);
    });

    // The finish pass is held on the relay while the declared gates run.
    it('is told the finish relay bound of a gated group, and none without a gate', () => {
        const withGate = supervisorCreateArgs(
            config,
            gated,
            { exporting: true, agentless: false, gated: true },
            '/tmp/supervisor.env'
        );
        expect(withGate).toContain(`SUPERVISOR_FINISH_RELAY_TIMEOUT_MS=${finishRelayBoundMs(config, gated)}`);
        expect(argv.filter((arg) => arg.startsWith('SUPERVISOR_FINISH_RELAY_TIMEOUT_MS='))).toEqual([]);
    });

    it('takes its control pair by env file, never by argv', () => {
        expect(argv).toContain('--env-file');
        expect(argv.join(' ')).not.toMatch(/tok-supervisor|tok-agent/);
    });

    it('is hardened and labelled for the fence like every container of the run', () => {
        expect(argv).toEqual(expect.arrayContaining(['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']));
        expect(argv).toEqual(expect.arrayContaining(['--name', supervisorName(job)]));
        expect(argv).toEqual(expect.arrayContaining(['--label', `factory.lease=${job.leaseToken}`]));
    });

    // Issue #773: the supervisor holds the group's network namespace — on RUNNER_NETWORK, the
    // driver's name mapped — and its hosts file names every declared service on loopback, which
    // every container of the group shares (docker refuses --add-host on a container-mode network).
    it('holds the group’s network: RUNNER_NETWORK, the driver’s name, and each declared service on loopback', () => {
        const services = [
            { name: 'db', image: 'postgres:17', environment: [] },
            { name: 'cache', image: 'redis', environment: [] },
        ];
        const networked = loadDriverConfig({ RUNNER_NETWORK: 'factory-ai_default' });
        const line = supervisorCreateArgs(
            networked,
            { ...job, services },
            { exporting: false, agentless: false },
            null
        );
        const hosts = line.filter((_arg, i) => line[i - 1] === '--add-host');
        expect(hosts).toEqual(['host.docker.internal:host-gateway', 'db:127.0.0.1', 'cache:127.0.0.1']);
        expect(line).toEqual(expect.arrayContaining(['--network', 'factory-ai_default']));
        // Services off, or none declared: the driver's name alone.
        const off = loadDriverConfig({ RUNNER_SERVICES: '0' });
        for (const [cfg, of] of [
            [off, { ...job, services }],
            [config, job],
        ] as const) {
            const plain = supervisorCreateArgs(cfg, of, { exporting: false, agentless: false }, null);
            expect(plain.filter((_arg, i) => plain[i - 1] === '--add-host')).toEqual([
                'host.docker.internal:host-gateway',
            ]);
        }
    });
});

// Issue #774: the reviewer container is the pod's reviewer sidecar's twin — the executor image
// running the review loop over the review mailbox, in the supervisor's network namespace, as its own
// uid, with the member tree read-only but for its home, and the model credentials and nothing else.
describe('the reviewer container', () => {
    const argv = reviewerCreateArgs(config, reviewing);
    const pairs = (flag: string): string[] => argv.filter((_arg, i) => argv[i - 1] === flag);

    // Root with the launch pair, as the agent starts: factory-launch --reviewer starts the tool broker
    // and drops to REVIEWER_UID (executor-images.test.ts), so the review's tools run as the tool uid.
    it('starts as the agent does, in its supervisor’s network namespace', () => {
        expect(pairs('--user')).toEqual(['0:0']);
        expect(pairs('--cap-add')).toEqual(['SETUID', 'SETGID']);
        expect(pairs('--network')).toEqual([`container:${supervisorName(reviewing)}`]);
        expect(pairs('--name')).toEqual([reviewerName(reviewing)]);
        expect(reviewerName(reviewing)).toBe(`factory-reviewer-${reviewing.id}-${reviewing.leaseToken}`);
        expect(argv).toEqual(expect.arrayContaining(['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']));
        expect(argv).toEqual(expect.arrayContaining(['--label', 'factory.role=reviewer']));
        expect(argv).toEqual(expect.arrayContaining(['--label', `factory.lease=${reviewing.leaseToken}`]));
    });

    it('runs the review loop in the executor image, through factory-launch --reviewer', () => {
        const [image, ...command] = argv.slice(argv.indexOf('--entrypoint') + 2);
        expect(argv[argv.indexOf('--entrypoint') + 1]).toBe('/usr/local/bin/factory-launch');
        expect(image).toBe(executorImage(config, reviewing.executorType));
        expect(command).toEqual(['--reviewer', ...reviewLoopArgv()]);
    });

    it('mounts the member tree read-only, its home read-write and the review mailbox, no other mailbox', () => {
        const mounted = mounts(argv);
        expect(mounted).toHaveLength(3);
        const tree = mounted.find((mount) => mount.includes(`target=${TASK_MOUNT},`));
        expect(tree).toContain(`src=${taskVolumeName(reviewing)},`);
        expect(tree).toMatch(/,readonly$/);
        const home = mounted.find((mount) => mount.endsWith(`target=${REVIEWER_HOME}`));
        expect(home).toContain(`volume-subpath=${REVIEWER_TREE_DIR},`);
        expect(home).not.toMatch(/readonly/);
        const review = mounted.find((mount) => mount.includes(volumeOf('review')));
        expect(review).toBeDefined();
        expect(review).not.toMatch(/readonly/);
        for (const box of ['in', 'out', 'export', 'supervisor', 'gate'] as const) {
            expect(mounted.some((mount) => mount.includes(volumeOf(box)))).toBe(false);
        }
    });

    // The driver's own model names are the gateway's: the reviewer receives only its home.
    it('carries its home and no model credential name, never a value, a token or an env file', () => {
        expect(pairs('-e')).toEqual([`HOME=${REVIEWER_HOME}`]);
        expect(argv).not.toContain('--env-file');
        expect(argv.join(' ')).not.toMatch(/tok-|CRED_HELPER|BELLOWS_CONTROL|SUPERVISOR_|GITHUB_TOKEN/);
    });
});

describe('the agent container', () => {
    const argv = dockerArgs(config, job, SESSION, { envFile: '/tmp/env-file' });

    it('mounts `in` read-only and `out`, and nothing of the supervisor’s own or the exporter’s', () => {
        const mounted = mounts(argv);
        expect(mounted.find((mount) => mount.includes(volumeOf('in')))).toMatch(/,readonly$/);
        const out = mounted.find((mount) => mount.includes(volumeOf('out')));
        expect(out).toBeDefined();
        expect(out).not.toMatch(/readonly/);
        expect(mounted.some((mount) => mount.includes(volumeOf('export')))).toBe(false);
        expect(mounted.some((mount) => mount.includes(volumeOf('supervisor')))).toBe(false);
    });

    // A subtask's source is the agent's and the supervisor's (which scans it): the exporter, gate and reviewer never mount it.
    it('mounts a subtask’s source read-only at /source, in the agent and the supervisor and no other', () => {
        const SOURCE = 'factory-task-99999999-9999-4999-8999-999999999999-1';
        const subtask: BoardJob = {
            ...gated,
            reviewerProfiles: ['reviewer'],
            sourceVolume: { rootJobId: '99999999-9999-4999-8999-999999999999', repo: null, volume: SOURCE },
        };
        const withSource = (argv: string[]) => mounts(argv).filter((mount) => mount.includes(SOURCE));
        expect(withSource(dockerArgs(config, subtask, SESSION, { envFile: '/tmp/e' }))).toEqual([
            `type=volume,src=${SOURCE},volume-nocopy,target=/source,readonly`,
        ]);
        expect(withSource(dockerArgs(config, gated, SESSION, { envFile: '/tmp/e' }))).toEqual([]);
        const supervisor = supervisorCreateArgs(
            config,
            subtask,
            { exporting: true, agentless: false, gated: true, reviewing: true },
            null
        );
        expect(withSource(supervisor)).toEqual([`type=volume,src=${SOURCE},volume-nocopy,target=/source,readonly`]);
        const agentless = supervisorCreateArgs(
            config,
            subtask,
            { exporting: false, agentless: true, gated: true, reviewing: false },
            null
        );
        expect(withSource(agentless)).toEqual([]);
        const others = [
            exporterCreateArgs(config, subtask),
            gateCreateArgs(config, subtask, 'node:24'),
            reviewerCreateArgs(config, subtask),
        ];
        for (const argv of others) expect(withSource(argv)).toEqual([]);
    });

    // A coordinator's subtask that names a repository: its checkout is a volume of its own (`hasProtectedCheckout`).
    describe('a protected checkout', () => {
        const SOURCE_ROOT = '99999999-9999-4999-8999-999999999999';
        const protectedJob: BoardJob = {
            ...gated,
            reviewerProfiles: ['reviewer'],
            sourceVolume: { rootJobId: SOURCE_ROOT, repo: null, volume: `factory-task-${SOURCE_ROOT}-1` },
        };
        const checkoutOf = (j: BoardJob) => `src=${ctlVolumeName(j, MAILBOXES.checkout)},target=/factory/checkout`;
        const holding = (argv: string[]) => mounts(argv).filter((m) => m.includes(checkoutOf(protectedJob)));
        const supervisorArgs = (j: BoardJob) =>
            supervisorCreateArgs(config, j, { exporting: true, agentless: false, gated: true, reviewing: true }, null);

        it('is mounted read-only by the agent and writable by the supervisor', () => {
            expect(holding(dockerArgs(config, protectedJob, SESSION, { envFile: '/tmp/e' }))).toEqual([
                `type=volume,${checkoutOf(protectedJob)},readonly`,
            ]);
            expect(holding(supervisorArgs(protectedJob))).toEqual([`type=volume,${checkoutOf(protectedJob)}`]);
        });

        it('is mounted by no other container', () => {
            const others = [
                exporterCreateArgs(config, protectedJob),
                gateCreateArgs(config, protectedJob, 'node:24'),
                reviewerCreateArgs(config, protectedJob),
            ];
            for (const argv of others) expect(holding(argv)).toEqual([]);
        });

        it('is made with the group’s other volumes, labelled for its teardown and its reaper', () => {
            const created = ctlVolumeArgs(config, protectedJob).map((argv) => argv.at(-1));
            expect(created).toContain(ctlVolumeName(protectedJob, MAILBOXES.checkout));
            const labelled = ctlVolumeArgs(config, protectedJob).find(
                (argv) => argv.at(-1) === ctlVolumeName(protectedJob, MAILBOXES.checkout)
            )!;
            const plain = ctlVolumeArgs(config, protectedJob).find(
                (argv) => argv.at(-1) === ctlVolumeName(protectedJob, MAILBOXES.in)
            )!;
            expect(labelled.slice(0, -1)).toEqual(plain.slice(0, -1));
        });

        it('is removed with the group', async () => {
            const calls: string[][] = [];
            await removeGroup(async (argv: string[]) => {
                calls.push(argv);
                return { stdout: '' };
            }, protectedJob);
            expect(calls).toContainEqual(['volume', 'rm', '-f', ctlVolumeName(protectedJob, MAILBOXES.checkout)]);
        });

        it('a subtask of a repository task keeps its clone in scratch: no such volume, and a plain run has none either', () => {
            const clone: BoardJob = {
                ...protectedJob,
                sourceVolume: { ...protectedJob.sourceVolume!, repo: 'Bellows-AI/bellows' },
            };
            for (const j of [clone, gated]) {
                expect(holding(dockerArgs(config, j, SESSION, { envFile: '/tmp/e' }))).toEqual([]);
                expect(supervisorArgs(j).join(' ')).not.toContain('/factory/checkout');
                expect(ctlVolumeArgs(config, j).map((argv) => argv.at(-1))).not.toContain(
                    ctlVolumeName(j, MAILBOXES.checkout)
                );
            }
        });
    });

    // Issue #814: the agent's own owner-only directories inside the two mailboxes it mounts.
    it('is told two mailbox paths and no control credential', () => {
        expect(argv).toEqual(
            expect.arrayContaining(['FACTORY_CTL_IN=/factory/in/agent', 'FACTORY_CTL_OUT=/factory/out/agent'])
        );
        expect(argv).toContain('FACTORY_CTL_GO=/factory/in/agent/go');
        for (const name of SUPERVISOR_CREDENTIAL_NAMES) expect(argv.join(' ')).not.toContain(name);
        expect(argv.join(' ')).not.toContain('tok-supervisor');
    });

    // The finish helper re-asks across a takeover for this long.
    it('is told the finish helper’s re-ask window', () => {
        expect(argv).toContain(`BELLOWS_FINISH_RETRY_MS=${takeoverBoundMs(config) + heartbeatPeriodMs(config)}`);
    });
});

// The kubernetes pod keeps the supervisor's pair in the attempt Secret beside the claim env: a
// member variable under the same name would reach the agent through the same Secret key.
describe('the claim env and the supervisor’s credential names', () => {
    it('drops a member variable named like the supervisor’s control pair', () => {
        const env = claimEnv({
            ...job,
            env: { SUPERVISOR_CONTROL_TOKEN: 'evil', SUPERVISOR_CONTROL_URL: 'x', KEEP: '1' },
        });
        expect({ ...env }).toEqual({ KEEP: '1' });
        for (const name of SUPERVISOR_CREDENTIAL_NAMES) expect(RESERVED_ENV_NAMES).toContain(name);
    });
});

describe('the exporter container', () => {
    it('mounts the thread’s task volume and only the mailbox it shares with the supervisor', () => {
        const mounted = mounts(exporterCreateArgs(config, job));
        expect(mounted).toHaveLength(2);
        expect(
            mounted.some((mount) => mount.includes(`src=${taskVolumeName(job)},volume-nocopy,target=${TASK_MOUNT}`))
        ).toBe(true);
        expect(mounted.some((mount) => mount.includes(volumeOf('export')))).toBe(true);
    });
});

describe('creating and starting the group', () => {
    /** `volumeGone`: the daemon has no task volume (the reaper took it); otherwise it answers one carrying the root label. */
    const recorder = (refuse: (argv: string[]) => boolean = () => false, volumeGone = false) => {
        const calls: string[][] = [];
        const written: { file: string; body: string; mode: number }[] = [];
        const removed: string[] = [];
        const files: RunnerFiles = {
            writeFile: (async (file: string, body: string, options: { mode: number }) => {
                written.push({ file, body, mode: options.mode });
            }) as never,
            rm: (async (file: string) => {
                removed.push(file);
            }) as never,
        };
        const execDocker = async (argv: string[]) => {
            // The guard's inspect is not a mutation: the calls list is what the group created.
            if (argv[0] === 'volume' && argv[1] === 'inspect' && argv[2] === '--format') {
                if (volumeGone)
                    throw Object.assign(new Error('inspect failed'), { stderr: 'Error: No such volume: x' });
                return { stdout: JSON.stringify({ [TASK_ROOT_LABEL]: taskRootOf(job) }) };
            }
            calls.push(argv);
            if (refuse(argv)) throw new Error('daemon said no');
            return { stdout: '' };
        };
        return { calls, written, removed, deps: { config, execDocker, files } };
    };

    it('creates the labelled mailbox volumes, then the supervisor, then the exporter', async () => {
        const { calls, deps } = recorder();
        await createGroup(deps, job, SESSION);
        // Without a reviewer the review mailbox has no volume, nor has the checkout without a protected one; the binding has.
        expect(ctlVolumeArgs(config, job)).toHaveLength(Object.keys(MAILBOXES).length - 1);
        expect(calls.slice(0, ctlVolumeArgs(config, job).length)).toEqual(ctlVolumeArgs(config, job));
        expect(calls.some((argv) => argv.includes(ctlVolumeName(job, MAILBOXES.review)))).toBe(false);
        const created = calls.filter((argv) => argv[0] === 'create').map((argv) => argv[argv.indexOf('--name') + 1]);
        expect(created).toEqual([supervisorName(job), exporterName(job)]);
    });

    it('creates nothing for a group whose runner class is no longer declared: a transient refusal naming it', async () => {
        const { calls, deps } = recorder();
        const refused = await createGroup(deps, { ...gated, runnerClass: 'retired' }, SESSION).catch((e: unknown) => e);
        expect(refused).toBeInstanceOf(StartupRefused);
        expect(refused).toMatchObject({
            startupCause: 'transient',
            message: 'the runner class "retired" is not declared on this driver',
        });
        expect(calls).toEqual([]);
    });

    it('creates no container when the task volume is gone: a transient refusal, never an empty volume made by a mount', async () => {
        const { calls, deps } = recorder(() => false, true);
        const refused = await createGroup(deps, job, SESSION).catch((e: unknown) => e);
        expect(refused).toBeInstanceOf(StartupRefused);
        expect((refused as StartupRefused).startupCause).toBe('transient');
        expect(calls.some((argv) => argv[0] === 'create')).toBe(false);
        expect(calls.some((argv) => argv.some((arg) => arg.includes('type=volume,src=' + taskVolumeName(job))))).toBe(
            false
        );
    });

    it('writes the supervisor the control pair and the two tokens it relays under to a 0600 env file removed after, the exporter no credential at all', async () => {
        const { calls, written, removed, deps } = recorder();
        await createGroup(deps, job, SESSION);
        expect(written.map((w) => w.body)).toEqual([
            'SUPERVISOR_CONTROL_URL=http://driver:7000\nSUPERVISOR_CONTROL_TOKEN=tok-supervisor\nSUPERVISOR_AGENT_TOKEN=tok-agent\nSUPERVISOR_EXPORT_TOKEN=tok-export\n',
        ]);
        expect(JSON.stringify(calls)).not.toContain('tok-export');
        expect(written.every((w) => w.mode === 0o600)).toBe(true);
        expect(removed).toEqual(written.map((w) => w.file));
    });

    it('creates no exporter for a run without a transcript to export, and the supervisor still', async () => {
        const { calls, deps } = recorder();
        await createGroup(deps, { ...job, executorType: 'opencode' }, null);
        const created = calls.filter((argv) => argv[0] === 'create').map((argv) => argv[argv.indexOf('--name') + 1]);
        expect(created).toEqual([supervisorName(job)]);
    });

    it('removes what it created and throws when the daemon refuses a container', async () => {
        const { calls, deps } = recorder((argv) => argv[0] === 'create' && argv.includes(exporterName(job)));
        await expect(createGroup(deps, job, SESSION)).rejects.toThrow('daemon said no');
        expect(calls).toContainEqual(['rm', '-f', supervisorName(job)]);
        for (const box of Object.values(MAILBOXES)) {
            expect(calls).toContainEqual(['volume', 'rm', '-f', ctlVolumeName(job, box)]);
        }
    });

    it('starts the supervisor and the exporter, leaving the agent to the caller', async () => {
        const { calls, deps } = recorder();
        await startGroup(deps.execDocker, job, SESSION);
        expect(calls).toEqual([
            ['start', supervisorName(job)],
            ['start', exporterName(job)],
        ]);
    });

    // Issue #773: the gate container is the group's own, after the supervisor — whose image owns the
    // mailbox mount points the volumes take their owner from — told by the supervisor's env it is there.
    it('creates and starts the gate container of a gated checkout after the supervisor, and tells the supervisor', async () => {
        const { calls, deps } = recorder();
        await createGroup(deps, gated, SESSION);
        const created = calls.filter((argv) => argv[0] === 'create').map((argv) => argv[argv.indexOf('--name') + 1]);
        expect(created).toEqual([supervisorName(gated), exporterName(gated), gateName(gated)]);
        expect(gateName(gated)).toBe(`factory-gate-${gated.id}-${gated.leaseToken}`);
        const supervisor = calls.find((argv) => argv.includes(supervisorName(gated)))!;
        expect(supervisor).toContain('SUPERVISOR_GATE=1');
        const startCalls: string[][] = [];
        const recordStart = async (argv: string[]) => {
            startCalls.push(argv);
            return { stdout: '' };
        };
        await startGroup(recordStart, gated, SESSION);
        expect(startCalls).toEqual([
            ['start', supervisorName(gated)],
            ['start', exporterName(gated)],
            ['start', gateName(gated)],
        ]);
    });

    it('creates no gate container, and tells the supervisor of none, for a checkout that declares no gates', async () => {
        const { calls, deps } = recorder();
        await createGroup(deps, job, SESSION);
        expect(calls.some((argv) => argv.includes(gateName(job)) && argv[0] === 'create')).toBe(false);
        expect(calls.find((argv) => argv.includes(supervisorName(job)))).not.toContain('SUPERVISOR_GATE=1');
    });

    // The environment image alone starts the gate container the agent's commands run in.
    it('creates the gate container for a checkout that declares only an environment image', async () => {
        const imageOnly: BoardJob = { ...gated, gates: { image: 'node:24', gates: [] } };
        const { calls, deps } = recorder();
        await createGroup(deps, imageOnly, SESSION);
        const gate = calls.find((argv) => argv[0] === 'create' && argv.includes(gateName(imageOnly)));
        expect(gate).toContain('node:24');
        expect(calls.find((argv) => argv.includes(supervisorName(imageOnly)))).toContain('SUPERVISOR_GATE=1');
    });

    it('removes the whole group, the gate container included, when the daemon refuses the gate', async () => {
        const { calls, deps } = recorder((argv) => argv[0] === 'create' && argv.includes(gateName(gated)));
        await expect(createGroup(deps, gated, SESSION)).rejects.toThrow('daemon said no');
        expect(calls).toContainEqual(['rm', '-f', gateName(gated)]);
        expect(calls).toContainEqual(['rm', '-f', supervisorName(gated)]);
    });

    // Issue #774: the reviewer joins the supervisor's namespace, so it is created after the supervisor
    // and started after it, and only a claim that lists reviewer profiles has one.
    it('creates and starts the reviewer container, with its mailbox volume, only for a claim that lists reviewer profiles', async () => {
        const { calls, deps } = recorder();
        await createGroup(deps, reviewing, SESSION);
        const created = calls.filter((argv) => argv[0] === 'create').map((argv) => argv[argv.indexOf('--name') + 1]);
        expect(created).toEqual([supervisorName(reviewing), exporterName(reviewing), reviewerName(reviewing)]);
        // Every mailbox but the protected checkout, and the binding volume.
        expect(calls.slice(0, Object.keys(MAILBOXES).length)).toEqual(
            ctlVolumeArgs(config, reviewing, { reviewing: true })
        );
        expect(calls.some((argv) => argv.includes(ctlVolumeName(reviewing, MAILBOXES.review)))).toBe(true);
        const supervisor = calls.find((argv) => argv.includes(supervisorName(reviewing)))!;
        expect(supervisor).toContain('SUPERVISOR_REVIEWER=1');
        const startCalls: string[][] = [];
        await startGroup(
            async (argv) => {
                startCalls.push(argv);
                return { stdout: '' };
            },
            reviewing,
            SESSION
        );
        expect(startCalls).toEqual([
            ['start', supervisorName(reviewing)],
            ['start', exporterName(reviewing)],
            ['start', reviewerName(reviewing)],
        ]);

        const plain = recorder();
        await createGroup(plain.deps, job, SESSION);
        expect(plain.calls.some((argv) => argv.includes(reviewerName(job)))).toBe(false);
        expect(plain.calls.find((argv) => argv.includes(supervisorName(job)))).not.toContain('SUPERVISOR_REVIEWER=1');
    });

    // The image's baked telemetry config names the compose collector, and managed settings outrank
    // the review's env: the reviewer gets the driver-rendered config, as the agent does, right after
    // its create. It names no credential — each review's rides that review's own env.
    it('copies the rendered telemetry config into the reviewer container after its create', async () => {
        const inputs: { argv: string[]; input?: Buffer }[] = [];
        const { deps } = recorder();
        const inner = deps.execDocker;
        await createGroup(
            {
                ...deps,
                execDocker: async (argv: string[], options?: { input?: Buffer }) => {
                    inputs.push({ argv, ...(options?.input ? { input: options.input } : {}) });
                    return inner(argv);
                },
            },
            reviewing,
            SESSION
        );
        const create = inputs.findIndex(
            (call) => call.argv[0] === 'create' && call.argv.includes(reviewerName(reviewing))
        );
        const cp = inputs.findIndex(
            (call) => call.argv[0] === 'cp' && call.argv.includes(`${reviewerName(reviewing)}:/etc`)
        );
        expect(create).toBeGreaterThanOrEqual(0);
        expect(cp).toBeGreaterThan(create);
        const rendered = telemetryConfig(reviewing.executorType, config.otelEndpoint);
        expect(inputs[cp]!.input?.equals(telemetryConfigTar(rendered))).toBe(true);
        expect(rendered.body).not.toContain(reviewing.ingestToken);
    });

    it('removes the whole group, the reviewer container included, when the daemon refuses the reviewer', async () => {
        const { calls, deps } = recorder((argv) => argv[0] === 'create' && argv.includes(reviewerName(reviewing)));
        await expect(createGroup(deps, reviewing, SESSION)).rejects.toThrow('daemon said no');
        expect(calls).toContainEqual(['rm', '-f', reviewerName(reviewing)]);
        expect(calls).toContainEqual(['rm', '-f', supervisorName(reviewing)]);
    });

    it('removeGroup removes the reviewer container with the rest', async () => {
        const { calls, deps } = recorder();
        await removeGroup(deps.execDocker, reviewing);
        expect(calls).toContainEqual(['rm', '-f', reviewerName(reviewing)]);
    });

    it('removeGroup tolerates anything already gone', async () => {
        const { deps } = recorder(() => true);
        await expect(removeGroup(deps.execDocker, job)).resolves.toBeUndefined();
    });
});

describe('waiting for the supervisor after the agent exits', () => {
    const answering = (stdout: string) => async () => ({ stdout });

    it('reads the supervisor’s exit status from `docker wait`', async () => {
        expect(await awaitSupervisor(answering('0\n'), job)).toBe(0);
        expect(await awaitSupervisor(answering('124\n'), job)).toBe(124);
    });

    it('answers null when the daemon cannot say, or the wind-down passed', async () => {
        const refusing = async () => {
            throw new Error('timed out');
        };
        expect(await awaitSupervisor(refusing, job)).toBeNull();
        expect(await awaitSupervisor(answering(''), job)).toBeNull();
    });

    it('calls a group lost unless its supervisor finalized — an exit 0, or its own deadline 124', () => {
        expect(supervisorLossOf(SUPERVISOR_EXIT.finalized, false)).toBeNull();
        expect(supervisorLossOf(SUPERVISOR_EXIT.deadline, false)).toBeNull();
        expect(supervisorLossOf(SUPERVISOR_EXIT.failed, false)).toMatch(/exit 70/);
        expect(supervisorLossOf(SUPERVISOR_EXIT.lost, false)).toBe(
            'the task supervisor lost its driver before the agent was released'
        );
        expect(supervisorLossOf(137, false)).toMatch(/before it finalized/);
        expect(supervisorLossOf(null, false)).toMatch(/did not finalize/);
        // The backstop's own timeout is a verdict, never a loss.
        expect(supervisorLossOf(null, true)).toBeNull();
    });
});

// Issue #773 D10: the docker twin of the pod's held sidecar — a refused create names the role and image it was for.
describe('a refused sidecar create', () => {
    const refusal = (stderr: string) => Object.assign(new Error('docker create failed'), { stderr });

    it('names the gate role and image a refused pull was for', () => {
        const refused = startupRefusalOf(
            refusal('Error response from daemon: pull access denied for registry.example/gate\n'),
            { role: 'gate', image: 'registry.example/gate:1' }
        );
        expect(refused).toBeInstanceOf(StartupRefused);
        expect(refused).toMatchObject({
            startupCause: 'auth',
            role: 'gate',
            message:
                'the gate image "registry.example/gate:1" was refused: Error response from daemon: pull access denied for registry.example/gate',
        });
    });

    it('names the service and its image', () => {
        expect(
            startupRefusalOf(refusal('Error response from daemon: manifest unknown'), {
                role: 'service',
                service: 'db',
                image: 'registry.example/db:17',
            })
        ).toMatchObject({
            startupCause: 'image',
            role: 'service',
            service: 'db',
            message:
                'the service "db" image "registry.example/db:17" was refused: Error response from daemon: manifest unknown',
        });
    });

    it('keeps the executor’s own refusal as the daemon said it', () => {
        expect(startupRefusalOf(refusal('Error response from daemon: manifest unknown'))).toMatchObject({
            startupCause: 'image',
            role: 'executor',
            message: 'Error response from daemon: manifest unknown',
        });
    });
});

describe('the gate container (issue #773)', () => {
    const argv = gateCreateArgs(config, gated, 'node:24');
    const literals = (line: string[]) => line.filter((_arg, i) => line[i - 1] === '-e');

    it('runs the gate loop over the gate mailbox in the declared image, the gate shell beside it', () => {
        expect(argv.slice(-(gateLoopArgv().length + 2))).toEqual([
            '--entrypoint',
            'sh',
            'node:24',
            ...gateLoopArgv().slice(1),
        ]);
        // No `-w` into the mailbox: on an image without that directory, the daemon creates it in the
        // volume as root at the gate's create — before the supervisor's start copies its image's
        // ownership in — and the uid-1000 supervisor then cannot write its own mailbox (observed in
        // test:jobs: EACCES on mkdir '/factory/gate/staging'). The loop names the mailbox absolutely.
        expect(argv).not.toContain('-w');
    });

    it('mounts the thread’s task volume and the gate mailbox, and no other mailbox', () => {
        const mounted = mounts(argv);
        expect(mounted).toHaveLength(2);
        expect(
            mounted.some((mount) => mount.includes(`src=${taskVolumeName(gated)},volume-nocopy,target=${TASK_MOUNT}`))
        ).toBe(true);
        expect(mounted.some((mount) => mount.includes(volumeOf('gate')))).toBe(true);
    });

    // The pod's gate sidecar's memory-backed /tmp, executable: the suites run scripts
    // from their temp dirs, and docker's default tmpfs options would mount it noexec.
    it('gives the gate a memory-backed, executable /tmp', () => {
        const tmpfs = argv.filter((_arg, i) => argv[i - 1] === '--tmpfs');
        expect(tmpfs).toEqual(['/tmp:rw,exec,nosuid,nodev,mode=1777']);
    });

    // The gate writes the shared task worktree, so it writes as the uid:gid every other writer on
    // that tree uses (1000:1000), with a HOME that uid can write (observed: root-written files left
    // a worktree the uid-1000 reclaim could never remove).
    it('runs as the runner uid:gid with the gate env’s own literals, and no claim value or credential', () => {
        expect(argv).toEqual(expect.arrayContaining(['--user', '1000:1000']));
        expect(literals(argv)).toEqual(['HOME=/tmp', 'NPM_CONFIG_UPDATE_NOTIFIER=false']);
        expect(argv).not.toContain('--env-file');
        expect(argv.join(' ')).not.toMatch(/tok-supervisor|tok-agent|tok-export|SUPERVISOR_/);
    });

    it('leaves the npm notice to a claim that names it, and points a declared cache into the repo cache', () => {
        const named = gateCreateArgs(config, { ...gated, env: { NPM_CONFIG_UPDATE_NOTIFIER: 'true' } }, 'node:24');
        expect(literals(named)).toEqual(['HOME=/tmp']);
        const cacheJob = { ...gated, repo: 'acme/widgets', gates: { ...gated.gates!, cache: ['NPM_CONFIG_CACHE'] } };
        expect(literals(gateCreateArgs(config, cacheJob, 'node:24'))).toContain(
            `NPM_CONFIG_CACHE=${TASK_MOUNT}/.cache/acme/widgets/NPM_CONFIG_CACHE`
        );
    });

    // A gate that measures the change (the jobs lane's mapping wrapper) compares against the claim's
    // base, not the remote default; a value no branch can have is dropped. Never as BASE_BRANCH: the
    // task scripts read that name, and a gate's suites and boards inherit the gate env.
    it('names the claim’s base branch, and drops a malformed one', () => {
        const named = literals(gateCreateArgs(config, { ...gated, baseBranch: 'release/2' }, 'node:24'));
        expect(named).toContain('BELLOWS_BASE_BRANCH=release/2');
        expect(named).not.toContain('BASE_BRANCH=release/2');
        expect(
            literals(gateCreateArgs(config, { ...gated, baseBranch: 'bad..name' }, 'node:24')).join(' ')
        ).not.toContain('BELLOWS_BASE_BRANCH');
    });

    // Issue #773: the gate reaches the declared services on loopback by name, and the registry a
    // setup installs from, through the namespace its group's supervisor holds.
    it('is hardened, labelled for the fence and the reaper, and joins its supervisor’s network namespace', () => {
        expect(argv).toEqual(expect.arrayContaining(['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']));
        expect(argv).toEqual(
            expect.arrayContaining(['--label', `factory.lease=${gated.leaseToken}`, '--label', 'factory.role=gate'])
        );
        const networked = gateCreateArgs(loadDriverConfig({ RUNNER_NETWORK: 'factory-ai_default' }), gated, 'node:24');
        for (const line of [argv, networked]) {
            expect(line.filter((arg) => arg === '--network')).toHaveLength(1);
            expect(line[line.indexOf('--network') + 1]).toBe(`container:${supervisorName(gated)}`);
            expect(line).not.toContain('--add-host');
        }
    });

    // Issue #507: sized by the class's gateResources, each unset slot the runner's; nothing configured leaves it unthrottled.
    it('carries the gate resources before the image, and none when unconfigured', () => {
        const sized = gateCreateArgs(
            loadDriverConfig(
                oneClass({
                    resources: { limits: { cpu: '4' } },
                    gateResources: { requests: { memory: '2Gi' }, limits: { memory: '8Gi' } },
                })
            ),
            gated,
            'node:24'
        );
        expect(sized.slice(0, sized.indexOf('node:24'))).toEqual(
            expect.arrayContaining(['--cpus', '4', '--memory', '8589934592', '--memory-reservation', '2147483648'])
        );
        expect(argv).not.toContain('--cpus');
        expect(argv).not.toContain('--memory');
    });

    it('refuses a declared image that smuggles a flag, whitespace or an expansion, before anything is created', async () => {
        for (const image of ['-v /:/host', 'node:24 alpine', 'node:$TAG']) {
            const calls: string[][] = [];
            const deps = {
                config,
                execDocker: async (line: string[]) => {
                    calls.push(line);
                    return { stdout: '' };
                },
                files: { writeFile: (async () => undefined) as never, rm: (async () => undefined) as never },
            };
            await expect(
                createGroup(deps, { ...gated, gates: { ...gated.gates!, image } }, SESSION),
                image
            ).rejects.toThrow(/image/);
            expect(calls.filter((line) => line[0] === 'create' && line.includes(gateName(gated)))).toEqual([]);
        }
    });
});

describe('the holder binding (#829)', () => {
    const BINDING = {
        claimSeq: 4,
        url: 'http://driver.example:8080',
        token: 'tok-new-holder',
        agentToken: 'tok-new-agent',
        exportToken: 'tok-new-export',
        leaseToken: 'lease-new',
    };
    const SECRETS = ['tok-new-holder', 'tok-new-agent', 'tok-new-export', 'lease-new', 'driver.example'];
    const supervisorArgs = supervisorCreateArgs(
        config,
        reviewing,
        { exporting: true, agentless: false, reviewing: true },
        '/tmp/supervisor.env'
    );
    const exec = (answer: (argv: string[]) => Promise<{ stdout: string; stderr?: string }>) => {
        const calls: { argv: string[]; options: { input?: Buffer; timeout?: number; signal?: AbortSignal } }[] = [];
        const execDocker = async (argv: string[], options: (typeof calls)[number]['options'] = {}) => {
            calls.push({ argv, options });
            return answer(argv);
        };
        return { calls, execDocker: execDocker as never };
    };

    it('creates one labelled binding volume for an attempt', () => {
        const volumes = ctlVolumeArgs(config, job).filter((argv) => argv.includes(bindingVolumeName(job)));
        expect(volumes).toEqual([
            [
                'volume',
                'create',
                '--label',
                `factory.board=${boardIdentity(config)}`,
                '--label',
                `factory.job=${job.id}`,
                '--label',
                `factory.lease=${job.leaseToken}`,
                '--label',
                `factory.thread=${job.rootJobId ?? job.id}`,
                '--label',
                `factory.claim-seq=${job.claimSeq}`,
                bindingVolumeName(job),
            ],
        ]);
        expect(bindingVolumeName(job)).toBe(`factory-${SUPERVISOR_BINDING.volume}-${job.id}-${job.leaseToken}`);
    });

    it('mounts the binding volume in the supervisor alone', () => {
        const mount = `type=volume,src=${bindingVolumeName(reviewing)},target=${SUPERVISOR_BINDING.dir}`;
        expect(mounts(supervisorArgs)).toContain(mount);
        const others = [
            dockerArgs(config, reviewing, SESSION, { envFile: '/tmp/env-file' }),
            exporterCreateArgs(config, reviewing),
            gateCreateArgs(config, gated, 'node:24'),
            reviewerCreateArgs(config, reviewing),
        ];
        for (const argv of others) expect(argv.join(' ')).not.toContain(SUPERVISOR_BINDING.volume);
    });

    it('removeGroup removes the binding volume with the rest', async () => {
        const { calls, execDocker } = exec(async () => ({ stdout: '' }));
        await removeGroup(execDocker, job);
        expect(calls.map((call) => call.argv)).toContainEqual(['volume', 'rm', '-f', bindingVolumeName(job)]);
    });

    it('removeGroup removes the claim markers of the attempt that took the group over and of the one that made it', async () => {
        const { calls, execDocker } = exec(async () => ({ stdout: '' }));
        const holder = { ...job, leaseToken: '99999999-9999-4999-8999-999999999999', groupLease: job.leaseToken };
        await removeGroup(execDocker, ownGroup(holder));
        const removed = calls.map((call) => call.argv.at(-1));
        expect(removed).toContain(`factory-claim-${job.id}-${holder.leaseToken}`);
        expect(removed).toContain(`factory-claim-${job.id}-${job.leaseToken}`);
        expect(removed).toContain(supervisorName(job));
    });

    it('writes the body over stdin of an exec into the supervisor: never argv', async () => {
        const { calls, execDocker } = exec(async () => ({ stdout: '' }));
        const signal = new AbortController().signal;
        await rebindGroup(execDocker, job, BINDING, signal);
        const body = bindingBody(BINDING);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.argv).toEqual([
            'exec',
            '-i',
            supervisorName(job),
            ...bindingWriteArgv(Buffer.byteLength(body)),
        ]);
        expect(calls[0]!.options.input).toEqual(Buffer.from(body));
        expect(JSON.parse(body)).toEqual(BINDING);
        expect(calls[0]!.options.timeout).toBe(REBIND_DEADLINE_MS);
        expect(calls[0]!.options.signal).toBe(signal);
        for (const secret of SECRETS) expect(calls[0]!.argv.join(' ')).not.toContain(secret);
    });

    it('does not call docker for an aborted signal', async () => {
        const { calls, execDocker } = exec(async () => ({ stdout: '' }));
        const controller = new AbortController();
        controller.abort();
        await expect(rebindGroup(execDocker, job, BINDING, controller.signal)).rejects.toThrow();
        expect(calls).toEqual([]);
    });

    it('rejects on any exec failure, naming neither the token nor the url', async () => {
        for (const detail of ['No such container', 'is not running', 'binding-write: the binding arrived short']) {
            const { execDocker } = exec(async () => {
                throw Object.assign(new Error(`Command failed: docker exec tok-new-holder ${detail}`), {
                    stderr: `${detail} tok-new-holder driver.example`,
                });
            });
            const error = await rebindGroup(execDocker, job, BINDING, new AbortController().signal).catch(
                (caught: Error) => caught
            );
            expect(error).toBeInstanceOf(Error);
            for (const secret of SECRETS) expect(String((error as Error).message)).not.toContain(secret);
        }
    });

    it('resolves only after the exec answered', async () => {
        let answer!: () => void;
        const { execDocker } = exec(() => new Promise((resolve) => (answer = () => resolve({ stdout: '' }))));
        let done = false;
        const pending = rebindGroup(execDocker, job, BINDING, new AbortController().signal).then(() => {
            done = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(done).toBe(false);
        answer();
        await pending;
        expect(done).toBe(true);
    });

    it('refuses an invalid binding before any exec', async () => {
        const bad = [
            { ...BINDING, claimSeq: -1 },
            { ...BINDING, claimSeq: 1.5 },
            { ...BINDING, url: 'ftp://driver.example' },
            { ...BINDING, token: 'has space' },
            { ...BINDING, token: 'x'.repeat(257) },
            { ...BINDING, agentToken: '' },
            { ...BINDING, agentToken: 'has space' },
            { ...BINDING, exportToken: '' },
            { ...BINDING, exportToken: 'x'.repeat(257) },
            { ...BINDING, leaseToken: '' },
            { ...BINDING, leaseToken: 'has space' },
            { ...BINDING, leaseToken: 'x'.repeat(257) },
        ];
        for (const binding of bad) {
            const { calls, execDocker } = exec(async () => ({ stdout: '' }));
            const error = await rebindGroup(execDocker, job, binding, new AbortController().signal).catch(
                (caught: Error) => caught
            );
            expect(error).toBeInstanceOf(Error);
            expect(calls).toEqual([]);
            expect(String((error as Error).message)).not.toContain('driver.example');
            expect(String((error as Error).message)).not.toContain('has space');
            for (const secret of SECRETS) expect(String((error as Error).message)).not.toContain(secret);
        }
    });
});

describe('the board label on every object the docker reaper scans (#887)', () => {
    const labelsOf = (argv: string[]): string[] => argv.flatMap((arg, i) => (argv[i - 1] === '--label' ? [arg] : []));
    const board = `factory.board=${boardIdentity(config)}`;

    const builders: [string, () => string[]][] = [
        ['the supervisor', () => supervisorCreateArgs(config, job, { exporting: true, agentless: false }, null)],
        ['the exporter', () => exporterCreateArgs(config, job)],
        ['the gate', () => gateCreateArgs(config, job, 'img')],
        ['the reviewer', () => reviewerCreateArgs(config, job)],
        ['the agent', () => dockerArgs(config, job, { id: 'a'.repeat(8), resume: false }, { envFile: '/tmp/e' })],
        [
            'a service',
            () =>
                serviceRunArgs(
                    job,
                    { name: 'db', image: 'postgres', environment: [] },
                    'holder',
                    boardIdentity(config)
                ),
        ],
        ...ctlVolumeArgs(config, job).map((argv): [string, () => string[]] => [
            `the volume ${argv.at(-1)}`,
            () => argv,
        ]),
    ];

    it.each(builders)('stamps %s', (_what, build) => {
        expect(labelsOf(build())).toContain(board);
    });

    it('stamps a kill marker volume', async () => {
        const calls: string[][] = [];
        await recordDockerKill(
            async (args) => {
                calls.push(args);
                return { stdout: '' };
            },
            config,
            job,
            { reason: 'operator', detail: 'stop' } as never
        );
        expect(labelsOf(calls[0]!)).toContain(board);
    });
});
