/**
 * Every read of the kubernetes runner's destructive and verdict paths, replayed faulted:
 * the fence and its sweep, a contended claim, the group's end, the reaper's two verdicts, an
 * adoption of a finished and of a finalizing runner, a run's verdict and the dead-service probe. The
 * engine and its rules are `fixtures/read-faults.ts`; each scenario's world is "something there",
 * so every read that guards a delete or a verdict answers non-empty when clean.
 *
 * Every path reads typed: a cell that holds is a plain test, and nothing is pinned. The stopAgent and kill of a kubernetes runner
 * (`k8s-runner.ts`) are not replayed here — their docker twins are.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Board, BoardJob } from '../src/board/board.js';
import { loadDriverConfig } from '../src/config.js';
import { commandMark } from '../src/runner.js';
import type { K8sRequest, K8sResponse } from '../src/k8s/k8s-transport.js';
import { jobsPath, runnerJobName } from '../src/k8s/k8s-podspec.js';
import { jobPath, secretsPath } from '../src/k8s/k8s-auxspec.js';
import { createKubernetesReaper } from '../src/k8s/k8s-reaper.js';
import { createKubernetesRunner } from '../src/k8s/k8s-runner.js';
import { createReaper } from '../src/reaper.js';
import { boardIdentity } from '../src/task-volume.js';
import { AGENT_CONTAINER, SUPERVISOR_CONTAINER, serviceContainerOf } from '../src/supervisor-contract.js';
import { k8sApiserver, type Special } from './fixtures/k8s-apiserver.js';
import {
    type Alias,
    type AllowedWrite,
    type Build,
    cleanK8s,
    faultCell,
    freshJob,
    guardScenario,
    K8S_FAULTS,
    type K8sFault,
    quietSteps,
    replayK8s,
} from './fixtures/read-faults.js';

const NS = 'factory';
const CONFIG = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: NS });
const START = '2026-08-20T06:00:00.000Z';

const runnerOf = (request: K8sRequest, leases?: Board['leases']) =>
    createKubernetesRunner(
        loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: NS, RUNNER_SERVICES: '1' }),
        request,
        async () => {},
        { steps: quietSteps(), ...(leases ? { leases } : {}) }
    );

const list = (items: unknown[]): K8sResponse => ({ status: 200, body: JSON.stringify({ items }) });
const isGet = (method: string, path: string, prefix: string): boolean => method === 'GET' && path.startsWith(prefix);
const selector = (path: string): string => decodeURIComponent(path);
const PODS = `/api/v1/namespaces/${NS}/pods`;
const CONFIGMAPS = `/api/v1/namespaces/${NS}/configmaps`;

/** Names `pair`'s job, its lease and every name hashed from the two by `label`'s role. */
const aliasPair = (alias: Alias, pair: BoardJob, label: string): void => {
    alias(pair.id, 'job');
    alias(pair.leaseToken, label);
    alias(runnerJobName(pair).slice('factory-runner-'.length), `${label}-hash`);
};

/** One fake API server for `job`, `special` in front of it. */
const serverFor = (job: BoardJob, special: Special) =>
    k8sApiserver({ namespace: NS, podName: `${runnerJobName(job)}-xxxxx` }).routed(special);

/** A pod of `job`, in `phase`, its containers in the states given. */
const podOf = (name: string, phase: string, labels: Record<string, string>, containers: unknown[] = []) => ({
    metadata: { name, uid: `uid-${name}`, labels, creationTimestamp: START },
    spec: { containers: [{ name: 'main', image: 'postgres:17' }] },
    status: { phase, containerStatuses: containers },
});

/** An earlier claim's runner Job of `job`, as the label listing answers it. */
const earlierRunner = (job: BoardJob, lease: string, status: Record<string, unknown>) => ({
    metadata: {
        name: runnerJobName({ ...job, leaseToken: lease }),
        uid: randomUUID(),
        labels: { 'factory.job': job.id, 'factory.lease': lease },
        creationTimestamp: START,
        annotations: {
            'factory.claim-seq': '1',
            'factory.session': randomUUID(),
            'factory.command': commandMark(job.command),
        },
    },
    spec: { template: { spec: { containers: [{ name: SUPERVISOR_CONTAINER }, { name: AGENT_CONTAINER }] } } },
    status: { startTime: START, ...status },
});

/** K-FS: the sync's fence sweeps an earlier lease's runner Job and pod, listed until each is deleted. */
const fenceSweep: Build<K8sRequest> = async (tap, alias) => {
    const job = freshJob();
    const old = randomUUID();
    aliasPair(alias, job, 'lease');
    aliasPair(alias, { ...job, leaseToken: old }, 'old');
    const labels = { 'factory.job': job.id, 'factory.lease': old };
    let jobs = [{ metadata: { name: runnerJobName({ ...job, leaseToken: old }), uid: randomUUID(), labels } }];
    let pods = [podOf(`${jobs[0]!.metadata.name}-old`, 'Running', labels)];
    const { request } = serverFor(job, (method, path) => {
        if (isGet(method, path, `${jobsPath(NS)}?`)) return list(jobs);
        if (isGet(method, path, `${PODS}?`) && selector(path).includes('factory.lease!=')) return list(pods);
        if (method === 'DELETE' && path.startsWith(`${jobsPath(NS)}/`)) {
            jobs = jobs.filter((item) => !path.startsWith(jobPath(NS, item.metadata.name)));
            return { status: 200, body: '{}' };
        }
        if (method === 'DELETE' && path.startsWith(`${PODS}/`)) {
            pods = pods.filter((item) => !path.startsWith(`${PODS}/${item.metadata.name}?`));
            return { status: 200, body: '{}' };
        }
    });
    const runner = runnerOf(tap(request));
    return async () => {
        await runner.syncCheckout(job, undefined, { id: randomUUID(), resume: false });
        return [];
    };
};

/** K-FH: the sync's claim is held, with no claim sequence, by another lease the board says is live. */
const fenceHeld: Build<K8sRequest> = async (tap, alias) => {
    const job = freshJob();
    const other = randomUUID();
    aliasPair(alias, job, 'lease');
    aliasPair(alias, { ...job, leaseToken: other }, 'holder');
    const { request } = serverFor(job, () => undefined);
    const posted = await request('POST', CONFIGMAPS, {
        metadata: { name: `factory-job-${job.id}-claim` },
        data: { holder: other, claimSeq: '' },
    });
    if (posted.status !== 201) throw new Error(`the held claim was not created: ${posted.status}`);
    const runner = runnerOf(tap(request), async (ids) =>
        ids.includes(job.id) ? [{ id: job.id, status: 'running', leaseToken: other }] : []
    );
    return async () => {
        await runner.syncCheckout(job, undefined, { id: randomUUID(), resume: false });
        return [];
    };
};

/** K-T1: the group's end, a writer pod of it still running: the claim is held, never given back. */
const teardownHeld: Build<K8sRequest> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const writer = podOf(`${runnerJobName(job)}-xxxxx`, 'Running', {});
    const { request } = serverFor(job, (method, path) =>
        isGet(method, path, `${PODS}?`) && selector(path).endsWith(`factory.lease=${job.leaseToken}`)
            ? list([writer])
            : undefined
    );
    const runner = runnerOf(tap(request));
    await runner.syncCheckout(job, undefined, { id: randomUUID(), resume: false });
    return async () => {
        await runner.finish(job);
        return [];
    };
};

/** K-G1: a lost supervisor's pod is live: the group is kept, and no read that fails may call it taken away. */
const groupKept: Build<K8sRequest> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const pod = podOf(`${runnerJobName(job)}-xxxxx`, 'Running', {}, []);
    const { request } = serverFor(job, (method, path) =>
        isGet(method, path, `${PODS}?`) && selector(path).includes('job-name=') ? list([pod]) : undefined
    );
    const runner = runnerOf(tap(request));
    return async () => ((await runner.groupTakenAway(job, new AbortController().signal)) === 'taken' ? ['taken'] : []);
};

/** A reaper round over `request`, the board answering `leases` for every id. */
const reaperOver = (request: K8sRequest, leases: Parameters<typeof createReaper>[0]['board']['leases']) =>
    createReaper({
        board: { leases },
        arm: createKubernetesReaper({
            config: loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: NS }),
            request,
            sleep: async () => {},
        }),
        intervalMs: 0,
        graceMs: 0,
        log: () => {},
    });

/** K-R1: a live job's superseded lease left an unread finished runner (its sidecars end with it). */
const reaperSuperseded: Build<K8sRequest> = async (tap, alias) => {
    const job = freshJob();
    const old = randomUUID();
    aliasPair(alias, { ...job, leaseToken: old }, 'old');
    const runnerJob = earlierRunner(job, old, { succeeded: 1 });
    const { request } = serverFor(job, (method, path) =>
        isGet(method, path, `${jobsPath(NS)}?`) ? list([runnerJob]) : undefined
    );
    const reaper = reaperOver(tap(request), async () => [{ id: job.id, status: 'running', leaseToken: randomUUID() }]);
    return async () => {
        await reaper.sweep();
        return [];
    };
};

/** K-R2: a job gone from the board, its claim observed, a reclaim pod of the claim's holder still running. */
const reaperGone: Build<K8sRequest> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const reclaim = podOf('reclaim-pod', 'Running', {});
    const runnerJob = earlierRunner(job, job.leaseToken, { succeeded: 1 });
    const server = serverFor(job, (method, path) => {
        if (isGet(method, path, `${PODS}?`) && selector(path).includes(`factory.holder=${job.leaseToken}`)) {
            return list([reclaim]);
        }
        if (isGet(method, path, `${jobsPath(NS)}?`)) return list([runnerJob]);
    });
    const posted = await server.request('POST', CONFIGMAPS, {
        metadata: { name: `factory-job-${job.id}-claim` },
        data: { holder: job.leaseToken, claimSeq: '1' },
    });
    if (posted.status !== 201) throw new Error(`the claim was not created: ${posted.status}`);
    const reaper = reaperOver(tap(server.request), async () => []);
    return async () => {
        await reaper.sweep();
        return [];
    };
};

/** K-A1: an earlier claim's runner finished and its pod is over: adopted, its Job kept. */
const adoptFinished: Build<K8sRequest> = async (tap, alias) => {
    const prior = freshJob({ claimSeq: 1 });
    const adopter = { ...prior, leaseToken: randomUUID(), claimSeq: 2 };
    aliasPair(alias, prior, 'prior');
    aliasPair(alias, adopter, 'lease');
    const item = earlierRunner(prior, prior.leaseToken, { succeeded: 1 });
    const { request } = serverFor(prior, (method, path) =>
        isGet(method, path, `${jobsPath(NS)}?`) ? list([item]) : undefined
    );
    const runner = runnerOf(tap(request));
    return async () => ((await runner.adopt(adopter)) === null ? ['no-earlier-run'] : []);
};

/** K-A2: an earlier claim's agent exited while its supervisor finalizes; the Job ends on its third read. */
const adoptFinalizing: Build<K8sRequest> = async (tap, alias) => {
    const prior = freshJob({ claimSeq: 1 });
    const adopter = { ...prior, leaseToken: randomUUID(), claimSeq: 2 };
    aliasPair(alias, prior, 'prior');
    aliasPair(alias, adopter, 'lease');
    const item = earlierRunner(prior, prior.leaseToken, { active: 1 });
    const priorPath = jobPath(NS, item.metadata.name);
    // A Job succeeds only once its pod has: the phase follows the supervisor's exit.
    const pod = (supervisor: Record<string, unknown>) =>
        list([
            podOf(`${item.metadata.name}-xxxxx`, 'terminated' in supervisor ? 'Succeeded' : 'Running', {}, [
                { name: AGENT_CONTAINER, state: { terminated: { exitCode: 0 } } },
                { name: SUPERVISOR_CONTAINER, state: supervisor },
            ]),
        ]);
    let reads = 0;
    const { request } = serverFor(prior, (method, path) => {
        if (isGet(method, path, `${jobsPath(NS)}?`)) return list([item]);
        if (method === 'GET' && path.split('?')[0] === priorPath) {
            reads += 1;
            if (reads >= 3) item.status = { startTime: START, succeeded: 1 } as typeof item.status;
            return {
                status: 200,
                body: JSON.stringify({
                    metadata: { name: item.metadata.name, uid: item.metadata.uid },
                    status: item.status,
                }),
            };
        }
        if (isGet(method, path, `${PODS}?`) && selector(path).includes('job-name=')) {
            return 'succeeded' in item.status ? pod({ terminated: { exitCode: 0 } }) : pod({ running: {} });
        }
    });
    const runner = runnerOf(tap(request));
    return async () => ((await runner.adopt(adopter)) === null ? ['no-earlier-run'] : []);
};

/** The verdicts a run reports: an infrastructure loss, a run that never started. */
const runVerdicts = (outcome: { infraLoss?: string; started: boolean }): string[] => [
    ...(outcome.infraLoss ? [`infra-loss: ${outcome.infraLoss}`] : []),
    ...(outcome.started ? [] : ['never-started']),
];

/** K-V1: the run's Job failed, its pod live, its agent exited 1: a run's own failure, no loss. */
const runVerdict: Build<K8sRequest> = async (tap, alias) => {
    const job = freshJob();
    aliasPair(alias, job, 'lease');
    const pod = podOf(`${runnerJobName(job)}-xxxxx`, 'Running', {}, [
        { name: AGENT_CONTAINER, state: { terminated: { exitCode: 1 } } },
        { name: SUPERVISOR_CONTAINER, state: { running: {} } },
    ]);
    const failed = { status: { failed: 1, conditions: [{ type: 'Failed', reason: 'BackoffLimitExceeded' }] } };
    const { request } = serverFor(job, (method, path) => {
        if (isGet(method, path, `${PODS}?`) && selector(path).includes('job-name=')) return list([pod]);
        if (method === 'GET' && path.split('?')[0] === jobPath(NS, runnerJobName(job))) {
            return { status: 200, body: JSON.stringify(failed) };
        }
    });
    const runner = runnerOf(tap(request));
    const session = { id: randomUUID(), resume: false };
    await runner.syncCheckout(job, undefined, session);
    return async () => runVerdicts(await runner.run(job, session));
};

/** K-D1: the attempt's one declared service runs, a sidecar of its task pod. */
const deadService: Build<K8sRequest> = async (tap, alias) => {
    const job = { ...freshJob(), services: [{ name: 'db', image: 'postgres:17', environment: [] }] };
    aliasPair(alias, job, 'lease');
    const base = podOf(`${runnerJobName(job)}-xxxxx`, 'Running', {});
    const pod = {
        ...base,
        status: {
            ...base.status,
            initContainerStatuses: [
                { name: serviceContainerOf('db'), image: 'postgres:17', state: { running: {} }, restartCount: 0 },
            ],
        },
    };
    const { request } = serverFor(job, (method, path) =>
        isGet(method, path, `${PODS}?`) && selector(path).includes('job-name=') ? list([pod]) : undefined
    );
    const runner = runnerOf(tap(request));
    await runner.syncCheckout(job, undefined, { id: randomUUID(), resume: false });
    return async () => (await runner.deadServices(job)).map((service) => `dead ${service.name}`);
};

const API = `/api/v1/namespaces/${NS}`;
const BATCH = `/apis/batch/v1/namespaces/${NS}`;
const CLAIM = `${API}/configmaps/factory-job-<job>-claim`;
const OLD_JOBS = `GET ${BATCH}/jobs?labelSelector=factory.job=<job>,factory.lease!=<lease>`;
const OLD_PODS = `GET ${API}/pods?labelSelector=factory.job=<job>,factory.lease!=<lease>`;
const secretsOf = (label: string): string[] => [`DELETE ${API}/secrets/factory-job-<job>-<${label}>-env`];
// The close-time readout of the ended group is a reader Job: created, read, deleted (`k8s-reader.ts`).
const ADOPTED_WRITES = [
    `POST ${API}/configmaps`,
    `POST ${BATCH}/jobs`,
    `DELETE ${BATCH}/jobs/factory-read-<hash>`,
    ...secretsOf('prior'),
];

/** A scenario's pins, by fault: one line per documented violation. */
type Pins = Partial<Record<K8sFault, RegExp[]>>;

/** What a scenario's clean run writes, and the writes a faulted run may add because the code authorizes them on its own. */
interface Expected {
    writes: string[];
    allowed?: AllowedWrite[];
}

function scenario(name: string, build: Build<K8sRequest>, { writes, allowed }: Expected, pins: Pins): void {
    describe(name, () => {
        guardScenario(() => cleanK8s(build), { writes });
        for (const fault of K8S_FAULTS) {
            faultCell(fault, () => replayK8s(build, fault, allowed ? { allowed } : {}), pins[fault] ?? []);
        }
    });
}

const CLAIM_READ = `GET ${CLAIM}`;
const TASK_VOLUME_READ = `GET ${API}/persistentvolumeclaims?labelSelector=factory.task-root=<job>`;

scenario(
    'the sync fence sweeping an earlier lease (K-FS)',
    fenceSweep,
    {
        writes: [
            `POST ${API}/configmaps`,
            `POST ${API}/configmaps`,
            ...secretsOf('old'),
            `DELETE ${BATCH}/jobs/factory-runner-<old-hash>`,
            `DELETE ${API}/pods/factory-runner-<old-hash>-old`,
            `POST ${API}/persistentvolumeclaims`,
            `POST ${BATCH}/jobs`,
            `POST ${API}/secrets`,
            `PATCH ${BATCH}/jobs/factory-runner-<lease-hash>`,
        ],
        allowed: [
            ...[...secretsOf('lease'), `DELETE ${BATCH}/jobs/factory-runner-<lease-hash>`].map((write) => ({
                write,
                at: [CLAIM_READ, TASK_VOLUME_READ],
                why:
                    'the sync stands down before its group exists and ends it by its own derived names only, ' +
                    'on the claim verify or on the task volume read that follows it ' +
                    '(`k8s-runner.ts:440-444` → `k8s-group.ts:244-247` → `k8s-teardown.ts:175-190`)',
            })),
            ...secretsOf('old').map((write) => ({
                write,
                at: [OLD_JOBS, OLD_PODS],
                why:
                    'the next sweep pass re-lists the leftover and re-derives its Secrets from the listed lease, ' +
                    'a 404 acknowledged (`k8s-fence.ts:429-447`, `k8s-teardown.ts:36-56`)',
            })),
        ],
    },
    {}
);

scenario('the group-taken-away read on a live pod (K-G1)', groupKept, { writes: [] }, {});

scenario('the sync fence on a claim a live lease holds (K-FH)', fenceHeld, { writes: [`POST ${API}/configmaps`] }, {});

scenario('the group end while a writer pod still runs (K-T1)', teardownHeld, { writes: secretsOf('lease') }, {});

scenario(
    'the reaper on a superseded lease with an unread runner (K-R1)',
    reaperSuperseded,
    { writes: [] },
    // The Job list is the arm's only read (a service is a sidecar of its Job): a list
    // read as no runner Job names no group, so the superseded one is simply not reaped.
    {}
);

scenario(
    'the reaper on a gone job whose claim holder still runs a reclaim pod (K-R2)',
    reaperGone,
    { writes: [...secretsOf('lease'), `DELETE ${BATCH}/jobs/factory-runner-<lease-hash>`] },
    {}
);

/** An adoption's runner pod read after its claim is taken. */
const ADOPT_PODS = `GET ${API}/pods?labelSelector=job-name=factory-runner-<prior-hash>`;
/**
 * The claim an adoption took, given back when it stands down: no group of the adopter exists, and
 * the release reads the claim fresh and deletes it under its uid (`k8s-adopt.ts:356` →
 * `k8s-fence.ts:230-251`).
 */
const ADOPTER_CLAIM: AllowedWrite = {
    write: `DELETE ${CLAIM}`,
    at: [ADOPT_PODS, CLAIM_READ],
    why: 'the stand-down returns the claim the adoption acquired, uid-checked and fresh-read (`k8s-adopt.ts:356` → `k8s-fence.ts:230-251`)',
};

scenario(
    'an adoption of a finished earlier runner (K-A1)',
    adoptFinished,
    {
        writes: ADOPTED_WRITES,
        allowed: [ADOPTER_CLAIM],
    },
    {}
);

scenario(
    'an adoption of a runner whose supervisor finalizes (K-A2)',
    adoptFinalizing,
    {
        writes: ADOPTED_WRITES,
        allowed: [ADOPTER_CLAIM],
    },
    {}
);

scenario('a run whose agent failed under a live pod (K-V1)', runVerdict, { writes: [] }, {});

scenario('the dead-service probe of a running service (K-D1)', deadService, { writes: [] }, {});

/**
 * K-VX: the reaper's export of a not-whole thread's volume claim, then its delete. A faulted read
 * of the export (the claim presence, the pod's phase) must end in a kept claim, never a delete.
 */
const volumeExportOf =
    (drained: boolean): Build<K8sRequest> =>
    async (tap, alias) => {
        const root = randomUUID();
        alias(root, 'root');
        const claim = `factory-task-${root}-1`;
        const claims = `${API}/persistentvolumeclaims`;
        const labels = { 'factory.task-root': root, 'factory.task-board': boardIdentity(CONFIG) };
        const reply = (body: unknown): K8sResponse => ({ status: 200, body: JSON.stringify(body) });
        const request: K8sRequest = async (method, path, body) => {
            const bare = path.split('?')[0]!;
            if (method === 'POST' && bare === secretsPath(NS)) {
                alias(
                    String(
                        (body as { metadata: { labels: Record<string, string> } }).metadata.labels[
                            'factory.volume-export-run'
                        ]
                    ),
                    'run'
                );
                return { status: 201, body: '{}' };
            }
            if (method === 'GET' && bare === claims) {
                return reply({
                    items: [{ metadata: { name: claim, uid: 'claim-uid', resourceVersion: '7', labels } }],
                });
            }
            if (method === 'GET' && bare === `${claims}/${claim}`) return reply({ metadata: { name: claim } });
            if (method === 'GET' && bare === jobsPath(NS)) return reply({ items: [] });
            if (method === 'GET' && bare.startsWith(`${jobsPath(NS)}/`)) {
                return reply({ metadata: { uid: 'pod-uid' }, status: { succeeded: 1 } });
            }
            if (method === 'POST' && bare === jobsPath(NS))
                return { status: 201, body: '{"metadata":{"uid":"pod-uid"}}' };
            if (method === 'DELETE') return { status: 200, body: '{}' };
            throw new Error(`the API server fake has no answer for ${method} ${path}`);
        };
        const reaper = createReaper({
            board: {
                leases: async () => [
                    {
                        id: root,
                        status: 'succeeded' as const,
                        leaseToken: null,
                        thread: {
                            live: false,
                            lastFinalizedAt: '2020-01-01T00:00:00.000Z',
                            artifactsComplete: false,
                            checkpoint: 'complete' as const,
                            checkpointFinalizedAt: '2020-01-01T00:00:00.000Z',
                            lastJobId: root,
                            lastClaimSeq: 1,
                        },
                    },
                ],
            },
            arm: createKubernetesReaper({
                config: CONFIG,
                request: tap(request),
                sleep: async () => {},
                exporting: {
                    open: async () => ({
                        url: 'http://driver:1/',
                        token: 't',
                        proof: () => (drained ? { drained: true } : { drained: false, why: 'a chunk was refused' }),
                        close: () => {},
                    }),
                    drainMs: 4_000,
                },
            }),
            intervalMs: 0,
            graceMs: 0,
            volumePolicy: { ttlMs: 1, boundMs: 2 },
            log: () => {},
        });
        return async () => {
            await reaper.sweep();
            return [];
        };
    };

const EXPORT_JOB = `DELETE ${jobsPath(NS)}/factory-export-<root>`;
const SECRET_POST = `POST ${secretsPath(NS)}`;
const SECRET_DELETE = `DELETE ${secretsPath(NS)}/factory-job-export-<run>-env`;

scenario(
    'the reaper exporting a not-whole thread’s claim that the relay did not prove drained (K-VX)',
    volumeExportOf(false),
    { writes: [`POST ${jobsPath(NS)}`, SECRET_POST, EXPORT_JOB, SECRET_DELETE] },
    {}
);

scenario(
    'the reaper exporting a not-whole thread’s claim before its delete (K-VX2)',
    volumeExportOf(true),
    {
        writes: [
            `POST ${jobsPath(NS)}`,
            SECRET_POST,
            EXPORT_JOB,
            SECRET_DELETE,
            `DELETE ${API}/persistentvolumeclaims/factory-task-<root>-1`,
        ],
    },
    {}
);

/** A hard kill that did not happen leaves a line an operator can read, and never the attempt's lease token. */
describe('what the kubernetes hard kill reports', () => {
    type Answer = (path: string) => { status: number; body: string };
    async function kill(answer: Answer, act: 'kill' | 'releaseFence' = 'kill') {
        const job = freshJob();
        const logs: string[] = [];
        const runner = createKubernetesRunner(
            CONFIG,
            async (_method, path) => answer(path),
            async () => {},
            { steps: quietSteps(), log: (line) => logs.push(line) }
        );
        await runner[act]?.(job);
        return { job, logs };
    }

    it('says so when the end of the group could not be confirmed', async () => {
        const { job, logs } = await kill(() => ({ status: 500, body: '{}' }));
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain(`job ${job.id}`);
        expect(logs[0]).toContain('could not confirm that the runner ended');
        expect(logs[0]).not.toContain(job.leaseToken);
    });

    const gone = (path: string) =>
        path.includes('labelSelector')
            ? { status: 200, body: JSON.stringify({ kind: 'List', metadata: {}, items: [] }) }
            : { status: 404, body: '{}' };

    it('is quiet when the group is already gone', async () => {
        expect((await kill(gone)).logs).toEqual([]);
    });

    it.each(['kill', 'releaseFence'] as const)(
        'names the checkout claim when only the claim could not be read (%s)',
        async (act) => {
            const claimUnread: Answer = (path) =>
                path.includes('/configmaps/') ? { status: 500, body: '{}' } : gone(path);
            const { logs } = await kill(claimUnread, act);
            expect(logs).toHaveLength(1);
            expect(logs[0]).toContain('could not give the checkout claim back');
        }
    );
});
