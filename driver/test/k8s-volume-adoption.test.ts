import { describe, expect, it } from 'vitest';
import type { Board, BoardJob } from '../src/board/board.js';
import { loadDriverConfig } from '../src/config.js';
import { createKubernetesReaper } from '../src/k8s/k8s-reaper.js';
import { ensureTaskVolume, taskVolumesPath } from '../src/k8s/k8s-task-volume.js';
import type { K8sDeps, K8sMethod, K8sRequest, K8sResponse } from '../src/k8s/k8s-transport.js';
import { createReaper } from '../src/reaper.js';
import { TASK_UNSCHEDULABLE_LABEL, taskVolumeName, taskVolumeSpec } from '../src/task-volume.js';

const ROOT = '11111111-1111-4111-8111-111111111111';
const NS = 'factory';
const config = loadDriverConfig({ EXECUTOR: 'kubernetes', K8S_NAMESPACE: NS, RUNNER_SERVICES: '0' });
const PATH = taskVolumesPath(NS);
const NAME = taskVolumeName({ rootJobId: ROOT } as BoardJob, 1);

const claimJob = (over: Partial<BoardJob> = {}) =>
    ({
        id: '22222222-2222-4222-8222-222222222222',
        rootJobId: ROOT,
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
                    metadata: { labels?: Record<string, string | null>; annotations?: Record<string, string | null> };
                }
            ).metadata;
            found.metadata.annotations ??= {};
            const moved = [
                merge(found.metadata.labels, patch.labels ?? {}),
                merge(found.metadata.annotations, patch.annotations ?? {}),
            ].some(Boolean);
            if (moved) found.metadata.resourceVersion = String(++version);
            return ok({});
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
            if (want?.resourceVersion && want.resourceVersion !== found.metadata.resourceVersion) return ok({}, 409);
            store.delete(name);
            return ok({});
        }
        return ok({}, 405);
    };
    return {
        store,
        log,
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
    lastJobId: ROOT,
    lastClaimSeq: 1,
};
const board: Pick<Board, 'leases'> = {
    leases: async () => [{ id: ROOT, status: 'succeeded' as const, leaseToken: null, thread: finishedThread }],
};

const sweepOf = (request: K8sRequest) =>
    createReaper({
        board,
        arm: createKubernetesReaper({ config, request, sleep: async () => {} }),
        intervalMs: 0,
        graceMs: 0,
        volumePolicy: { ttlMs: 1, boundMs: 2 },
        log: () => {},
    }).sweep;

const seed = async (server: ReturnType<typeof apiServer>, stuck = false) => {
    await server.request('POST', PATH, taskVolumeSpec(config, claimJob({ claimSeq: 1, followUp: false })));
    if (stuck) {
        await server.request('PATCH', `${PATH}/${NAME}`, {
            metadata: { labels: { [TASK_UNSCHEDULABLE_LABEL]: 'true' } },
        });
    }
};
const depsOf = (server: ReturnType<typeof apiServer>): K8sDeps => ({
    config,
    sleep: async () => {},
    request: server.request,
    checkpoints: { checkpoint: async () => ({ state: 'none' }) } as unknown as K8sDeps['checkpoints'],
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
    const deletes = (server: ReturnType<typeof apiServer>) => server.log.filter((line) => line.startsWith('DELETE'));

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
