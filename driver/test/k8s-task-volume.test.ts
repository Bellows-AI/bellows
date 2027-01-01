import { describe, expect, it, vi } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import type { CheckpointRead } from '../src/board/board-checkpoint.js';
import { loadDriverConfig } from '../src/config.js';
import { ONE_POD_MODE, resolveSourceVolume } from '../src/k8s/k8s-source-volume.js';
import {
    ensureTaskVolume,
    listTaskVolumes,
    markTaskVolumeUnschedulable,
    removeTaskVolumes,
    taskVolumesPath,
} from '../src/k8s/k8s-task-volume.js';
import type { K8sDeps, K8sMethod, K8sResponse } from '../src/k8s/k8s-transport.js';
import { SourceWaitExpired } from '../src/runner.js';
import { k8sSourceMoved } from '../src/k8s/k8s-source-watch.js';
import { CheckpointUnrestorable } from '../src/task-restore.js';
import {
    TASK_ADOPTED_BY_ANNOTATION,
    TASK_BOARD_LABEL,
    TASK_ROOT_LABEL,
    TASK_SOURCE_LABEL,
    boardIdentity,
    TASK_UNSCHEDULABLE_LABEL,
    taskVolumeName,
} from '../src/task-volume.js';

const ROOT = '11111111-1111-4111-8111-111111111111';
const config = loadDriverConfig({ EXECUTOR: 'kubernetes', RUNNER_SERVICES: '0' });
const PATH = taskVolumesPath(config.k8sNamespace);
const job = (over: Partial<BoardJob> = {}) =>
    ({
        id: '22222222-2222-4222-8222-222222222222',
        rootJobId: ROOT,
        executorType: 'claude-code',
        claimSeq: 1,
        followUp: false,
        resumeSessionId: null,
        workspacePath: 'acme/33333333-3333-4333-8333-333333333333',
        ...over,
    }) as BoardJob;
const continuing = () => job({ repo: 'acme/widgets', followUp: true });
const name = (generation: number) => taskVolumeName(job(), generation);
const claim = (generation: number, terminating = false) => ({
    metadata: {
        name: name(generation),
        labels: { [TASK_ROOT_LABEL]: ROOT },
        ...(terminating ? { deletionTimestamp: '2026-01-01T00:00:00Z' } : {}),
    },
});
const CHECKPOINT: Extract<CheckpointRead, { state: 'found' }> = {
    state: 'found',
    checkpoint: {
        bytes: 4,
        truncated: false,
        superseded: false,
        chunks: [{ offset: 0, length: 4, sha256: 'b'.repeat(64) }],
    },
};

/**
 * An apiserver for the thread's claims: the label LIST answers `listing` (a response, or a body), a
 * POST answers `create`, a DELETE answers `remove`, a PATCH answers `patch` or the patched claim. Every call is recorded.
 */
function server({
    listing = { items: [] } as unknown,
    create = { status: 201, body: '{}' } as K8sResponse,
    remove = { status: 200, body: '{}' } as K8sResponse,
    checkpoint = CHECKPOINT as CheckpointRead,
    patch,
    pods = { items: [] } as unknown,
}: {
    listing?: unknown;
    create?: K8sResponse;
    remove?: K8sResponse;
    checkpoint?: CheckpointRead;
    patch?: K8sResponse;
    /** The pods listed, by path: a body, or a function of the path (the source thread's pods, or the subtask's own). */
    pods?: unknown;
} = {}) {
    const calls: { method: K8sMethod; path: string; body?: unknown }[] = [];
    const checkpoints = { checkpoint: vi.fn(async () => checkpoint) };
    const deps: K8sDeps = {
        config,
        sleep: async () => undefined,
        checkpoints,
        sourceWaitMs: 1000,
        request: async (method, path, body) => {
            calls.push({ method, path, body });
            if (method === 'GET' && path.includes('/pods?')) {
                const answer = typeof pods === 'function' ? (pods as (path: string) => unknown)(path) : pods;
                return isResponse(answer) ? answer : { status: 200, body: JSON.stringify(answer) };
            }
            if (method === 'GET') {
                return isResponse(listing) ? listing : { status: 200, body: JSON.stringify(listing) };
            }
            if (method === 'PATCH') return patch ?? { status: 200, body: JSON.stringify(patched(path)) };
            return method === 'POST' ? create : remove;
        },
    };
    return { calls, deps, checkpoints };
}
const patched = (path: string) => ({ metadata: { name: path.split('/').at(-1) } });
const isResponse = (value: unknown): value is K8sResponse =>
    typeof value === 'object' && value !== null && 'status' in value && 'body' in value;
const posts = <T extends { method: string }>(calls: T[]) => calls.filter((c) => c.method === 'POST');
const createdNames = (calls: { method: string; body?: unknown }[]) =>
    posts(calls).map((c) => (c.body as { metadata: { name: string } }).metadata.name);
const deletes = <T extends { method: string }>(calls: T[]) => calls.filter((c) => c.method === 'DELETE');

const stuck = (generation: number) => ({
    metadata: {
        ...claim(generation).metadata,
        labels: { [TASK_ROOT_LABEL]: ROOT, [TASK_UNSCHEDULABLE_LABEL]: 'true' },
    },
});

describe('a volume no pod can be scheduled onto', () => {
    it('is listed apart: never live, still counted in the highest generation, so its name is not reused', async () => {
        const { deps } = server({ listing: { items: [stuck(2)] } });
        expect(await listTaskVolumes(deps, job())).toEqual({ live: [], highest: 2, unschedulable: [2] });
    });

    it('is marked by a label patch on its claim', async () => {
        const { deps, calls } = server();
        await markTaskVolumeUnschedulable(deps, job({ taskGeneration: 2 }));
        expect(calls).toEqual([
            {
                method: 'PATCH',
                path: `${PATH}/${name(2)}`,
                body: { metadata: { labels: { [TASK_UNSCHEDULABLE_LABEL]: 'true' } } },
            },
        ]);
    });

    it('leaves the next generation to be created and restored, and the stuck one for the restore to delete', async () => {
        const { deps, calls } = server({ listing: { items: [stuck(1)] } });
        const next = continuing();
        await ensureTaskVolume(deps, next);
        expect(createdNames(calls)).toEqual([name(2)]);
        expect(next.taskRestore).toMatchObject({ older: [1], restored: false });
    });
});

describe('a volume no pod can be scheduled onto, with no current checkpoint to restore from', () => {
    const outdated = { ...CHECKPOINT, checkpoint: { ...CHECKPOINT.checkpoint, superseded: true } };
    it.each([{ state: 'none' }, { state: 'gone' }, outdated] as CheckpointRead[])(
        'is adopted again with its label cleared, never failed unrestorable (%o)',
        async (checkpoint) => {
            const { deps, calls } = server({ listing: { items: [stuck(2)] }, checkpoint });
            const next = continuing();
            await ensureTaskVolume(deps, next);
            expect(next.taskGeneration).toBe(2);
            expect(next.taskRestore).toBeUndefined();
            expect(calls.filter((c) => c.method !== 'GET')).toEqual([
                {
                    method: 'PATCH',
                    path: `${PATH}/${name(2)}`,
                    body: {
                        metadata: {
                            labels: { [TASK_UNSCHEDULABLE_LABEL]: null },
                            annotations: { [TASK_ADOPTED_BY_ANNOTATION]: `${next.id}.1` },
                        },
                    },
                },
            ]);
        }
    );
});

describe('listTaskVolumes', () => {
    it('lists by the thread root label and reports live generations and the highest, terminating included', async () => {
        const { deps, calls } = server({ listing: { items: [claim(1), claim(2), claim(3, true)] } });
        expect(await listTaskVolumes(deps, job())).toEqual({ live: [1, 2], highest: 3, unschedulable: [] });
        expect(calls).toHaveLength(1);
        expect(decodeURIComponent(calls[0]?.path ?? '')).toBe(`${PATH}?labelSelector=${TASK_ROOT_LABEL}=${ROOT}`);
    });

    it.each([
        ['a refusal', { status: 403, body: '{"kind":"Status"}' }],
        ['a body that is not JSON', { status: 200, body: 'nope' }],
        ['a body with no items', { status: 200, body: '{}' }],
        [
            'an item of another thread',
            { status: 200, body: JSON.stringify({ items: [{ metadata: { name: 'x', labels: {} } }] }) },
        ],
    ])('throws on %s: an inconclusive list proves nothing', async (_what, listing) => {
        const { deps } = server({ listing });
        await expect(listTaskVolumes(deps, job())).rejects.toThrow();
    });
});

describe('ensureTaskVolume', () => {
    it('creates generation 1 for the first claim and restores nothing', async () => {
        const { deps, calls, checkpoints } = server();
        const j = job();
        await ensureTaskVolume(deps, j);
        expect(j.taskGeneration).toBe(1);
        expect(j.taskRestore).toBeUndefined();
        expect(posts(calls)).toHaveLength(1);
        expect(createdNames(calls)).toEqual([name(1)]);
        expect(checkpoints.checkpoint).not.toHaveBeenCalled();
    });

    it('adopts the highest live generation and creates nothing', async () => {
        const { deps, calls } = server({ listing: { items: [claim(1), claim(2)] } });
        const j = continuing();
        await ensureTaskVolume(deps, j);
        expect(j.taskGeneration).toBe(2);
        expect(j.taskRestore).toMatchObject({ older: [1], restored: false });
        expect(posts(calls)).toEqual([]);
        expect(deletes(calls)).toEqual([]);
    });

    it('creates generation n+1 and owes the restore when a continuing claim finds its volume gone', async () => {
        const { deps, calls } = server({ listing: { items: [claim(1, true)] } });
        const j = continuing();
        await ensureTaskVolume(deps, j);
        // A terminating claim is not adopted, and its name is not reused.
        expect(j.taskGeneration).toBe(2);
        expect(j.taskRestore).toMatchObject({ older: [], restored: false });
        expect(createdNames(calls)).toEqual([name(2)]);
    });

    it('does not reuse the name of a terminating claim for a fresh start either', async () => {
        const { deps, calls } = server({ listing: { items: [claim(1, true)] } });
        const j = job();
        await ensureTaskVolume(deps, j);
        expect(j.taskGeneration).toBe(2);
        expect(j.taskRestore).toBeUndefined();
        expect(posts(calls)).toHaveLength(1);
    });

    it('creates and restores nothing on a failed list, and never asks the board', async () => {
        const { deps, calls, checkpoints } = server({ listing: { status: 500, body: '{}' } });
        await expect(ensureTaskVolume(deps, continuing())).rejects.toThrow();
        expect(posts(calls)).toEqual([]);
        expect(deletes(calls)).toEqual([]);
        expect(checkpoints.checkpoint).not.toHaveBeenCalled();
    });

    it('creates and restores nothing on a malformed list', async () => {
        const { deps, calls, checkpoints } = server({ listing: { items: 'x' } });
        await expect(ensureTaskVolume(deps, continuing())).rejects.toThrow();
        expect(posts(calls)).toEqual([]);
        expect(checkpoints.checkpoint).not.toHaveBeenCalled();
    });

    it.each([
        ['none', { state: 'none' } as CheckpointRead],
        ['gone', { state: 'gone' } as CheckpointRead],
        [
            'truncated',
            {
                state: 'found',
                checkpoint: { bytes: 1, truncated: true, superseded: false, chunks: [] },
            } as CheckpointRead,
        ],
    ])(
        'fails checkpoint_unrestorable, creating nothing, on a follow-up with a %s checkpoint',
        async (_n, checkpoint) => {
            const { deps, calls } = server({ checkpoint });
            await expect(ensureTaskVolume(deps, continuing())).rejects.toBeInstanceOf(CheckpointUnrestorable);
            expect(posts(calls)).toEqual([]);
        }
    );

    it('adopts the volume a racing creation made when the create answers 409', async () => {
        let listed = 0;
        const { deps, calls } = server({ create: { status: 409, body: '{"reason":"AlreadyExists"}' } });
        const request = deps.request;
        deps.request = async (method, path, body) => {
            if (method === 'GET') {
                listed += 1;
                return { status: 200, body: JSON.stringify({ items: listed === 1 ? [] : [claim(1)] }) };
            }
            return request(method, path, body);
        };
        await ensureTaskVolume(deps, job());
        expect(listed).toBe(2);
        expect(posts(calls)).toHaveLength(1);
    });

    it.each([
        ['a claim being deleted since the listing', JSON.stringify(claim(2, true)), 'is being deleted'],
        ['another claim', JSON.stringify(claim(1)), 'adopting the task volume'],
        ['no claim', '{}', 'adopting the task volume'],
        [
            'a deletion time that is no time',
            JSON.stringify({ metadata: { name: name(2), deletionTimestamp: 7 } }),
            'adopting the task volume',
        ],
        ['no JSON', 'ok', 'adopting the task volume'],
    ])('hands the claim back when the adoption patch answers %s', async (_name, body, message) => {
        for (const listed of [claim(2), stuck(2)]) {
            const { deps, calls } = server({
                listing: { items: [listed] },
                checkpoint: { state: 'none' },
                patch: { status: 200, body },
            });
            await expect(ensureTaskVolume(deps, continuing())).rejects.toThrow(message);
            expect(calls.map((c) => c.method)).toEqual(['GET', 'PATCH']);
        }
    });

    it('adopts on an answer whose deletion time is null, which is how none is written', async () => {
        const patch = { status: 200, body: JSON.stringify({ metadata: { name: name(2), deletionTimestamp: null } }) };
        const { deps } = server({ listing: { items: [claim(2)] }, patch });
        await expect(ensureTaskVolume(deps, continuing())).resolves.toBeUndefined();
    });

    it('fails a 409 whose volume is not there when listed again', async () => {
        const { deps } = server({ create: { status: 409, body: '{}' } });
        await expect(ensureTaskVolume(deps, job())).rejects.toThrow();
    });
});

describe('removeTaskVolumes', () => {
    it('deletes each older generation by name', async () => {
        const { deps, calls } = server();
        await removeTaskVolumes(deps, job(), [2, 1]);
        expect(deletes(calls).map((c) => c.path)).toEqual([`${PATH}/${name(2)}`, `${PATH}/${name(1)}`]);
    });

    it('counts a claim already gone as deleted and throws on any other refusal', async () => {
        await removeTaskVolumes(server({ remove: { status: 404, body: '{}' } }).deps, job(), [1]);
        await expect(
            removeTaskVolumes(server({ remove: { status: 500, body: '{}' } }).deps, job(), [1])
        ).rejects.toThrow();
    });
});

describe('a subtask’s source volume', () => {
    const SOURCE = '99999999-9999-4999-8999-999999999999';
    const sourceClaim = (generation: number, over: Record<string, unknown> = {}, modes = ['ReadWriteOnce']) => ({
        metadata: {
            name: `factory-task-${SOURCE}-${generation}`,
            uid: `uid-${generation}`,
            labels: { [TASK_ROOT_LABEL]: SOURCE, [TASK_BOARD_LABEL]: boardIdentity(config) },
            ...over,
        },
        spec: { accessModes: modes },
    });
    const subtask = (): BoardJob => job({ sourceVolume: { rootJobId: SOURCE, repo: null } });
    const reads = (calls: { method: string }[]) => calls.filter((c) => c.method !== 'GET');

    it('is resolved to its highest live generation and recorded with its claim uid', async () => {
        const { deps, calls } = server({ listing: { items: [sourceClaim(1), sourceClaim(3), sourceClaim(2)] } });
        const claimed = subtask();
        await resolveSourceVolume(deps, claimed);
        expect(claimed.sourceVolume).toEqual({
            rootJobId: SOURCE,
            repo: null,
            volume: `factory-task-${SOURCE}-3`,
            identity: `${SOURCE}@uid-3`,
            beside: false,
        });
        expect(reads(calls)).toEqual([]);
    });

    const livePod = (over: Record<string, unknown> = {}, status: Record<string, unknown> = { phase: 'Running' }) => ({
        metadata: { name: 'source-pod', ...over },
        spec: { nodeName: 'node-1' },
        status,
    });

    it('stands beside a live pod of the source’s thread, and beside none that ended or is ending', async () => {
        const standing = async (pods: unknown[]) => {
            const claimed = subtask();
            await resolveSourceVolume(
                server({ listing: { items: [sourceClaim(1)] }, pods: { items: pods } }).deps,
                claimed
            );
            return claimed.sourceVolume?.beside;
        };
        expect(await standing([livePod()])).toBe(true);
        expect(await standing([])).toBe(false);
        expect(await standing([livePod({}, { phase: 'Succeeded' })])).toBe(false);
        expect(await standing([livePod({ deletionTimestamp: '2026-01-01T00:00:00Z' })])).toBe(false);
    });

    it.each([
        ['a refused pod list', { status: 500, body: 'boom' }],
        ['a body that is no list', { nope: true }],
        ['a pod that is no pod', { items: [{ nope: true }] }],
    ])('an unread pod list (%s) waits, ends blocked, and creates nothing', async (_, pods) => {
        const claimed = subtask();
        const { deps, calls } = server({ listing: { items: [sourceClaim(1)] }, pods });
        await expect(resolveSourceVolume(deps, claimed)).rejects.toBeInstanceOf(SourceWaitExpired);
        expect(reads(calls)).toEqual([]);
        expect(claimed.sourceVolume?.volume).toBeUndefined();
        expect(claimed.sourceVolume?.beside).toBeUndefined();
    });

    it('the deadline holds while every read hangs: the call it gave is cut at the bound', async () => {
        const hanging: K8sDeps = {
            config,
            sleep: async () => undefined,
            sourceWaitMs: 150,
            request: (_method, _path, _body, options) =>
                new Promise((_, reject) => {
                    setTimeout(() => reject(new Error('timed out')), options?.timeoutMs ?? 60_000);
                }),
        };
        const started = Date.now();
        await expect(resolveSourceVolume(hanging, subtask())).rejects.toBeInstanceOf(SourceWaitExpired);
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('ends for good, naming the files, when the last confirmed list at the deadline holds no generation', async () => {
        const { deps, calls } = server({ listing: { items: [] } });
        await expect(resolveSourceVolume({ ...deps, sourceWaitMs: 150 }, subtask())).rejects.toMatchObject({
            name: 'StartupRefused',
            startupCause: 'config',
            message: expect.stringContaining('the files of the task it reads are gone'),
        });
        expect(reads(calls)).toEqual([]);
    });

    it('keeps waiting while a list that failed is the last answer', async () => {
        const { deps } = server({ listing: { status: 500, body: 'boom' } });
        await expect(resolveSourceVolume({ ...deps, sourceWaitMs: 150 }, subtask())).rejects.toBeInstanceOf(
            SourceWaitExpired
        );
    });

    it('both looks together end within one limit, and a slow sync between them does not shorten it', async () => {
        // A clock the test moves: the first look finds the source after 6 s of the 10 s it may take, the sync takes 100 s.
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(0);
            const claimed = subtask();
            const good = server({ listing: { items: [sourceClaim(1)] } });
            const slowStart: K8sDeps['request'] = async (method, path, body, options) => {
                if (Date.now() < 5_000) throw new Error('apiserver busy');
                return good.deps.request(method, path, body, options);
            };
            const deps: K8sDeps = {
                ...good.deps,
                request: slowStart,
                sourceWaitMs: 10_000,
                sleep: async (ms) => void vi.setSystemTime(Date.now() + ms),
            };
            await resolveSourceVolume(deps, claimed);
            vi.setSystemTime(Date.now() + 100_000);
            const second = Date.now();
            const failing: K8sDeps = { ...deps, request: async () => Promise.reject(new Error('apiserver gone')) };
            await expect(resolveSourceVolume(failing, claimed)).rejects.toBeInstanceOf(SourceWaitExpired);
            // What is left of the one limit, not a second 10 s.
            expect(Date.now() - second).toBeLessThan(6_000);
            await resolveSourceVolume({ ...deps, request: good.deps.request }, claimed);
        } finally {
            vi.useRealTimers();
        }
    });

    it('asks the apiserver nothing for a run that is no subtask', async () => {
        const { deps, calls } = server();
        await resolveSourceVolume(deps, job());
        expect(calls).toEqual([]);
    });

    it('never falls back to an older generation: the newest unusable one ends the wait blocked, nothing mounted', async () => {
        const unschedulableLabels = {
            [TASK_ROOT_LABEL]: SOURCE,
            [TASK_BOARD_LABEL]: boardIdentity(config),
            [TASK_UNSCHEDULABLE_LABEL]: 'true',
        };
        for (const newest of [
            sourceClaim(2, { deletionTimestamp: '2026-01-01T00:00:00Z' }),
            sourceClaim(2, { labels: unschedulableLabels }),
        ]) {
            const claimed = subtask();
            const { deps, calls } = server({ listing: { items: [sourceClaim(1), newest] } });
            await expect(resolveSourceVolume(deps, claimed)).rejects.toBeInstanceOf(SourceWaitExpired);
            expect(claimed.sourceVolume?.volume).toBeUndefined();
            expect(reads(calls)).toEqual([]);
        }
    });

    it.each([
        ['a refused list', { status: 500, body: 'boom' }],
        ['a body that is no list', { nope: true }],
        ['a claim with no uid', { items: [sourceClaim(1, { uid: undefined })] }],
        ['a claim with no access modes', { items: [{ ...sourceClaim(1), spec: {} }] }],
    ])('waits for a source that is %s, ends blocked, and creates, patches and deletes nothing', async (_, listing) => {
        const { deps, calls } = server({ listing });
        await expect(resolveSourceVolume(deps, subtask())).rejects.toBeInstanceOf(SourceWaitExpired);
        expect(reads(calls)).toEqual([]);
    });

    it('refuses another board’s claim at once as a transient startup, without waiting', async () => {
        const other = sourceClaim(1, { labels: { [TASK_ROOT_LABEL]: SOURCE, [TASK_BOARD_LABEL]: 'other' } });
        const { deps, calls } = server({ listing: { items: [other] } });
        await expect(resolveSourceVolume({ ...deps, sourceWaitMs: 60_000 }, subtask())).rejects.toMatchObject({
            name: 'StartupRefused',
            startupCause: 'transient',
        });
        expect(reads(calls)).toEqual([]);
    });

    it('refuses a source on ReadWriteOncePod with a message naming the mode, and no retry changes it', async () => {
        const { deps } = server({ listing: { items: [sourceClaim(1, {}, [ONE_POD_MODE])] } });
        await expect(resolveSourceVolume(deps, subtask())).rejects.toMatchObject({
            startupCause: 'config',
            message: expect.stringContaining(ONE_POD_MODE),
        });
    });

    it('refuses a source replaced since the claim saw it', async () => {
        const claimed = subtask();
        await resolveSourceVolume(server({ listing: { items: [sourceClaim(1)] } }).deps, claimed);
        const replaced = sourceClaim(1, { uid: 'another' });
        await expect(resolveSourceVolume(server({ listing: { items: [replaced] } }).deps, claimed)).rejects.toThrow(
            /replaced/
        );
    });

    it('is stamped on the subtask’s own new claim', async () => {
        const claimed = subtask();
        await resolveSourceVolume(server({ listing: { items: [sourceClaim(1)] } }).deps, claimed);
        const created = server();
        await ensureTaskVolume(created.deps, claimed);
        const body = created.calls.find((c) => c.method === 'POST')!.body as {
            metadata: { annotations: Record<string, string> };
        };
        expect(body.metadata.annotations).toEqual({ [TASK_SOURCE_LABEL]: `${SOURCE}@uid-1` });
    });

    /** The subtask's own claim, stamped with the source it began on. */
    const scratch = (generation: number, began: string) => ({
        metadata: { ...claim(generation).metadata, annotations: { [TASK_SOURCE_LABEL]: began } },
    });
    const resolved = async () => {
        const claimed = subtask();
        await resolveSourceVolume(server({ listing: { items: [sourceClaim(1)] } }).deps, claimed);
        return claimed;
    };

    it('only the source replaced: the old scratch is not mounted, and the next generation is created', async () => {
        const claimed = await resolved();
        const { deps, calls, checkpoints } = server({ listing: { items: [scratch(1, `${SOURCE}@old`)] } });
        await ensureTaskVolume(deps, claimed);
        expect(createdNames(calls)).toEqual([name(2)]);
        expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
        expect(checkpoints.checkpoint).not.toHaveBeenCalled();
        // Outdated scratch is deleted only after the new group is up: nothing here deletes it.
        expect(deletes(calls)).toEqual([]);
        expect(claimed.sourceVolume?.stale).toEqual([1]);
    });

    it('stale scratch is never live nor unschedulable, still counts in the highest generation', async () => {
        const claimed = await resolved();
        const { deps } = server({ listing: { items: [scratch(1, `${SOURCE}@old`), scratch(2, `${SOURCE}@old`)] } });
        expect(await listTaskVolumes(deps, claimed)).toEqual({
            live: [],
            highest: 2,
            unschedulable: [],
            stale: [1, 2],
        });
    });

    it('source and scratch both replaced: the checkpoint is not read', async () => {
        const claimed = await resolved();
        const { deps, calls, checkpoints } = server({ listing: { items: [] } });
        await ensureTaskVolume(deps, claimed);
        expect(createdNames(calls)).toEqual([name(1)]);
        expect(checkpoints.checkpoint).not.toHaveBeenCalled();
    });

    it('same identity: the session resumes on its scratch', async () => {
        const claimed = await resolved();
        claimed.resumeSessionId = 'session-1';
        const { deps, calls } = server({ listing: { items: [scratch(1, `${SOURCE}@uid-1`)] } });
        await ensureTaskVolume(deps, claimed);
        expect(posts(calls)).toEqual([]);
        expect(claimed.taskGeneration).toBe(1);
        expect(claimed.sourceVolume?.stale).toBeUndefined();
    });
});

describe('whether a running subtask’s source moved (Runner.sourceMoved)', () => {
    const SOURCE = '99999999-9999-4999-8999-999999999999';
    const claimOf = (generation: number, uid: string) => ({
        metadata: {
            name: `factory-task-${SOURCE}-${generation}`,
            uid,
            labels: { [TASK_ROOT_LABEL]: SOURCE, [TASK_BOARD_LABEL]: boardIdentity(config) },
        },
        spec: { accessModes: ['ReadWriteOnce'] },
    });
    const podOn = (node: string | null, extra: Record<string, unknown> = {}) => ({
        metadata: { name: `pod-${node}`, ...extra },
        spec: node === null ? {} : { nodeName: node },
        status: { phase: 'Running' },
    });
    const watched = (over: Record<string, unknown> = {}) =>
        job({ sourceVolume: { rootJobId: SOURCE, repo: null, recorded: `${SOURCE}@uid-1`, ...over } });
    /** The subtask's own pod sits on `own`; the source thread's pods are `beside`. */
    const cluster = (own: unknown[], beside: unknown[], claims: unknown = { items: [claimOf(1, 'uid-1')] }) =>
        server({
            listing: claims,
            pods: (path: string) => ({ items: path.includes('job-name') ? own : beside }),
        });
    const moved = (deps: K8sDeps, claimed: BoardJob) => k8sSourceMoved(deps, claimed, new AbortController().signal);

    it('is the same while the source’s claim and its pods stay as they were', async () => {
        expect(await moved(cluster([podOn('n1')], [podOn('n1')]).deps, watched())).toBe('same');
    });

    it('moved: a live pod of the source’s thread is assigned to another node than the subtask’s own', async () => {
        expect(await moved(cluster([podOn('n1')], [podOn('n2')]).deps, watched())).toBe('moved');
    });

    it('moved: the newest generation has another identity, with the identity the run resolved taking the place of the board’s', async () => {
        const replaced = { items: [claimOf(1, 'uid-1'), claimOf(2, 'uid-2')] };
        expect(await moved(cluster([podOn('n1')], [podOn('n1')], replaced).deps, watched())).toBe('moved');
        const began = watched({ identity: `${SOURCE}@uid-2`, recorded: `${SOURCE}@uid-1` });
        expect(await moved(cluster([podOn('n1')], [], replaced).deps, began)).toBe('same');
    });

    it('a finished parent ends nothing: no pod, an ended pod, one that is ending, or one not assigned yet', async () => {
        for (const beside of [
            [],
            [{ ...podOn('n2'), status: { phase: 'Succeeded' } }],
            [podOn('n2', { deletionTimestamp: '2026-01-01T00:00:00Z' })],
            [podOn(null)],
        ]) {
            expect(await moved(cluster([podOn('n1')], beside).deps, watched())).toBe('same');
        }
    });

    it.each([
        ['a failed claim list', { status: 500, body: 'boom' }],
        ['a claim list that is no list', { nope: true }],
        ['an empty claim list', { items: [] }],
        [
            'a claim with no identity',
            { items: [{ ...claimOf(1, 'x'), metadata: { ...claimOf(1, 'x').metadata, uid: undefined } }] },
        ],
    ])('%s is no move: unread', async (_, claims) => {
        expect(await moved(cluster([podOn('n1')], [podOn('n2')], claims).deps, watched())).toBe('unread');
    });

    it.each([
        ['a failed pod list', { status: 500, body: 'boom' }],
        ['a null body', null],
        ['a pod that is no pod', { items: [{ nope: true }] }],
    ])('%s is no move: unread', async (_, answer) => {
        const fail = server({ listing: { items: [claimOf(1, 'uid-1')] }, pods: () => answer });
        expect(await moved(fail.deps, watched())).toBe('unread');
        const ownOnly = server({
            listing: { items: [claimOf(1, 'uid-1')] },
            pods: (path: string) => (path.includes('job-name') ? { items: [podOn('n1')] } : answer),
        });
        expect(await moved(ownOnly.deps, watched())).toBe('unread');
    });

    it('is unread while the subtask’s own pod is not assigned yet, and for a claim that knows no identity', async () => {
        expect(await moved(cluster([podOn(null)], [podOn('n2')]).deps, watched())).toBe('unread');
        expect(await moved(cluster([], [podOn('n2')]).deps, watched())).toBe('unread');
        expect(await moved(cluster([podOn('n1')], [podOn('n2')]).deps, watched({ recorded: null }))).toBe('unread');
    });

    it('answers the same for a run that is no subtask, asking nothing', async () => {
        const { deps, calls } = cluster([], []);
        expect(await moved(deps, job())).toBe('same');
        expect(calls).toEqual([]);
    });
});
