import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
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

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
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
        expect(rows[0]).toMatchObject({ child_job_id: c, parent_root_job_id: p, status: 'succeeded', state: 'pending' });
        const [all] = await sql<{ n: number }[]>`select count(*)::int as n from orchestration_wake where org_id = ${ORG}`;
        expect(all!.n).toBe(1);
    });
});
