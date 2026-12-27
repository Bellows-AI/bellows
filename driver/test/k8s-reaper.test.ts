import { describe, expect, it } from 'vitest';
import type { Board, BoardJob } from '../src/board/board.js';
import { loadDriverConfig } from '../src/config.js';
import { HOLDER_LABEL, JOB_LABEL, LEASE_LABEL } from '../src/labels.js';
import { configmapsPath, podsPath, secretsPath } from '../src/k8s/k8s-auxspec.js';
import { jobsPath, runnerJobName, secretName } from '../src/k8s/k8s-podspec.js';
import { createKubernetesReaper } from '../src/k8s/k8s-reaper.js';
import { holderPodsPath } from '../src/k8s/k8s-teardown.js';
import { ensureTaskVolume, taskVolumesPath } from '../src/k8s/k8s-task-volume.js';
import {
    TASK_BOARD_LABEL,
    TASK_ROOT_LABEL,
    TASK_UNSCHEDULABLE_LABEL,
    boardIdentity,
    taskVolumeName,
    taskVolumeSpec,
} from '../src/task-volume.js';
import type { K8sDeps, K8sMethod, K8sRequest, K8sResponse } from '../src/k8s/k8s-transport.js';
import { createReaper, type OrphanGroup } from '../src/reaper.js';
import { AGENT_CONTAINER, SUPERVISOR_CONTAINER } from '../src/supervisor-contract.js';

/**
 * The kubernetes reaper arm, offline: the request function is injected (the way every k8s suite
 * here does it), so the test is a router over (method, path) that records what the arm asked the
 * API server for. No cluster, no RBAC, no kubelet.
 */

const JOB = '11111111-1111-4111-8111-111111111111';
const LEASE = '22222222-2222-4222-8222-222222222222';
const NAMESPACE = 'factory';

interface Recorded {
    method: K8sMethod;
    path: string;
    body?: unknown;
}

/** A router that answers each (method, path) from a table and records every call. */
const router = (
    answers: readonly (readonly [K8sMethod, string, K8sResponse])[],
    // A status every unlisted GET answers, so a test can model a 500 without listing every path.
    fallbackStatus = 404
): { request: K8sRequest; calls: Recorded[] } => {
    const calls: Recorded[] = [];
    return {
        calls,
        request: async (method, path, body) => {
            calls.push({ method, path, body });
            const hit = answers.find(([m, p]) => m === method && p === path);
            if (hit) return hit[2];
            // An unlisted collection answers an empty list under the default fallback: a collection
            // 404 is inconclusive, so a test that means "nothing there" must say so.
            if (method === 'GET' && path.includes('?') && fallbackStatus === 404) {
                return { status: 200, body: JSON.stringify({ items: [] }) };
            }
            return { status: fallbackStatus, body: '' };
        },
    };
};

/** A leftover aux Job of one attempt (a readout), as the job+lease selector lists it. */
const auxJob = (name: string, jobId: string, lease: string, created: string) => ({
    metadata: {
        name,
        uid: `uid-${name}`,
        labels: { [JOB_LABEL]: jobId, [LEASE_LABEL]: lease },
        creationTimestamp: created,
    },
});

const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: NAMESPACE });

const LIST_JOBS = `${jobsPath(NAMESPACE)}?labelSelector=${encodeURIComponent('factory.job,factory.lease')}`;

const deleteCalls = (calls: readonly Recorded[]) =>
    calls.filter((call) => call.method === 'DELETE').map((call) => call.path);

const AUX = 'factory-ocread-0123456789abcdef';
const group = (overrides: Partial<OrphanGroup> = {}): OrphanGroup => ({
    jobId: JOB,
    leaseToken: LEASE,
    createdAtMs: 0,
    objects: [{ kind: 'job', name: AUX }],
    ...overrides,
});
const AUX_DELETE = `${jobsPath(NAMESPACE)}/${AUX}?propagationPolicy=Foreground`;

describe('the kubernetes reaper arm: scan', () => {
    // A declared service is a sidecar of its attempt's pod: it goes with its Job, so
    // the arm lists Jobs alone — no service pod, no headless Service.
    it('lists the attempt Jobs, and nothing else', async () => {
        const { request, calls } = router([]);
        const arm = createKubernetesReaper({ config, request });

        await arm.scan();

        expect(calls).toEqual([{ method: 'GET', path: LIST_JOBS }]);
    });

    it('scopes the selector to this release when one is configured', async () => {
        const scoped = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: NAMESPACE, K8S_RELEASE: 'factory' });
        const { request, calls } = router([]);
        await createKubernetesReaper({ config: scoped, request }).scan();
        // The release term is load-bearing: two releases sharing a namespace against different
        // boards must never reap each other's Jobs as "unknown jobs".
        expect(calls.map((call) => call.path)).toEqual([
            `${jobsPath(NAMESPACE)}?labelSelector=${encodeURIComponent(
                'factory.job,factory.lease,app.kubernetes.io/instance=factory'
            )}`,
        ]);
    });

    it('groups by job and lease, keeping the oldest creationTimestamp of the group', async () => {
        const jobs = JSON.stringify({
            items: [
                auxJob('factory-ocread-new', JOB, LEASE, '2026-09-02T00:00:00Z'),
                auxJob('factory-cturns-old', JOB, LEASE, '2026-09-01T00:00:00Z'),
            ],
        });
        const { request } = router([['GET', LIST_JOBS, { status: 200, body: jobs }]]);

        expect(await createKubernetesReaper({ config, request }).scan()).toEqual([
            {
                jobId: JOB,
                leaseToken: LEASE,
                // The OLDEST creationTimestamp — the grace window is measured from the moment
                // the attempt's objects began to exist, not from the youngest of them.
                createdAtMs: Date.parse('2026-09-01T00:00:00Z'),
                objects: [
                    { kind: 'job', name: 'factory-ocread-new', uid: 'uid-factory-ocread-new' },
                    { kind: 'job', name: 'factory-cturns-old', uid: 'uid-factory-cturns-old' },
                ],
            },
        ]);
    });

    it('dates a row by an RFC3339 timestamp with a fraction and an offset', async () => {
        const items = [auxJob('p', JOB, LEASE, '2026-09-01T02:00:00.5+02:00')];
        const { request } = router([['GET', LIST_JOBS, { status: 200, body: JSON.stringify({ items }) }]]);
        const groups = (await createKubernetesReaper({ config, request }).scan())!;
        expect(groups.map((g) => g.createdAtMs)).toEqual([Date.parse('2026-09-01T00:00:00.500Z')]);
    });

    it('skips rows missing either label', async () => {
        const jobs = JSON.stringify({
            items: [
                auxJob('good', JOB, LEASE, '2026-09-01T00:00:00Z'),
                // Unlabelled junk never becomes somebody's orphan.
                { metadata: { name: 'junk', uid: 'uid-junk' } },
                { metadata: { name: 'half', uid: 'uid-half', labels: { [JOB_LABEL]: JOB } } },
            ],
        });
        const { request } = router([['GET', LIST_JOBS, { status: 200, body: jobs }]]);

        expect(await createKubernetesReaper({ config, request }).scan()).toEqual([
            {
                jobId: JOB,
                leaseToken: LEASE,
                createdAtMs: Date.parse('2026-09-01T00:00:00Z'),
                objects: [{ kind: 'job', name: 'good', uid: 'uid-good' }],
            },
        ]);
    });

    it.each([
        [
            'an in-scope Job with no creationTimestamp',
            { metadata: { name: 'x', labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE } } },
        ],
        ['an in-scope Job with an unparsable creationTimestamp', auxJob('x', JOB, LEASE, 'not-a-date')],
        // null is an unset time on a pod, and an in-scope Job with no date is no group to age.
        ['an in-scope Job with a null creationTimestamp', auxJob('x', JOB, LEASE, null as unknown as string)],
        ['an in-scope Job dated "0"', auxJob('x', JOB, LEASE, '0')],
        ['an in-scope Job dated on a day the calendar lacks', auxJob('x', JOB, LEASE, '2026-02-31T00:00:00Z')],
        ['an in-scope Job dated with no time', auxJob('x', JOB, LEASE, '2026-09-01')],
        ['an in-scope Job dated in docker’s spelling', auxJob('x', JOB, LEASE, '2026-09-01 00:00:00 +0000 UTC')],
        ['an item no one named', { metadata: { labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE } } }],
        ['an empty item', {}],
        ['an item named by a number', { metadata: { name: 5 } }],
        [
            'an item with no uid',
            {
                metadata: {
                    name: 'x',
                    labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE },
                    creationTimestamp: '2026-09-01T00:00:00Z',
                },
            },
        ],
        [
            'an item with an empty uid',
            {
                metadata: {
                    name: 'x',
                    uid: '',
                    labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE },
                    creationTimestamp: '2026-09-01T00:00:00Z',
                },
            },
        ],
        // #869 round 2: a job, lease or holder label that is present but no uuid would become the attempt identity.
        ['an in-scope Job whose lease label is no lease', auxJob('x', JOB, 'corrupt', '2026-09-01T00:00:00Z')],
        ['an in-scope Job whose lease label is empty', auxJob('x', JOB, '', '2026-09-01T00:00:00Z')],
        ['an in-scope Job whose job label is no job id', auxJob('x', 'corrupt', LEASE, '2026-09-01T00:00:00Z')],
        [
            'a Job whose holder label is no lease',
            {
                metadata: {
                    name: 'x',
                    uid: 'uid-x',
                    labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE, 'factory.holder': 'corrupt' },
                    creationTimestamp: '2026-09-01T00:00:00Z',
                },
            },
        ],
    ])('answers nothing when a listed row is malformed — %s', async (_name, row) => {
        // A row that cannot be dated or named proves nothing about the rest: a group dated from the
        // other rows could read as out of its grace.
        const items = [auxJob('good', JOB, LEASE, '2026-09-01T00:00:00Z'), row];
        const { request } = router([['GET', LIST_JOBS, { status: 200, body: JSON.stringify({ items }) }]]);
        await expect(createKubernetesReaper({ config, request }).scan()).resolves.toBeNull();
    });

    // #869 round 2: a Job named as a runner whose spec is unreadable cannot be said to run no agent.
    it.each([
        ['no spec', undefined],
        ['a spec with no pod template', {}],
        ['a container with no name', { template: { spec: { containers: [{}] } } }],
        ['a suspend that is no boolean', { suspend: 'yes', template: { spec: { containers: [{ name: 'agent' }] } } }],
    ])('answers nothing when a listed runner Job has %s', async (_name, spec) => {
        const runnerJob = {
            metadata: {
                name: runnerJobName({ id: JOB, leaseToken: LEASE } as BoardJob),
                uid: 'uid-runner',
                labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE },
                creationTimestamp: '2026-09-01T00:00:00Z',
            },
            ...(spec === undefined ? {} : { spec }),
            status: { succeeded: 1 },
        };
        const { request } = router([['GET', LIST_JOBS, { status: 200, body: JSON.stringify({ items: [runnerJob] }) }]]);
        await expect(createKubernetesReaper({ config, request }).scan()).resolves.toBeNull();
    });

    it('answers nothing when the Jobs cannot be read — inconclusive reaps nothing', async () => {
        const refused = router([['GET', LIST_JOBS, { status: 403, body: '{}' }]]);
        await expect(createKubernetesReaper({ config, request: refused.request }).scan()).resolves.toBeNull();

        const throwing: K8sRequest = async () => {
            throw new Error('connection reset');
        };
        await expect(createKubernetesReaper({ config, request: throwing }).scan()).resolves.toBeNull();
    });
});

describe('the kubernetes reaper arm: reap', () => {
    it('deletes each listed Job by name with Foreground propagation', async () => {
        const { request, calls } = router([['DELETE', AUX_DELETE, { status: 200, body: '' }]]);
        const removed = await createKubernetesReaper({ config, request }).reap(group(), 'gone');

        expect(removed).toEqual([`job ${AUX}`]);
        // The checkout claim is pinned in full below — here the read answers nothing (this router
        // models a claim that was already released), so nothing is deleted on a maybe.
        expect(deleteCalls(calls).filter((path) => !path.startsWith(secretsPath(NAMESPACE)))).toEqual([AUX_DELETE]);
    });

    it('reads 404 as the object already gone, and an unconditioned 409 as a failed delete', async () => {
        const gone = router([['DELETE', AUX_DELETE, { status: 404, body: '' }]]);
        expect(await createKubernetesReaper({ config, request: gone.request }).reap(group(), 'gone')).toEqual([]);
        const conflict = router([['DELETE', AUX_DELETE, { status: 409, body: '' }]]);
        expect(await createKubernetesReaper({ config, request: conflict.request }).reap(group(), 'gone')).toMatchObject(
            {
                inconclusive: expect.any(String),
            }
        );
    });

    it('deletes the attempt-scoped env Secret by its derived name, and answers it to the log', async () => {
        const runnerSecret = `${secretsPath(NAMESPACE)}/${secretName({ id: JOB, leaseToken: LEASE } as unknown as BoardJob)}`;
        const { request, calls } = router([
            ['DELETE', AUX_DELETE, { status: 200, body: '' }],
            ['DELETE', runnerSecret, { status: 200, body: '' }],
        ]);

        const removed = await createKubernetesReaper({ config, request }).reap(group(), 'gone');

        const secrets = deleteCalls(calls).filter((path) => path.startsWith(secretsPath(NAMESPACE)));
        // The attempt's one Secret (the gates hold none of their own).
        expect(secrets).toEqual([runnerSecret]);
        // A 2xx Secret delete is a removal like any other.
        expect(removed).toContain(`secret ${runnerSecret.split('/').pop()}`);
    });

    it('deletes the checkout claim only when the job is gone, by uid precondition, never while a replacement lives', async () => {
        const claimPath = `${configmapsPath(NAMESPACE)}/factory-job-${JOB}-claim`;
        const { request, calls } = router([
            // The read the precondition is built from — the fence's own release shape, holder and all.
            [
                'GET',
                claimPath,
                { status: 200, body: JSON.stringify({ metadata: { uid: 'claim-uid-1' }, data: { holder: LEASE } }) },
            ],
            ['DELETE', claimPath, { status: 200, body: '' }],
        ]);

        await createKubernetesReaper({ config, request }).reap(group(), 'gone');
        // The one way a claim goes: its holder's groups confirmed ended, then the delete.
        expect(deleteCalls(calls)).toContainEqual(claimPath);
        // The delete can only ever reach the exact incarnation this call read.
        const claimDelete = calls.find((call) => call.method === 'DELETE' && call.path === claimPath);
        expect(claimDelete?.body).toEqual({
            apiVersion: 'v1',
            kind: 'DeleteOptions',
            preconditions: { uid: 'claim-uid-1' },
        });

        const superseded = router([], 404);
        await createKubernetesReaper({ config, request: superseded.request }).reap(group(), 'superseded');
        // A live replacement attempt holds the claim; the reaper must never touch it.
        expect(deleteCalls(superseded.calls).some((path) => path.startsWith(configmapsPath(NAMESPACE)))).toBe(false);
    });

    it('defers the claim when the read cannot identify an incarnation — never a delete on a maybe', async () => {
        const claimPath = `${configmapsPath(NAMESPACE)}/factory-job-${JOB}-claim`;
        const { request, calls } = router([
            // 2xx but no uid: garbage is never proof of anything, and an UNCONDITIONED delete
            // could reach a newer claim. Nothing is deleted; the next round reads again.
            ['GET', claimPath, { status: 200, body: JSON.stringify({ metadata: {} }) }],
        ]);

        await createKubernetesReaper({ config, request }).reap(group(), 'gone');

        expect(deleteCalls(calls).some((path) => path.startsWith(configmapsPath(NAMESPACE)))).toBe(false);
    });

    it('deletes the derived Secret BEFORE the Job, and stops the round when it fails', async () => {
        // Once the listed Job is gone, no next scan can rediscover the (job, lease) pair to
        // re-derive this name — a Secret the Job never owned has nothing to collect it. So a failed
        // Secret delete must hold the Job back: here the Secret answers 500, and nothing but it
        // may be deleted all round.
        const secret = `${secretsPath(NAMESPACE)}/${secretName({ id: JOB, leaseToken: LEASE } as unknown as BoardJob)}`;
        const { request, calls } = router([['DELETE', secret, { status: 500, body: '' }]]);

        expect(await createKubernetesReaper({ config, request }).reap(group(), 'gone')).toEqual({
            removed: [],
            inconclusive: expect.stringContaining('Secret'),
        });
        expect(deleteCalls(calls)).toEqual([secret]);
    });

    it('deletes the Secret ahead of the Job, and a 404 Secret does not block the teardown', async () => {
        const secret = `${secretsPath(NAMESPACE)}/${secretName({ id: JOB, leaseToken: LEASE } as unknown as BoardJob)}`;
        const { request, calls } = router([
            ['DELETE', secret, { status: 404, body: '' }],
            ['DELETE', AUX_DELETE, { status: 200, body: '' }],
        ]);

        const removed = await createKubernetesReaper({ config, request }).reap(group(), 'gone');

        // Ordering is the point: the Secret delete is the FIRST call, before the Job — and an
        // already-gone Secret never holds the round back.
        expect(deleteCalls(calls)[0]).toBe(secret);
        expect(removed).toEqual([`job ${AUX}`]);
    });

    it('answers what it removed without throwing on any single delete failure', async () => {
        const failing: K8sRequest = async (method) => {
            if (method === 'DELETE') throw new Error('connection reset');
            return { status: 200, body: JSON.stringify({ items: [] }) };
        };
        expect(await createKubernetesReaper({ config, request: failing }).reap(group(), 'gone')).toMatchObject({
            removed: [],
            inconclusive: expect.any(String),
        });
    });
});

// Issue #792: a runner that finished after its driver died is the next claim's to read. Superseded
// is no reason to delete it — only a job that can never be claimed again (gone) is.
describe('the kubernetes reaper arm: an unread finished runner', () => {
    const runnerJob = runnerJobName({ id: JOB, leaseToken: LEASE } as BoardJob);
    const finishedRunner = {
        metadata: {
            name: runnerJob,
            uid: 'uid-1',
            labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE },
            creationTimestamp: '2026-10-01T00:00:00Z',
        },
        // A Job that ran an agent: a supervisor-only group's is no run to adopt.
        spec: { template: { spec: { containers: [{ name: 'supervisor' }, { name: 'agent' }] } } },
        status: { succeeded: 1 },
    };
    const lists = (jobs: unknown[]): readonly (readonly [K8sMethod, string, K8sResponse])[] => [
        ['GET', LIST_JOBS, { status: 200, body: JSON.stringify({ items: jobs }) }],
    ];

    it('marks a finished runner Job unread on the scan, and a running one not', async () => {
        const running = { ...finishedRunner, status: { active: 1 } };
        const arm = createKubernetesReaper({ config, request: router(lists([finishedRunner])).request });
        expect((await arm.scan())![0]!.objects).toEqual([
            { kind: 'job', name: runnerJob, uid: 'uid-1', unread: true, runner: true },
        ]);

        const live = createKubernetesReaper({ config, request: router(lists([running])).request });
        expect((await live.scan())![0]!.objects).toEqual([
            { kind: 'job', name: runnerJob, uid: 'uid-1', runner: true },
        ]);
    });

    // A supervisor-only group's Job (an agentless node, the group an adoption made) ran no agent:
    // no run to adopt, so nothing to spare.
    it('never marks a finished supervisor-only Job unread', async () => {
        const supervisorOnly = {
            ...finishedRunner,
            spec: { template: { spec: { containers: [{ name: 'supervisor' }] } } },
        };
        const arm = createKubernetesReaper({ config, request: router(lists([supervisorOnly])).request });
        expect((await arm.scan())![0]!.objects).toEqual([{ kind: 'job', name: runnerJob, uid: 'uid-1', runner: true }]);
    });

    it('never deletes an unread finished runner of a job that is still live', async () => {
        const { request, calls } = router(lists([finishedRunner]));
        const arm = createKubernetesReaper({ config, request });
        const reaper = createReaper({
            board: { leases: async () => [{ id: JOB, status: 'queued', leaseToken: null }] },
            arm,
            intervalMs: 0,
            graceMs: 0,
            log: () => {},
        });

        await reaper.sweep();

        expect(deleteCalls(calls)).toEqual([]);
    });

    it('reaps it once the job can never be claimed again', async () => {
        const { request, calls } = router(lists([finishedRunner]));
        const arm = createKubernetesReaper({ config, request });

        await arm.reap({ ...group(), objects: [{ kind: 'job', name: runnerJob, unread: true }] }, 'gone');

        expect(deleteCalls(calls)).toContain(`${jobsPath(NAMESPACE)}/${runnerJob}?propagationPolicy=Foreground`);
    });
});

describe('paused runner recovery after a driver restart', () => {
    const name = 'factory-runner-orphan';
    const jobPath = `${jobsPath(NAMESPACE)}/${name}?propagationPolicy=Foreground`;
    const pausedJob = {
        metadata: {
            name,
            uid: 'uid-1',
            labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE },
            creationTimestamp: '2026-09-01T00:00:00Z',
            annotations: { 'bellows.ai/paused-deadline': JSON.stringify({ deadline: 60, at: 1 }) },
        },
        spec: { activeDeadlineSeconds: null },
    };
    const lists: readonly (readonly [K8sMethod, string, K8sResponse])[] = [
        ['GET', LIST_JOBS, { status: 200, body: JSON.stringify({ items: [pausedJob] }) }],
    ];

    it.each(['gone', 'superseded', 'unclaimed', 'live', 'unreachable'] as const)(
        'reaps a paused Job only when the board condemns its lease: %s',
        async (state) => {
            const { request, calls } = router([...lists, ['DELETE', jobPath, { status: 200, body: '' }]]);
            const reaper = createReaper({
                arm: createKubernetesReaper({ config, request }),
                board: {
                    leases: async () =>
                        state === 'unreachable'
                            ? null
                            : state === 'gone'
                              ? []
                              : [
                                    {
                                        id: JOB,
                                        status: 'running',
                                        leaseToken: state === 'live' ? LEASE : state === 'unclaimed' ? null : JOB,
                                    },
                                ],
                },
                intervalMs: 1000,
                graceMs: 0,
                log: () => {},
            });
            await reaper.sweep();
            if (state === 'live' || state === 'unreachable') {
                expect(deleteCalls(calls)).toEqual([]);
            } else {
                expect(deleteCalls(calls)).toContain(jobPath);
                expect(deleteCalls(calls).filter((path) => path.startsWith(jobsPath(NAMESPACE)))).toEqual([jobPath]);
            }
        }
    );

    it('rediscovers a paused Job when deletion fails and retries next sweep', async () => {
        const base = router(lists);
        let attempts = 0;
        const request: K8sRequest = async (method, path, body) => {
            if (method === 'DELETE' && path === jobPath) {
                attempts += 1;
                return { status: attempts === 1 ? 500 : 200, body: '' };
            }
            return base.request(method, path, body);
        };
        const reaper = createReaper({
            arm: createKubernetesReaper({ config, request }),
            board: { leases: async () => [] },
            intervalMs: 1000,
            graceMs: 0,
            log: () => {},
        });
        await reaper.sweep();
        await reaper.sweep();
        expect(attempts).toBe(2);
    });
});

/*
 * Issue #821: a runner Job its driver suspended because the teardown could not be confirmed is no
 * run for the next claim to adopt — the reaper takes it, its derived Secrets first, a refused one
 * stopping the round with the Job still listed. And the checkout claim goes the one way a claim
 * ever goes: only once every group its holder can have left is confirmed gone.
 */
describe('the kubernetes reaper arm: suspended runners and confirmed claims (#821)', () => {
    const pair = { id: JOB, leaseToken: LEASE } as BoardJob;
    const runnerJob = runnerJobName(pair);
    const claimPath = `${configmapsPath(NAMESPACE)}/factory-job-${JOB}-claim`;
    const suspendedRunner = {
        metadata: {
            name: runnerJob,
            uid: 'uid-1',
            labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE },
            creationTimestamp: '2026-10-01T00:00:00Z',
        },
        // A runner Job as the apiserver holds it: its pod template names the supervisor and the agent.
        spec: {
            suspend: true,
            template: { spec: { containers: [{ name: SUPERVISOR_CONTAINER }, { name: AGENT_CONTAINER }] } },
        },
        status: { failed: 1 },
    };
    const lists = (jobs: unknown[]): readonly (readonly [K8sMethod, string, K8sResponse])[] => [
        ['GET', LIST_JOBS, { status: 200, body: JSON.stringify({ items: jobs }) }],
    ];
    const claimRead: readonly [K8sMethod, string, K8sResponse] = [
        'GET',
        claimPath,
        { status: 200, body: JSON.stringify({ metadata: { uid: 'claim-uid-1' }, data: { holder: LEASE } }) },
    ];
    const secrets = [secretName(pair)].map((name) => `${secretsPath(NAMESPACE)}/${name}`);
    const sweep = (request: K8sRequest) =>
        createReaper({
            // The job is terminal: a live job's runner Job is its next claim's fence's.
            board: { leases: async () => [{ id: JOB, status: 'failed', leaseToken: null }] },
            arm: createKubernetesReaper({ config, request, sleep: async () => {} }),
            intervalMs: 0,
            graceMs: 0,
            log: () => {},
        }).sweep();

    it('never marks a suspended runner Job unread', async () => {
        const arm = createKubernetesReaper({ config, request: router(lists([suspendedRunner])).request });
        expect((await arm.scan())![0]!.objects).toEqual([{ kind: 'job', name: runnerJob, uid: 'uid-1', runner: true }]);
    });

    it('reaps a suspended runner of a terminal job Secret first, then the Job', async () => {
        const { request, calls } = router([
            ...lists([suspendedRunner]),
            ...secrets.map((path) => ['DELETE', path, { status: 200, body: '' }] as const),
        ]);
        await sweep(request);
        expect(deleteCalls(calls)).toEqual([
            ...secrets,
            `${jobsPath(NAMESPACE)}/${runnerJob}?propagationPolicy=Foreground`,
        ]);
    });

    it('stops the round at a refused Secret delete, the suspended Job still listed', async () => {
        const { request, calls } = router([
            ...lists([suspendedRunner]),
            ['DELETE', secrets[0]!, { status: 500, body: '' }],
        ]);
        await sweep(request);
        expect(deleteCalls(calls)).toEqual(secrets);
    });

    const reapGone = async (extra: readonly (readonly [K8sMethod, string, K8sResponse])[]) => {
        const { request, calls } = router([...extra, claimRead, ['DELETE', claimPath, { status: 200, body: '' }]]);
        const arm = createKubernetesReaper({ config, request, sleep: async () => {} });
        await arm.reap({ ...group(), objects: [{ kind: 'job', name: runnerJob }] }, 'gone');
        // Any delete of the claim, whatever its query: none may be issued on an unconfirmed end.
        return deleteCalls(calls).some((path) => path === claimPath || path.startsWith(`${claimPath}?`));
    };

    it('deletes a gone job’s claim once its holder’s groups are confirmed gone', async () => {
        expect(await reapGone([])).toBe(true);
    });

    it('keeps the claim when the Job delete of the round failed', async () => {
        expect(
            await reapGone([
                [
                    'DELETE',
                    `${jobsPath(NAMESPACE)}/${runnerJob}?propagationPolicy=Foreground`,
                    { status: 500, body: '' },
                ],
            ])
        ).toBe(false);
    });

    it('keeps the claim while the Job deletion is still pending through the bound', async () => {
        expect(
            await reapGone([
                ['GET', `${jobsPath(NAMESPACE)}/${runnerJob}`, { status: 200, body: JSON.stringify({ status: {} }) }],
            ])
        ).toBe(false);
    });

    it('keeps the claim while a writer pod of the holder is still listed', async () => {
        const writers = `${podsPath(NAMESPACE)}?labelSelector=${encodeURIComponent(`${JOB_LABEL}=${JOB},${LEASE_LABEL}=${LEASE}`)}`;
        expect(
            await reapGone([
                ['GET', writers, { status: 200, body: JSON.stringify({ items: [{ metadata: { name: 'gate' } }] }) }],
            ])
        ).toBe(false);
    });
});

/*
 * Issue #821 review, round 3: the claim a reaped group's job holds may already be a replacement's
 * — the task reopened after the board answered terminal. The reaper acts only for the condemned
 * attempt: a claim whose holder is neither its lease nor the reclaim token derived from it is left
 * alone, and nothing of that holder is deleted.
 */
describe('the kubernetes reaper arm: only the condemned attempt’s claim (#821)', () => {
    const OTHER = '99999999-9999-4999-8999-999999999999';
    const claimPath = `${configmapsPath(NAMESPACE)}/factory-job-${JOB}-claim`;
    const reapWithHolder = async (holder: string) => {
        const { request, calls } = router([
            [
                'GET',
                claimPath,
                { status: 200, body: JSON.stringify({ metadata: { uid: 'claim-uid-9' }, data: { holder } }) },
            ],
            ['DELETE', claimPath, { status: 200, body: '' }],
        ]);
        await createKubernetesReaper({ config, request, sleep: async () => {} }).reap(group(), 'gone');
        return deleteCalls(calls);
    };

    it("deletes nothing of a replacement holder's, and not its claim", async () => {
        const deletes = await reapWithHolder(OTHER);
        const other = { id: JOB, leaseToken: OTHER } as BoardJob;
        expect(deletes.some((path) => path.includes(OTHER) || path.includes(runnerJobName(other)))).toBe(false);
        expect(deletes.some((path) => path.includes(secretName(other)))).toBe(false);
        expect(deletes.some((path) => path.startsWith(claimPath))).toBe(false);
    });

    it("still reaps the condemned attempt's own claim", async () => {
        expect((await reapWithHolder(LEASE)).some((path) => path === claimPath)).toBe(true);
    });
});

describe('the kubernetes reaper arm: a live job’s runner Job is the fence’s (#821)', () => {
    const runnerJob = runnerJobName({ id: JOB, leaseToken: LEASE } as BoardJob);
    const running = {
        metadata: {
            name: runnerJob,
            uid: 'uid-1',
            labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE },
            creationTimestamp: '2026-10-01T00:00:00Z',
        },
        spec: { template: { spec: { containers: [{ name: 'supervisor' }, { name: 'agent' }] } } },
        status: { active: 1 },
    };
    const lists: readonly (readonly [K8sMethod, string, K8sResponse])[] = [
        ['GET', LIST_JOBS, { status: 200, body: JSON.stringify({ items: [running] }) }],
    ];
    const sweep = async (lease: { leaseToken: string | null; status: string }) => {
        const { request, calls } = router(lists);
        await createReaper({
            board: { leases: async () => [{ id: JOB, ...lease }] as never },
            arm: createKubernetesReaper({ config, request, sleep: async () => {} }),
            intervalMs: 0,
            graceMs: 0,
            log: () => {},
        }).sweep();
        return deleteCalls(calls);
    };

    it('deletes nothing of a superseded attempt’s runner while the job lives, even one listed running', async () => {
        expect(await sweep({ leaseToken: '99999999-9999-4999-8999-999999999999', status: 'running' })).toEqual([]);
    });

    it('reaps it, Secrets first, once the job is terminal', async () => {
        const deletes = await sweep({ leaseToken: null, status: 'failed' });
        expect(
            deletes.at(-1)?.startsWith(`${jobsPath(NAMESPACE)}/${runnerJob}?`) ||
                deletes.includes(`${jobsPath(NAMESPACE)}/${runnerJob}?propagationPolicy=Foreground`)
        ).toBe(true);
        expect(deletes.findIndex((path) => path.startsWith(secretsPath(NAMESPACE)))).toBe(0);
    });
});

/*
 * Issue #821 review, round 6: the reaper deletes the incarnation it listed, by uid, and never a
 * reclaim group's derived-name Secret by name — the Job owns it, and goes by uid.
 */
describe('the kubernetes reaper arm: listed incarnations only (#821)', () => {
    it('deletes a listed Job by the uid it was listed with', async () => {
        const { request, calls } = router([]);
        await createKubernetesReaper({ config, request, sleep: async () => {} }).reap(
            { ...group(), objects: [{ kind: 'job', name: 'factory-gate-x', uid: 'listed-uid' }] },
            'gone'
        );
        expect(
            calls.find(
                (call) => call.method === 'DELETE' && call.path.startsWith(`${jobsPath(NAMESPACE)}/factory-gate-x?`)
            )?.body
        ).toEqual({
            apiVersion: 'v1',
            kind: 'DeleteOptions',
            preconditions: { uid: 'listed-uid' },
        });
    });

    // A reclaim group's names are its invocation's own (random lease): its Secrets go first, like any attempt's.
    it('deletes a reclaim group’s Secrets before its Job, by the names its own lease derives', async () => {
        const { request, calls } = router([]);
        await createKubernetesReaper({ config, request, sleep: async () => {} }).reap(
            { ...group(), objects: [{ kind: 'job', name: 'factory-reclaim-0123456789abcdef', uid: 'listed-uid' }] },
            'gone'
        );
        const deletes = deleteCalls(calls);
        const jobAt = deletes.findIndex((path) => path.includes('factory-reclaim-0123456789abcdef'));
        expect(deletes.findIndex((path) => path.startsWith(secretsPath(NAMESPACE)))).toBe(0);
        expect(jobAt).toBeGreaterThan(0);
    });
});

describe('the kubernetes reaper arm: a 409 on a listed uid is no removal (#821)', () => {
    it('keeps the claim when a listed object answers its uid precondition with 409', async () => {
        const claimPath = `${configmapsPath(NAMESPACE)}/factory-job-${JOB}-claim`;
        const runnerJob = runnerJobName({ id: JOB, leaseToken: LEASE } as BoardJob);
        const { request, calls } = router([
            ['DELETE', `${jobsPath(NAMESPACE)}/${runnerJob}?propagationPolicy=Foreground`, { status: 409, body: '' }],
            [
                'GET',
                claimPath,
                { status: 200, body: JSON.stringify({ metadata: { uid: 'claim-uid-1' }, data: { holder: LEASE } }) },
            ],
            ['DELETE', claimPath, { status: 200, body: '' }],
        ]);
        await createKubernetesReaper({ config, request, sleep: async () => {} }).reap(
            { ...group(), objects: [{ kind: 'job', name: runnerJob, uid: 'listed-uid' }] },
            'gone'
        );
        expect(deleteCalls(calls).some((path) => path.startsWith(claimPath))).toBe(false);
    });
});

describe('the kubernetes reaper arm: task volumes (issue #775)', () => {
    const ROOT = '11111111-1111-4111-8111-111111111111';
    const OTHER = '44444444-4444-4444-8444-444444444444';
    const LIST_VOLUMES = `${taskVolumesPath(NAMESPACE)}?labelSelector=${encodeURIComponent(TASK_ROOT_LABEL)}`;
    const claim = (root: string, generation: number, extra: Record<string, unknown> = {}, labels = {}) => ({
        metadata: {
            name: `factory-task-${root}-${generation}`,
            uid: `uid-${root.slice(0, 4)}-${generation}`,
            resourceVersion: `rv-${root.slice(0, 4)}-${generation}`,
            labels: { [TASK_ROOT_LABEL]: root, [TASK_BOARD_LABEL]: boardIdentity(config), ...labels },
            ...extra,
        },
    });
    const listing = (items: unknown[], status = 200): readonly [K8sMethod, string, K8sResponse] => [
        'GET',
        LIST_VOLUMES,
        { status, body: JSON.stringify({ items }) },
    ];
    const armOver = (answers: readonly (readonly [K8sMethod, string, K8sResponse])[]) => {
        const { request, calls } = router(answers);
        return { arm: createKubernetesReaper({ config, request }), calls };
    };

    it('lists every generation by the root label, grouped by root, unschedulable ones included', async () => {
        const { arm } = armOver([
            listing([claim(ROOT, 1), claim(ROOT, 2, {}, { [TASK_UNSCHEDULABLE_LABEL]: 'true' }), claim(OTHER, 1)]),
        ]);
        const listed = await arm.scanVolumes!();
        expect(listed!.threads).toEqual([
            {
                root: ROOT,
                volumes: [
                    {
                        name: `factory-task-${ROOT}-1`,
                        uid: `uid-1111-1`,
                        resourceVersion: 'rv-1111-1',
                        createdAtMs: null,
                    },
                    {
                        name: `factory-task-${ROOT}-2`,
                        uid: `uid-1111-2`,
                        resourceVersion: 'rv-1111-2',
                        createdAtMs: null,
                    },
                ],
            },
            {
                root: OTHER,
                volumes: [
                    {
                        name: `factory-task-${OTHER}-1`,
                        uid: `uid-4444-1`,
                        resourceVersion: 'rv-4444-1',
                        createdAtMs: null,
                    },
                ],
            },
        ]);
        expect(listed!.skipped).toEqual([]);
    });

    it('carries the claim’s creationTimestamp, null when it has none', async () => {
        const { arm } = armOver([
            listing([claim(ROOT, 1, { creationTimestamp: '2026-10-01T00:00:00Z' }), claim(ROOT, 2)]),
        ]);
        const volumes = (await arm.scanVolumes!())!.threads[0]!.volumes;
        expect(volumes.map((volume) => volume.createdAtMs)).toEqual([Date.parse('2026-10-01T00:00:00Z'), null]);
    });

    it.each([
        ['a claim whose root label is no uuid', claim('not-a-uuid', 1)],
        ['a claim whose name is no generation of its root', claim(ROOT, 1, { name: 'factory-task-x' })],
    ])('skips and names %s without discarding the rest of the listing', async (_name, junk) => {
        const { arm } = armOver([listing([junk, claim(OTHER, 1)])]);
        const listed = (await arm.scanVolumes!())!;
        expect(listed.threads.map((thread) => thread.root)).toEqual([OTHER]);
        expect(listed.skipped).toHaveLength(1);
    });

    it.each([
        ['another board', { [TASK_BOARD_LABEL]: 'ffffffffffffffff' }],
        ['no board at all', { [TASK_BOARD_LABEL]: undefined }],
    ])('never lists a claim made for %s: only this board’s volumes are ever reaped', async (_name, labels) => {
        const { arm } = armOver([listing([claim(ROOT, 1), claim(OTHER, 1, {}, labels)])]);
        const listed = (await arm.scanVolumes!())!;
        expect(listed.threads.map((thread) => thread.root)).toEqual([ROOT]);
        expect(listed.skipped).toEqual([]);
    });

    it('leaves a claim that is already terminating to its deletion', async () => {
        const { arm } = armOver([listing([claim(ROOT, 1, { deletionTimestamp: '2026-10-01T00:00:00Z' })])]);
        expect(await arm.scanVolumes!()).toEqual({ threads: [], skipped: [] });
    });

    it('leaves a claim whose deletion time is not a time to its deletion, never reading it as live', async () => {
        const { arm } = armOver([listing([claim(ROOT, 1, { deletionTimestamp: 42 as unknown as string })])]);
        expect(await arm.scanVolumes!()).toEqual({ threads: [], skipped: [] });
    });

    it('reads a null deletion time as unset: the claim is listed, not terminating', async () => {
        const { arm } = armOver([listing([claim(ROOT, 1, { deletionTimestamp: null as unknown as string })])]);
        expect((await arm.scanVolumes!())!.threads.map((thread) => thread.root)).toEqual([ROOT]);
    });

    it.each([
        ['a refused list', [listing([], 500)]],
        ['a collection 404', [listing([], 404)]],
        ['a claim without a uid', [listing([claim(ROOT, 1, { uid: undefined })])]],
    ] as const)('answers null — delete nothing — on %s', async (_name, answers) => {
        const { arm } = armOver(answers);
        expect(await arm.scanVolumes!()).toBeNull();
    });

    it('deletes every generation of a thread, each under the uid and resourceVersion it was listed with', async () => {
        const { arm, calls } = armOver([
            ['DELETE', `${taskVolumesPath(NAMESPACE)}/factory-task-${ROOT}-1`, { status: 200, body: '' }],
            ['DELETE', `${taskVolumesPath(NAMESPACE)}/factory-task-${ROOT}-2`, { status: 200, body: '' }],
        ]);
        const removed = await arm.reapVolumes!({
            root: ROOT,
            volumes: [
                { name: `factory-task-${ROOT}-1`, uid: 'u1', resourceVersion: 'r1' },
                { name: `factory-task-${ROOT}-2`, uid: 'u2', resourceVersion: 'r2' },
            ],
        });
        expect(removed).toEqual([`volume factory-task-${ROOT}-1`, `volume factory-task-${ROOT}-2`]);
        expect(calls.map((c) => c.body)).toEqual([
            { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: 'u1', resourceVersion: 'r1' } },
            { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: 'u2', resourceVersion: 'r2' } },
        ]);
    });

    it('does not report a generation whose delete failed or met another incarnation, and goes on', async () => {
        const { arm } = armOver([
            ['DELETE', `${taskVolumesPath(NAMESPACE)}/factory-task-${ROOT}-1`, { status: 409, body: '' }],
            ['DELETE', `${taskVolumesPath(NAMESPACE)}/factory-task-${ROOT}-2`, { status: 200, body: '' }],
        ]);
        const removed = await arm.reapVolumes!({
            root: ROOT,
            volumes: [
                { name: `factory-task-${ROOT}-1`, uid: 'u1', resourceVersion: 'r1' },
                { name: `factory-task-${ROOT}-2`, uid: 'u2', resourceVersion: 'r2' },
            ],
        });
        expect(removed).toEqual([`volume factory-task-${ROOT}-2`]);
    });

    it('keeps a generation listed without a resourceVersion, deleting nothing and saying so', async () => {
        const { arm, calls } = armOver([]);
        const result = await arm.reapVolumes!({
            root: ROOT,
            volumes: [{ name: `factory-task-${ROOT}-1`, uid: 'u1' }],
        });
        expect(calls).toEqual([]);
        expect(result).toEqual({
            removed: [],
            inconclusive: `volume factory-task-${ROOT}-1 was listed without its version`,
        });
    });

    describe('swept with the board', () => {
        const FINAL = Date.parse('2026-10-01T00:00:00Z');
        const HOUR = 3_600_000;
        const factsOf = (over: Record<string, unknown> = {}) => ({
            live: false,
            lastFinalizedAt: new Date(FINAL).toISOString(),
            artifactsComplete: true,
            checkpoint: 'complete' as const,
            checkpointFinalizedAt: new Date(FINAL).toISOString(),
            lastJobId: '77777777-7777-4777-8777-777777777777',
            lastClaimSeq: 1,
            ...over,
        });
        const sweep = async (
            thread: ReturnType<typeof factsOf>,
            ageH: number,
            listed = [claim(ROOT, 1), claim(ROOT, 2)]
        ) => {
            const { arm, calls } = armOver([
                listing(listed),
                ['DELETE', `${taskVolumesPath(NAMESPACE)}/factory-task-${ROOT}-1`, { status: 200, body: '' }],
                ['DELETE', `${taskVolumesPath(NAMESPACE)}/factory-task-${ROOT}-2`, { status: 200, body: '' }],
            ]);
            await createReaper({
                board: { leases: async () => [{ id: ROOT, status: 'succeeded', leaseToken: null, thread }] },
                arm,
                intervalMs: 0,
                graceMs: 0,
                volumePolicy: { ttlMs: 24 * HOUR, boundMs: 168 * HOUR },
                now: () => FINAL + ageH * HOUR,
                log: () => undefined,
            }).sweep();
            return deleteCalls(calls);
        };

        it('deletes all generations after the ttl, together', async () => {
            expect(await sweep(factsOf(), 25)).toEqual([
                `${taskVolumesPath(NAMESPACE)}/factory-task-${ROOT}-1`,
                `${taskVolumesPath(NAMESPACE)}/factory-task-${ROOT}-2`,
            ]);
        });

        it.each([
            ['inside the ttl', factsOf(), 23],
            ['while a job is live', factsOf({ live: true }), 500],
            ['while artifacts are pending', factsOf({ artifactsComplete: false }), 100],
            ['while the checkpoint is truncated', factsOf({ checkpoint: 'truncated' }), 100],
            ['when the last attempt never finalized', factsOf({ lastFinalizedAt: null }), 500],
        ])('keeps the volumes %s', async (_name, facts, ageH) => {
            expect(await sweep(facts, ageH)).toEqual([]);
        });

        it('deletes a truncated thread only at the bound', async () => {
            expect(await sweep(factsOf({ checkpoint: 'truncated' }), 169)).toHaveLength(2);
        });

        it('deletes nothing when the claim list is refused', async () => {
            const { arm, calls } = armOver([listing([], 500)]);
            await createReaper({
                board: { leases: async () => [{ id: ROOT, status: 'succeeded', leaseToken: null, thread: factsOf() }] },
                arm,
                intervalMs: 0,
                graceMs: 0,
                volumePolicy: { ttlMs: HOUR, boundMs: HOUR },
                now: () => FINAL + 500 * HOUR,
                log: () => undefined,
            }).sweep();
            expect(deleteCalls(calls)).toEqual([]);
        });
    });
});

describe('a sweep over the real kubernetes arm (issue #831)', () => {
    it('is aborted, never ok, when the Job list fails but the volume list is proven', async () => {
        const LIST_VOLUMES = `${taskVolumesPath(NAMESPACE)}?labelSelector=${encodeURIComponent(TASK_ROOT_LABEL)}`;
        const { request, calls } = router([
            ['GET', LIST_JOBS, { status: 503, body: '' }],
            ['GET', LIST_VOLUMES, { status: 200, body: JSON.stringify({ items: [] }) }],
        ]);
        const outcomes: string[] = [];
        const reaper = createReaper({
            board: { leases: async () => [] },
            arm: createKubernetesReaper({ config, request }),
            intervalMs: 3_600_000,
            graceMs: 0,
            log: () => undefined,
            volumePolicy: { ttlMs: 1, boundMs: 1 },
            observe: { sweep: (outcome) => void outcomes.push(outcome), scanned: () => undefined },
        });
        await reaper.sweep();
        expect(outcomes).toEqual(['aborted']);
        expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);
    });
});

describe('a sweep whose cleanup reads prove nothing (issue #831)', () => {
    const pair = { id: JOB, leaseToken: LEASE } as BoardJob;
    const runnerJob = runnerJobName(pair);
    const claimPath = `${configmapsPath(NAMESPACE)}/factory-job-${JOB}-claim`;
    const holderGroups = `${jobsPath(NAMESPACE)}?labelSelector=${encodeURIComponent(`${JOB_LABEL}=${JOB},${HOLDER_LABEL}=${LEASE}`)}`;
    const listed = {
        metadata: {
            name: runnerJob,
            uid: 'uid-1',
            labels: { [JOB_LABEL]: JOB, [LEASE_LABEL]: LEASE },
            creationTimestamp: '2026-10-01T00:00:00Z',
        },
        spec: {
            suspend: true,
            template: { spec: { containers: [{ name: SUPERVISOR_CONTAINER }, { name: AGENT_CONTAINER }] } },
        },
        status: { failed: 1 },
    };
    const claim: K8sResponse = {
        status: 200,
        body: JSON.stringify({ metadata: { uid: 'claim-uid-1' }, data: { holder: LEASE } }),
    };
    const answers: readonly (readonly [K8sMethod, string, K8sResponse])[] = [
        ['GET', LIST_JOBS, { status: 200, body: JSON.stringify({ items: [listed] }) }],
        ['GET', claimPath, claim],
        ['DELETE', claimPath, { status: 200, body: '' }],
    ];
    /** The healthy router, except that the `nth` (1-based) GET of a path matching `refuse` answers 503. */
    const refusing = (refuse: (path: string) => boolean, nth = 1) => {
        const base = router(answers);
        let seen = 0;
        const request: K8sRequest = async (method, path, body, options) => {
            if (method === 'GET' && refuse(path) && ++seen >= nth) return { status: 503, body: '' };
            return base.request(method, path, body, options);
        };
        return { request, calls: base.calls };
    };
    const sweepOutcome = async (request: K8sRequest): Promise<string[]> => {
        const outcomes: string[] = [];
        await createReaper({
            board: { leases: async () => [{ id: JOB, status: 'failed', leaseToken: null }] },
            arm: createKubernetesReaper({ config, request, sleep: async () => {} }),
            intervalMs: 0,
            graceMs: 0,
            log: () => {},
            observe: { sweep: (outcome) => void outcomes.push(outcome), scanned: () => undefined },
        }).sweep();
        return outcomes;
    };

    it('control: with every read answering, the claim is released and the sweep is ok', async () => {
        const { request, calls } = refusing(() => false);
        expect(await sweepOutcome(request)).toEqual(['ok']);
        expect(calls.some((call) => call.method === 'DELETE' && call.path === claimPath)).toBe(true);
    });

    it.each([
        ['the claim read', (path: string) => path === claimPath, 1],
        ['the holder group list', (path: string) => path === holderGroups, 1],
        ['the holder pod list', (path: string) => path === holderPodsPath(NAMESPACE, pair, LEASE), 1],
        ['the claim re-read before the groups end', (path: string) => path === claimPath, 2],
        ['the claim re-read before the delete', (path: string) => path === claimPath, 3],
        ['the holder group Job read', (path: string) => path.includes(`/jobs/${runnerJob}`), 1],
    ])('reports aborted, never ok, when %s answers 503, and deletes no claim', async (_name, refuse, nth) => {
        const { request, calls } = refusing(refuse, nth);
        expect(await sweepOutcome(request)).toEqual(['aborted']);
        expect(calls.some((call) => call.method === 'DELETE' && call.path === claimPath)).toBe(false);
    });

    /** The healthy router, except that `fault` may answer (or throw) in place of any call. */
    const faulting = (fault: (method: K8sMethod, path: string, nth: number) => K8sResponse | Error | undefined) => {
        const base = router(answers);
        const seen = new Map<string, number>();
        const request: K8sRequest = async (method, path, body, options) => {
            const key = `${method} ${path}`;
            const nth = (seen.get(key) ?? 0) + 1;
            seen.set(key, nth);
            const injected = fault(method, path, nth);
            if (injected instanceof Error) throw injected;
            return injected ?? base.request(method, path, body, options);
        };
        return { request, calls: base.calls };
    };
    const refused: K8sResponse = { status: 503, body: '' };

    it.each([
        [
            'an attempt Secret delete answers 503',
            (m: K8sMethod, path: string) =>
                m === 'DELETE' && path.startsWith(secretsPath(NAMESPACE)) ? refused : undefined,
        ],
        [
            'the runner Job delete answers 503',
            (m: K8sMethod, path: string) =>
                m === 'DELETE' && path.includes(`/jobs/${runnerJob}`) ? refused : undefined,
        ],
        [
            'the runner Job delete throws',
            (m: K8sMethod, path: string) =>
                m === 'DELETE' && path.includes(`/jobs/${runnerJob}`) ? new Error('reset') : undefined,
        ],
        [
            'an attempt Secret delete answers 409 with no uid precondition',
            (m: K8sMethod, path: string) =>
                m === 'DELETE' && path.startsWith(secretsPath(NAMESPACE)) ? { status: 409, body: '' } : undefined,
        ],
        [
            'the claim delete answers 503',
            (m: K8sMethod, path: string) => (m === 'DELETE' && path === claimPath ? refused : undefined),
        ],
        [
            'the claim delete throws',
            (m: K8sMethod, path: string) => (m === 'DELETE' && path === claimPath ? new Error('reset') : undefined),
        ],
        [
            'the claim answers 200 with no uid',
            (m: K8sMethod, path: string) =>
                m === 'GET' && path === claimPath
                    ? { status: 200, body: JSON.stringify({ metadata: {}, data: { holder: LEASE } }) }
                    : undefined,
        ],
        [
            'the claim re-read answers 200 with no holder',
            (m: K8sMethod, path: string, nth: number) =>
                m === 'GET' && path === claimPath && nth === 2
                    ? { status: 200, body: JSON.stringify({ metadata: { uid: 'claim-uid-1' }, data: {} }) }
                    : undefined,
        ],
    ])('reports aborted, never ok, when %s', async (_name, fault) => {
        const { request } = faulting(fault);
        expect(await sweepOutcome(request)).toEqual(['aborted']);
    });

    it.each([
        [
            'the claim is already gone (404)',
            (m: K8sMethod, path: string) =>
                m === 'DELETE' && path === claimPath ? { status: 404, body: '' } : undefined,
        ],
        [
            'the Job was replaced under its name (409 on the uid precondition)',
            (m: K8sMethod, path: string) =>
                m === 'DELETE' && path.includes(`/jobs/${runnerJob}`) ? { status: 409, body: '' } : undefined,
        ],
        [
            'the Secret is already gone (404)',
            (m: K8sMethod, path: string) =>
                m === 'DELETE' && path.startsWith(secretsPath(NAMESPACE)) ? { status: 404, body: '' } : undefined,
        ],
    ])('stays ok when %s: confirmed absence or replacement is success', async (_name, fault) => {
        const { request } = faulting(fault);
        expect(await sweepOutcome(request)).toEqual(['ok']);
    });

    describe('task volumes', () => {
        const ROOT = '11111111-1111-4111-8111-111111111111';
        const volume = `${taskVolumesPath(NAMESPACE)}/factory-task-${ROOT}-1`;
        const LIST_VOLUMES = `${taskVolumesPath(NAMESPACE)}?labelSelector=${encodeURIComponent(TASK_ROOT_LABEL)}`;
        const item = {
            metadata: {
                name: `factory-task-${ROOT}-1`,
                uid: 'uid-v1',
                resourceVersion: 'rv-v1',
                creationTimestamp: '2026-01-01T00:00:00Z',
                labels: { [TASK_ROOT_LABEL]: ROOT, [TASK_BOARD_LABEL]: boardIdentity(config) },
            },
        };
        const volumeSweep = async (deleteAnswer: K8sResponse | Error) => {
            const base = router([
                ['GET', LIST_JOBS, { status: 200, body: JSON.stringify({ items: [] }) }],
                ['GET', LIST_VOLUMES, { status: 200, body: JSON.stringify({ items: [item] }) }],
            ]);
            const request: K8sRequest = async (method, path, body, options) => {
                if (method === 'DELETE' && path === volume) {
                    if (deleteAnswer instanceof Error) throw deleteAnswer;
                    return deleteAnswer;
                }
                return base.request(method, path, body, options);
            };
            const outcomes: string[] = [];
            await createReaper({
                board: { leases: async () => [] },
                arm: createKubernetesReaper({ config, request }),
                intervalMs: 0,
                graceMs: 0,
                log: () => {},
                volumePolicy: { ttlMs: 1, boundMs: 1 },
                observe: { sweep: (outcome) => void outcomes.push(outcome), scanned: () => undefined },
            }).sweep();
            return outcomes;
        };

        it('reports aborted when the volume claim delete answers 503, or throws', async () => {
            expect(await volumeSweep({ status: 503, body: '' })).toEqual(['aborted']);
            expect(await volumeSweep(new Error('reset'))).toEqual(['aborted']);
        });

        it('stays ok when the volume claim delete succeeds or finds it gone', async () => {
            expect(await volumeSweep({ status: 200, body: '' })).toEqual(['ok']);
            expect(await volumeSweep({ status: 404, body: '' })).toEqual(['ok']);
        });
    });

    it('hands the arm result back as a structured inconclusive, with what it removed', async () => {
        const { request } = refusing((path) => path === claimPath);
        const result = await createKubernetesReaper({ config, request }).reap(
            {
                jobId: JOB,
                leaseToken: LEASE,
                createdAtMs: 0,
                objects: [{ kind: 'job', name: runnerJob, uid: 'uid-1' }],
            },
            'gone'
        );
        expect(Array.isArray(result)).toBe(false);
        expect(result).toMatchObject({ inconclusive: expect.stringContaining('claim') });
    });
});

describe('a claim adopting a task volume against the reaper', () => {
    const ADOPT_ROOT = '11111111-1111-4111-8111-111111111111';
    const NS = 'factory';
    const adoptionConfig = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: NS, RUNNER_SERVICES: '0' });
    const PATH = taskVolumesPath(NS);
    const NAME = taskVolumeName({ rootJobId: ADOPT_ROOT } as BoardJob, 1);

    const claimJob = (over: Partial<BoardJob> = {}) =>
        ({
            id: '22222222-2222-4222-8222-222222222222',
            rootJobId: ADOPT_ROOT,
            executorType: 'claude-code',
            claimSeq: 2,
            followUp: true,
            repo: 'acme/widgets',
            resumeSessionId: null,
            workspacePath: 'acme/33333333-3333-4333-8333-333333333333',
            ...over,
        }) as BoardJob;

    interface Stored {
        metadata: {
            name: string;
            uid: string;
            resourceVersion: string;
            creationTimestamp: string;
            deletionTimestamp?: string;
            labels: Record<string, string>;
            annotations?: Record<string, string>;
        };
    }

    /**
     * An API server for task volume claims that keeps `resourceVersion` (moved by every patch that changes
     * the object) and enforces `uid` and `resourceVersion` delete preconditions, as the real one does.
     */
    function apiServer() {
        const store = new Map<string, Stored>();
        const log: string[] = [];
        /** Claims a pod still uses: a delete marks them, and they go only with the pod. */
        const mounted = new Set<string>();
        let version = 0;
        let uids = 0;
        /** Runs once, just before the first DELETE is evaluated: a claim landing after the reaper's last read. */
        let beforeDelete: (() => Promise<void>) | undefined;
        const ok = (body: unknown, status = 200): K8sResponse => ({ status, body: JSON.stringify(body) });
        const merge = (target: Record<string, string>, patch: Record<string, string | null>) => {
            let changed = false;
            for (const [key, value] of Object.entries(patch)) {
                if (value === null) changed ||= delete target[key];
                else if (target[key] !== value) {
                    target[key] = value;
                    changed = true;
                }
            }
            return changed;
        };
        const request: K8sRequest = async (method: K8sMethod, path: string, body?: unknown) => {
            log.push(`${method} ${path.split('?')[0]!.replace(PATH, '')}`);
            const name = path.split('?')[0]!.slice(PATH.length + 1);
            if (method === 'GET') return ok({ items: [...store.values()] });
            if (method === 'POST') {
                const spec = body as { metadata: Stored['metadata'] };
                if (store.has(spec.metadata.name)) return ok({}, 409);
                store.set(spec.metadata.name, {
                    metadata: {
                        ...spec.metadata,
                        uid: `uid-${++uids}`,
                        resourceVersion: String(++version),
                        creationTimestamp: '2020-01-01T00:00:00Z',
                    },
                });
                return ok({}, 201);
            }
            const found = store.get(name);
            if (!found) return ok({}, 404);
            if (method === 'PATCH') {
                const patch = (
                    body as {
                        metadata: {
                            labels?: Record<string, string | null>;
                            annotations?: Record<string, string | null>;
                        };
                    }
                ).metadata;
                found.metadata.annotations ??= {};
                const moved = [
                    merge(found.metadata.labels, patch.labels ?? {}),
                    merge(found.metadata.annotations, patch.annotations ?? {}),
                ].some(Boolean);
                if (moved) found.metadata.resourceVersion = String(++version);
                return ok(found);
            }
            if (method === 'DELETE') {
                if (beforeDelete) {
                    const run = beforeDelete;
                    beforeDelete = undefined;
                    await run();
                }
                const want = (body as { preconditions?: { uid?: string; resourceVersion?: string } } | undefined)
                    ?.preconditions;
                if (want?.uid && want.uid !== found.metadata.uid) return ok({}, 409);
                if (want?.resourceVersion && want.resourceVersion !== found.metadata.resourceVersion)
                    return ok({}, 409);
                if (mounted.has(name)) found.metadata.deletionTimestamp = '2026-01-01T00:00:00Z';
                else store.delete(name);
                return ok({});
            }
            return ok({}, 405);
        };
        return {
            store,
            log,
            mounted,
            request,
            failPatches: false,
            beforeDeleteDo: (run: () => Promise<void>) => {
                beforeDelete = run;
            },
        };
    }

    const finishedThread = {
        live: false,
        lastFinalizedAt: '2020-01-01T00:00:00.000Z',
        artifactsComplete: false,
        checkpoint: 'complete' as const,
        checkpointFinalizedAt: '2020-01-01T00:00:00.000Z',
        lastJobId: ADOPT_ROOT,
        lastClaimSeq: 1,
    };
    const board: Pick<Board, 'leases'> = {
        leases: async () => [
            { id: ADOPT_ROOT, status: 'succeeded' as const, leaseToken: null, thread: finishedThread },
        ],
    };

    const sweepOf = (request: K8sRequest) =>
        createReaper({
            board,
            arm: createKubernetesReaper({ config: adoptionConfig, request, sleep: async () => {} }),
            intervalMs: 0,
            graceMs: 0,
            volumePolicy: { ttlMs: 1, boundMs: 2 },
            log: () => {},
        }).sweep;

    const seed = async (server: ReturnType<typeof apiServer>, stuck = false) => {
        await server.request('POST', PATH, taskVolumeSpec(adoptionConfig, claimJob({ claimSeq: 1, followUp: false })));
        if (stuck) {
            await server.request('PATCH', `${PATH}/${NAME}`, {
                metadata: { labels: { [TASK_UNSCHEDULABLE_LABEL]: 'true' } },
            });
        }
    };
    const depsOf = (server: ReturnType<typeof apiServer>): K8sDeps => ({
        config: adoptionConfig,
        sleep: async () => {},
        request: server.request,
        checkpoints: { checkpoint: async () => ({ state: 'none' as const }) },
    });

    describe('a claim adopting a task volume between the reaper’s last read and its delete', () => {
        it('keeps the volume: the adoption moved its resourceVersion', async () => {
            const server = apiServer();
            await seed(server);
            server.beforeDeleteDo(() => ensureTaskVolume(depsOf(server), claimJob()));
            await sweepOf(server.request)();
            expect(server.store.has(NAME)).toBe(true);
        });

        it('keeps the volume adopted again from the unschedulable mark', async () => {
            const server = apiServer();
            await seed(server, true);
            server.beforeDeleteDo(() => ensureTaskVolume(depsOf(server), claimJob()));
            await sweepOf(server.request)();
            expect(server.store.has(NAME)).toBe(true);
            expect(server.store.get(NAME)!.metadata.labels[TASK_UNSCHEDULABLE_LABEL]).toBeUndefined();
        });

        it('deletes a volume nothing adopted', async () => {
            const server = apiServer();
            await seed(server);
            await sweepOf(server.request)();
            expect(server.store.has(NAME)).toBe(false);
        });

        it('hands the claim back when the adoption patch fails, and continues without it never', async () => {
            const server = apiServer();
            await seed(server);
            const deps = depsOf(server);
            const failing: K8sDeps = {
                ...deps,
                request: async (method, path, body, options) =>
                    method === 'PATCH' ? { status: 500, body: '{}' } : server.request(method, path, body, options),
            };
            await expect(ensureTaskVolume(failing, claimJob())).rejects.toThrow(/adopting the task volume/);
        });

        it('hands the claim back when the delete lands between its listing and its patch, then takes the next generation', async () => {
            const server = apiServer();
            await seed(server);
            server.mounted.add(NAME);
            const checkpoint = {
                bytes: 4,
                truncated: false,
                superseded: false,
                chunks: [{ offset: 0, length: 4, sha256: 'b'.repeat(64) }],
            };
            const racing: K8sDeps = {
                ...depsOf(server),
                checkpoints: { checkpoint: async () => ({ state: 'found' as const, checkpoint }) },
                request: async (method, path, body, options) => {
                    if (method === 'PATCH') await sweepOf(server.request)();
                    return server.request(method, path, body, options);
                },
            };
            await expect(ensureTaskVolume(racing, claimJob())).rejects.toThrow('the volume is being deleted');
            const next = claimJob();
            await ensureTaskVolume(racing, next);
            expect(next).toMatchObject({ taskGeneration: 2, taskRestore: { restored: false } });
        });

        it('adopts the volume a lost create race left, too', async () => {
            const server = apiServer();
            const racing: K8sDeps = {
                ...depsOf(server),
                request: async (method, path, body, options) => {
                    if (method === 'POST') await seed(server);
                    return server.request(method, path, body, options);
                },
            };
            const first = claimJob({ followUp: false, claimSeq: 1 });
            await ensureTaskVolume(racing, first);
            expect(server.log).toContain(`PATCH /${NAME}`);
            expect(server.store.get(NAME)!.metadata.annotations).toBeDefined();
        });
    });

    describe('the reaper’s delete of a task volume', () => {
        const deletes = (server: ReturnType<typeof apiServer>) =>
            server.log.filter((line) => line.startsWith('DELETE'));

        it('names the resourceVersion it listed', async () => {
            const server = apiServer();
            await seed(server);
            const listed = server.store.get(NAME)!.metadata;
            let sent: unknown;
            await sweepOf(async (method, path, body, options) => {
                if (method === 'DELETE') sent = body;
                return server.request(method, path, body, options);
            })();
            expect(sent).toMatchObject({ preconditions: { uid: listed.uid, resourceVersion: listed.resourceVersion } });
        });

        it('keeps a volume listed without a resourceVersion', async () => {
            const server = apiServer();
            await seed(server);
            await sweepOf(async (method, path, body, options) => {
                const answer = await server.request(method, path, body, options);
                if (method !== 'GET') return answer;
                const list = JSON.parse(answer.body) as { items: Stored[] };
                for (const item of list.items) delete (item.metadata as Partial<Stored['metadata']>).resourceVersion;
                return { status: 200, body: JSON.stringify(list) };
            })();
            expect(deletes(server)).toEqual([]);
            expect(server.store.has(NAME)).toBe(true);
        });
    });
});
