import { describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/** A task a task principal started records its parent's root, and the create refuses past the depth and fan-out caps. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const USER = testUser('orchestration-user');
const db = useTestDb({ orgs: [ORG], users: [USER], max: 8 });

const storeWith = (maxDepth: number, maxChildren: number): JobSlices =>
    jobStoreOf({ sql: db.sql, orgId: ORG, orchestration: { maxDepth, maxChildren } });

async function make(store: JobSlices, parent?: string, key?: string) {
    const created = await store.create('do the work', USER.id, {
        repo: null,
        executor: null,
        ...(parent ? { orchestratorRootJobId: parent } : {}),
        ...(key ? { idempotency: { operation: 'create', key, fingerprint: 'f' } } : {}),
    });
    if (typeof created === 'string') throw new Error(created);
    return created;
}

async function parentOf(sql: Sql, id: string): Promise<string | null> {
    const [row] = await sql<{ p: string | null }[]>`
        select orchestrator_root_job_id as p from job where org_id = ${ORG} and id = ${id}
    `;
    return row!.p;
}

async function childCount(sql: Sql, parent: string): Promise<number> {
    const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from job where org_id = ${ORG} and orchestrator_root_job_id = ${parent}
    `;
    return row!.n;
}

describe.skipIf(!enabled)('orchestration', () => {
    it('stamps the parent root on the child root and exposes it on the thread', async () => {
        const store = storeWith(1, 10);
        const p = (await make(store)).id;
        const child = (await make(store, p)).id;
        expect(await parentOf(db.sql, child)).toBe(p);
        expect(await parentOf(db.sql, p)).toBeNull();
        expect((await store.thread(child))![0]!.orchestratorRootJobId).toBe(p);
    });

    it('refuses a child deeper than the depth cap', async () => {
        const store = storeWith(1, 10);
        const p = (await make(store)).id;
        const c = (await make(store, p)).id;
        await expect(make(store, c)).rejects.toMatchObject({ name: 'OrchestrationLimitError', limit: 'depth', max: 1 });
        expect(await childCount(db.sql, c)).toBe(0);
    });

    it('allows a grandchild when the depth cap is two', async () => {
        const store = storeWith(2, 10);
        const p = (await make(store)).id;
        const c = (await make(store, p)).id;
        const g = (await make(store, c)).id;
        expect(await parentOf(db.sql, g)).toBe(c);
    });

    it('refuses a child past the fan-out cap', async () => {
        const store = storeWith(1, 2);
        const p = (await make(store)).id;
        await make(store, p);
        await make(store, p);
        await expect(make(store, p)).rejects.toMatchObject({
            name: 'OrchestrationLimitError',
            limit: 'children',
            max: 2,
        });
        expect(await childCount(db.sql, p)).toBe(2);
    });

    it('answers a replayed child without counting it again', async () => {
        const store = storeWith(1, 1);
        const p = (await make(store)).id;
        const first = await make(store, p, 'k-0000001');
        const again = await make(store, p, 'k-0000001');
        expect(again).toMatchObject({ id: first.id, replayed: true });
        expect(await childCount(db.sql, p)).toBe(1);
    });
});
