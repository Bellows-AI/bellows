import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Sql } from 'postgres';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import type { ServerMetrics } from '../src/metrics.js';
import type { OrgRegistry } from '../src/orgs.js';
import { startOrchestrationWakes } from '../src/orchestration/wake-loop.js';
import { captureLogs } from '../test/helpers-log.js';
import { createOrchestrationWakeStore } from '../src/orchestration/wake-store.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { jobSlices } from './job-slices.js';
import { useTestDb } from './harness.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);

/** Orchestration wakes: the settle trigger, the delivery transaction and the loop, against a disposable database. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const USER = testUser('wake-user');
const db = useTestDb({ max: 8, orgs: [ORG], users: [USER] });

let sql: Sql;
let store: ReturnType<typeof jobStoreOf>;
let wakes: ReturnType<typeof createOrchestrationWakeStore>;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
    wakes = createOrchestrationWakeStore({ sql, orgId: ORG, githubApp: false });
});

/** Claims the only queued row and completes it with `status`. */
async function settle(id: string, status: 'succeeded' | 'failed' | 'dead' | 'stopped'): Promise<void> {
    const claim = await store.claim('worker-1', 60);
    if (!claim) throw new Error('nothing was claimable');
    expect(claim.id).toBe(id);
    await store.complete(id, claim.leaseToken, { status, exitCode: status === 'succeeded' ? 0 : 1, output: status });
}

async function create(orchestratorRootJobId?: string): Promise<string> {
    const created = await store.create('do the work', USER.id, {
        repo: null,
        executor: null,
        ...(orchestratorRootJobId ? { orchestratorRootJobId } : {}),
    });
    if (typeof created === 'string') throw new Error(created);
    return created.id;
}

async function parentAndChild(): Promise<{ p: string; c: string }> {
    const p = await create();
    await settle(p, 'succeeded');
    const c = await create(p);
    return { p, c };
}

describe.skipIf(!enabled)('orchestration wakes — database', () => {
    it('records one wake when a child run settles, and none for a task no task started', async () => {
        const { p, c } = await parentAndChild();
        const o = await create();
        await settle(c, 'succeeded');
        await settle(o, 'succeeded');

        const rows = await sql`
            select child_job_id, parent_root_job_id, status, state from orchestration_wake
            where org_id = ${ORG} and parent_root_job_id = ${p}
        `;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            child_job_id: c,
            parent_root_job_id: p,
            status: 'succeeded',
            state: 'pending',
        });
        const [all] = await sql<
            { n: number }[]
        >`select count(*)::int as n from orchestration_wake where org_id = ${ORG}`;
        expect(all!.n).toBe(1);
    });

    const wakeRows = (p: string) => sql<
        { state: string; reason: string | null; follow_up_job_id: string | null; tried_at: Date | null }[]
    >`
        select state, reason, follow_up_job_id, tried_at from orchestration_wake
        where org_id = ${ORG} and parent_root_job_id = ${p} order by created_at, child_job_id
    `;
    const followUpsOf = async (p: string) => (await store.thread(p))!.filter((j) => j.id !== p);

    it('delivers one follow-up on an idle parent carrying every pending child', async () => {
        const p = await create();
        await settle(p, 'succeeded');
        const c1 = await create(p);
        const c2 = await create(p);
        await settle(c1, 'failed');
        await settle(c2, 'succeeded');

        expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 0, dropped: 0 });

        const followUps = await followUpsOf(p);
        expect(followUps).toHaveLength(1);
        const [row] = await sql<{ command: string; created_by: string | null }[]>`
            select command, created_by from job where org_id = ${ORG} and id = ${followUps[0]!.id}
        `;
        expect(row!.command).toContain(`- Task ${c1} (no repository): failed`);
        expect(row!.command).toContain(`- Task ${c2} (no repository): succeeded`);
        expect(row!.created_by).toBe(USER.id);
        const states = await wakeRows(p);
        expect(states.map((w) => [w.state, w.follow_up_job_id])).toEqual([
            ['delivered', followUps[0]!.id],
            ['delivered', followUps[0]!.id],
        ]);
    });

    it('keeps a wake pending while the parent thread is busy, and delivers once it is idle', async () => {
        const { p, c } = await parentAndChild();
        await settle(c, 'succeeded');
        const busy = await store.createFollowUp(p, 'more', USER.id);
        if (typeof busy === 'string') throw new Error(busy);

        await wakes.deliver(25);
        expect((await wakeRows(p))[0]!.state).toBe('pending');
        expect(await followUpsOf(p)).toHaveLength(1);

        await settle(busy.id, 'succeeded');
        await wakes.deliver(25);
        expect((await wakeRows(p))[0]!.state).toBe('delivered');
        expect(await followUpsOf(p)).toHaveLength(2);
    });

    it('drops the wake of a parent marked done', async () => {
        const { p, c } = await parentAndChild();
        await settle(c, 'succeeded');
        await store.markDone(p, USER.id);

        await wakes.deliver(25);
        expect(await wakeRows(p)).toMatchObject([{ state: 'dropped', reason: 'task_done' }]);
        expect(await followUpsOf(p)).toHaveLength(0);
    });

    it('never queues two follow-ups for one wake when two passes race', async () => {
        const { p, c } = await parentAndChild();
        await settle(c, 'succeeded');
        const other = createOrchestrationWakeStore({ sql, orgId: ORG, githubApp: false });

        await Promise.all([wakes.deliver(25), other.deliver(25)]);
        expect(await followUpsOf(p)).toHaveLength(1);
        expect((await wakeRows(p))[0]!.state).toBe('delivered');
    });

    it('takes the least recently tried parent first, so a busy parent never starves an idle one', async () => {
        const p1 = await create();
        await settle(p1, 'succeeded');
        const p2 = await create();
        await settle(p2, 'succeeded');
        const c1 = await create(p1);
        await settle(c1, 'succeeded');
        const c2 = await create(p2);
        await settle(c2, 'succeeded');
        await sql`
            update orchestration_wake set created_at = now() - interval '1 minute'
            where org_id = ${ORG} and parent_root_job_id = ${p1}
        `;
        const busy = await store.createFollowUp(p1, 'more', USER.id);
        if (typeof busy === 'string') throw new Error(busy);

        await wakes.deliver(1);
        const [first] = await wakeRows(p1);
        expect(first!.state).toBe('pending');
        expect(first!.tried_at).not.toBeNull();

        await wakes.deliver(1);
        expect((await wakeRows(p2))[0]!.state).toBe('delivered');
    });
});

describe('startOrchestrationWakes', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('starts the wake loop after ready and logs a failed org without throwing', async () => {
        vi.useFakeTimers();
        const captured = captureLogs();
        const deliver = vi.fn(async () => {
            throw new Error('boom');
        });
        const orgs = {
            list: vi.fn(async () => [{ id: ORG }]),
            for: vi.fn(async () => ({ orchestrationWakes: { deliver } })),
        };
        const spy = vi.fn((_name: string, fn: () => Promise<unknown>) => fn());
        startOrchestrationWakes({
            orgs: orgs as unknown as OrgRegistry,
            metrics: { timedPass: spy as unknown as ServerMetrics['timedPass'] },
            ready: Promise.resolve(),
            track: (start) => void start(),
        });
        await vi.advanceTimersByTimeAsync(10);

        expect(spy).toHaveBeenCalledWith('orchestration_wake', expect.any(Function));
        expect(deliver).toHaveBeenCalledWith(25);
        expect(captured.of('orchestration')).toContainEqual(['ERROR', 'orchestration wake pass failed']);
        captured.stop();
    });
});
