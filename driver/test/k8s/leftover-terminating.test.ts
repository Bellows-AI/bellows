import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../../src/board/board.js';
import { loadDriverConfig } from '../../src/config.js';
import { jobPath } from '../../src/k8s/k8s-auxspec.js';
import { jobsPath, readerJobSpec, runnerJobName, runnerJobSpec } from '../../src/k8s/k8s-podspec.js';
import type { K8sMethod, K8sResponse } from '../../src/k8s/k8s-transport.js';
import {
    TASK_BOARD_LABEL,
    TASK_ROOT_LABEL,
    boardIdentity,
    taskVolumeName,
    taskVolumeSpec,
} from '../../src/task-volume.js';
import { claimPathFor, namespace, routed, runner, SESSION as SESSION_ID } from '../fixtures/k8s-suite.js';
import { drive, job, stubBoard } from '../fixtures/loop-stubs.js';

/*
 * a takeover sweep that meets a leftover pod stuck terminating (its node gone) is handed
 * back to the board as a blocked interruption, never left to the lease — the real loop over the
 * real kubernetes runner, only the cluster's API faked.
 */
describe('a takeover sweep blocked by a leftover pod stuck terminating', () => {
    const claimed = { ...job(1), claimSeq: 2, repo: 'Bellows-AI/bellows' };
    const OLD = '55555555-5555-4555-8555-555555555555';
    const podOf = (extra: Record<string, unknown>) => ({
        metadata: {
            name: 'stuck-pod',
            uid: 'uid-stuck-pod',
            labels: {
                'factory.job': claimed.id,
                'factory.lease': OLD,
                'job-name': runnerJobName({ ...claimed, leaseToken: OLD }),
            },
            ...extra,
        },
        spec: { nodeName: 'node-a' },
    });
    const isPodList = (method: K8sMethod, path: string) =>
        method === 'GET' &&
        path.startsWith(`/api/v1/namespaces/${namespace}/pods?`) &&
        decodeURIComponent(path).includes('lease!=');

    async function sweepAgainst(pod: unknown) {
        const api = routed((method, path) => {
            if (isPodList(method, path)) return { status: 200, body: JSON.stringify({ items: [pod] }) };
            if (method === 'DELETE' && path.includes('/secrets/')) return { status: 404, body: '{"kind":"Status"}' };
        });
        const stub = stubBoard([claimed]);
        const lines: string[] = [];
        await drive({ ...stub, runner: runner(api.request), log: (line) => lines.push(line) });
        return { board: stub.board, calls: api.calls, lines };
    }

    it('hands a claim whose sweep meets a pod stuck terminating on its node back as a blocked interruption, never to the lease', async () => {
        const { board, calls, lines } = await sweepAgainst(podOf({ deletionTimestamp: '2026-10-29T10:00:00Z' }));

        expect(board.interrupted).toHaveLength(1);
        expect(board.interrupted[0]).toMatchObject({ id: claimed.id, release: true, blocked: true, refused: true });
        expect(board.interrupted[0]!.reason).toMatch(/still terminating/);
        expect(board.interrupted[0]!.reason).toContain('stuck-pod');
        expect(board.interrupted[0]!.reason).toContain('node-a');
        expect(board.completed).toEqual([]);
        expect(lines.some((line) => line.includes('leaving it to the lease'))).toBe(false);
        expect(calls.some((c) => c.method === 'POST' && c.path === jobsPath(namespace))).toBe(false);
        expect(calls.some((c) => c.method === 'DELETE' && c.path.startsWith(claimPathFor(claimed.id)))).toBe(true);
    });

    it('still leaves a sweep blocked by a leftover WITHOUT a deletionTimestamp to the lease', async () => {
        const { board, lines } = await sweepAgainst(podOf({}));

        expect(board.interrupted).toEqual([]);
        expect(lines.some((line) => line.includes('leaving it to the lease'))).toBe(true);
    });
});

/*
 * The task volume is the thread's, not one job's. A runner of ANY other job of the thread may still write
 * it, so none may be left when the next run's pod may start — the driver's own fence, with no help from the
 * volume's access mode. The real loop over the real kubernetes runner; the faked API answers label selectors
 * from the labels the driver's own spec puts on its objects.
 */
describe.each(['ReadWriteOncePod', 'ReadWriteOnce'])(
    'the next run of a thread while another runner still holds the task volume (volumes made %s)',
    (mode) => {
        const OLD_LEASE = '55555555-5555-4555-8555-555555555555';
        const env = { TASK_VOLUME_ACCESS_MODE: mode };
        const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: namespace, ...env });
        const root: BoardJob = { ...job(1), repo: 'acme/app' };
        const followUp: BoardJob = { ...job(2), rootJobId: root.id, repo: 'acme/app' };
        const old: BoardJob = { ...root, leaseToken: OLD_LEASE };
        const SESSION = { id: SESSION_ID, resume: false };
        const podsPrefix = `/api/v1/namespaces/${namespace}/pods?`;

        const matches = (selector: string, labels: Record<string, string>): boolean =>
            selector.split(',').every((term) => {
                const [, key = '', op, value] = /^([^!=]+)(!=|=)?(.*)$/.exec(term) ?? [];
                if (op === undefined) return key in labels;
                return op === '=' ? labels[key] === value : labels[key] !== value;
            });

        const list = (path: string, items: { metadata: { labels: Record<string, string> } }[]): K8sResponse => {
            const selector = new URLSearchParams(path.split('?')[1]).get('labelSelector') ?? '';
            return {
                status: 200,
                body: JSON.stringify({ items: items.filter((i) => matches(selector, i.metadata.labels)) }),
            };
        };

        const podOf = (phase: string | undefined, spec: ReturnType<typeof readerJobSpec> | null = null) => ({
            metadata: {
                name: 'other-pod',
                uid: 'uid-other-pod',
                labels: {
                    ...((spec ?? runnerJobSpec(config, old, SESSION)).spec.template.metadata.labels as Record<
                        string,
                        string
                    >),
                    'job-name': runnerJobName(old),
                },
            },
            ...(phase ? { status: { phase } } : {}),
        });
        const jobOf = (status: Record<string, unknown>) => ({
            metadata: {
                name: runnerJobName(old),
                uid: 'uid-other-job',
                labels: runnerJobSpec(config, old, SESSION).metadata.labels as Record<string, string>,
            },
            spec: { suspend: true },
            status,
        });

        const sourceClaim = {
            metadata: {
                name: taskVolumeName(root),
                uid: 'uid-source',
                labels: { [TASK_ROOT_LABEL]: root.id, [TASK_BOARD_LABEL]: boardIdentity(config) },
            },
            spec: { accessModes: ['ReadWriteOnce'] },
        };

        /** Runs `next` against a cluster whose lists `answer` scripts; what the driver did about it. */
        async function claimed(
            next: BoardJob,
            answer: (path: string, calls: { method: string; path: string }[]) => K8sResponse | undefined
        ) {
            const api = routed((method, path) => {
                if (method === 'GET' && (path.startsWith(podsPrefix) || path.startsWith(`${jobsPath(namespace)}?`))) {
                    const found = answer(path, api.calls);
                    if (found) return found;
                }
                // A subtask's source: the parent's claim, which can be mounted beside its pod.
                const listed = decodeURIComponent(path);
                if (method === 'GET' && next.sourceVolume && listed.includes(`${TASK_ROOT_LABEL}=${root.id}`)) {
                    return { status: 200, body: JSON.stringify({ items: [sourceClaim] }) };
                }
                if (method === 'DELETE' && path.includes('/secrets/'))
                    return { status: 404, body: '{"kind":"Status"}' };
            });
            const stub = stubBoard([next]);
            await drive({ ...stub, runner: runner(api.request, env), log: () => {} });
            const own = jobPath(namespace, runnerJobName(next));
            return {
                board: stub.board,
                created: api.calls.some((c) => c.method === 'POST' && c.path === jobsPath(namespace)),
                started: api.calls.some((c) => c.method === 'PATCH' && c.path === own),
                deleted: api.calls.filter((c) => c.method === 'DELETE').map((c) => c.path.split('?')[0]),
                own,
            };
        }
        const beside = (pods: ReturnType<typeof podOf>[], jobs: ReturnType<typeof jobOf>[] = [], next = followUp) =>
            claimed(next, (path) => list(path, path.startsWith(podsPrefix) ? pods : jobs));

        it('is one volume for both runs, made with the configured mode: the fence below reads no access mode', () => {
            expect(taskVolumeName(followUp)).toBe(taskVolumeName(root));
            expect(taskVolumeSpec(config, followUp).spec.accessModes).toEqual([mode]);
        });

        it('never starts a second attempt of the same job', async () => {
            expect((await beside([podOf('Running')], [], { ...root, claimSeq: 2 })).started).toBe(false);
        });

        it.each([
            ['a running pod', [podOf('Running')], []],
            ['a pod not scheduled yet', [podOf('Pending')], []],
            ['a pod with no status', [podOf(undefined)], []],
            ['a pod whose node stopped answering', [podOf('Unknown')], []],
            ['a suspended runner Job, which its driver may still resume', [], [jobOf({})]],
            [
                'a close-time reader',
                [
                    podOf(
                        'Running',
                        readerJobSpec(config, old, 'factory-read-1', { argv: ['sh'], env: {}, timeoutMs: 1000 })
                    ),
                ],
                [],
            ],
        ])('never starts a follow-up beside %s: it is handed back, outside the budget', async (_, pods, jobs) => {
            const { board, created, deleted } = await beside(pods, jobs);

            expect(created).toBe(false);
            expect(board.interrupted).toHaveLength(1);
            expect(board.interrupted[0]).toMatchObject({
                id: followUp.id,
                release: true,
                blocked: true,
                refused: true,
            });
            expect(board.interrupted[0]!.reason).toMatch(/another job of the thread still holds the task volume/);
            expect(board.completed).toEqual([]);
            // It waits: this attempt cannot tell an older job's leftover from a newer job's live runner.
            expect(deleted.filter((path) => path?.includes('/pods/') || path?.includes(runnerJobName(old)))).toEqual(
                []
            );
        });

        it.each(['Succeeded', 'Failed'])('starts a follow-up beside a %s pod and its finished Job', async (phase) => {
            const finished = jobOf(phase === 'Succeeded' ? { succeeded: 1 } : { failed: 1 });
            expect((await beside([podOf(phase)], [finished])).started).toBe(true);
        });

        it('starts a follow-up once the earlier pod is gone', async () => {
            let polls = 0;
            const { started } = await claimed(followUp, (path) => {
                if (!path.startsWith(podsPrefix) || !decodeURIComponent(path).includes('factory.thread=')) return;
                polls += 1;
                return list(path, polls < 3 ? [podOf('Running')] : []);
            });
            expect(polls).toBeGreaterThanOrEqual(3);
            expect(started).toBe(true);
        });

        // Regression guard: a group a driver took over, serving another holder's claim, is still a runner of the thread.
        it('an adopted live group of another job holds the volume, whoever holds its claim', async () => {
            const running = podOf('Running');
            const adopted = {
                ...running,
                metadata: {
                    ...running.metadata,
                    labels: { ...running.metadata.labels, 'factory.holder': 'another-holders-claim' },
                },
            };
            const { created, board } = await beside([adopted]);
            expect(created).toBe(false);
            expect(board.interrupted[0]).toMatchObject({ id: followUp.id, blocked: true, refused: true });
        });

        // Regression guards: the fence is per thread, and a subtask's thread is its own, so neither waits for the other.
        it('a parent and its subtask never wait for each other: the fence reads the thread label of each', async () => {
            const subtask = {
                ...job(3),
                repo: 'acme/app',
                sourceVolume: { rootJobId: root.id },
            } as BoardJob;
            // The parent's running pod does not hold the subtask, which starts beside it ...
            expect((await beside([podOf('Running')], [], subtask)).started).toBe(true);
            // ... and the subtask's running pod does not hold the parent's next run.
            const resolved = {
                ...subtask,
                sourceVolume: {
                    rootJobId: root.id,
                    volume: taskVolumeName(root),
                    identity: `${root.id}@uid`,
                    beside: true,
                },
            } as BoardJob;
            const subtaskPod = podOf(
                'Running',
                runnerJobSpec(config, resolved, SESSION) as unknown as ReturnType<typeof readerJobSpec>
            );
            expect((await beside([subtaskPod], [], followUp)).started).toBe(true);
        });

        it('never holds back another thread', async () => {
            expect((await beside([podOf('Running')], [], { ...job(3), repo: 'acme/app' })).started).toBe(true);
        });

        it.each([
            ['a refused pod list', podsPrefix, { status: 503, body: '' }],
            ['a pod list that is no list', podsPrefix, { status: 200, body: '{}' }],
            ['a pod that cannot be read', podsPrefix, { status: 200, body: '{"items":[{"metadata":{}}]}' }],
            ['a refused Job list', `${jobsPath(namespace)}?`, { status: 503, body: '' }],
            [
                'a Job with no status',
                `${jobsPath(namespace)}?`,
                { status: 200, body: '{"items":[{"metadata":{"name":"j"}}]}' },
            ],
        ])('never reads %s as an empty one', async (_, prefix, answer) => {
            const { created, board } = await claimed(followUp, (path) =>
                path.startsWith(prefix) && decodeURIComponent(path).includes('factory.thread=') ? answer : undefined
            );
            expect(created).toBe(false);
            expect(board.interrupted).toEqual([]);
            expect(board.completed).toEqual([]);
        });

        // This driver stalled after its first look, and a newer job of the thread started meanwhile.
        it.each([
            ['with a repository', followUp],
            ['without one', { ...followUp, repo: null }],
        ])('ends its own runner %s, never started, when another one appeared after its first look', async (_, next) => {
            const { created, started, deleted, own } = await claimed(next, (path, calls) => {
                const made = calls.some((c) => c.method === 'POST' && c.path === jobsPath(namespace));
                return made && path.startsWith(podsPrefix) ? list(path, [podOf('Running')]) : undefined;
            });
            expect(created).toBe(true);
            expect(started).toBe(false);
            expect(deleted).toContain(own);
        });
    }
);
