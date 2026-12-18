import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { startRevisionMethods } from '../src/db/jobs/job-store-start-revision.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, startRevisionMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/** A thread root records the commit its first starting claim began from, once; no other row does. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const AUTHOR = testUser('start-revision-author');
const WORKER = 'worker-1';
const LEASE_SECONDS = 60;
const HEAD = 'a1'.repeat(20);
const BASE = 'b2'.repeat(20);
const db = useTestDb({ orgs: [ORG], users: [AUTHOR], max: 4 });

let sql: Sql;
let store: JobSlices;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
});

async function queue(): Promise<string> {
    const created = await store.create('fix the flaky login test', AUTHOR.id, { repo: null, executor: null });
    if (typeof created === 'string') throw new Error(created);
    return created.id;
}

async function claim(): Promise<Claim> {
    const claimed = (await store.claim(WORKER, LEASE_SECONDS)) as Claim | null;
    if (!claimed) throw new Error('nothing was claimable');
    return claimed;
}

const revisionsOf = async (id: string) => {
    const [row] = await sql<{ start_revision: string | null; base_revision: string | null }[]>`
        select start_revision, base_revision from job where id = ${id}
    `;
    return row!;
};

describe.skipIf(!enabled)('the start commit on the root row', () => {
    it('records the start commit and base on the root under its lease', async () => {
        await queue();
        const root = await claim();
        expect(await store.recordStartRevision(root.id, root.leaseToken, { head: HEAD, base: BASE })).toEqual({
            result: 'ok',
        });
        expect(await revisionsOf(root.id)).toEqual({ start_revision: HEAD, base_revision: BASE });
    });

    it('keeps the first recording: a second write changes nothing', async () => {
        await queue();
        const root = await claim();
        await store.recordStartRevision(root.id, root.leaseToken, { head: HEAD, base: BASE });
        expect(await store.recordStartRevision(root.id, root.leaseToken, { head: BASE, base: HEAD })).toEqual({
            result: 'kept',
        });
        expect(await revisionsOf(root.id)).toEqual({ start_revision: HEAD, base_revision: BASE });
    });

    it('leaves a follow-up row untouched', async () => {
        const rootId = await queue();
        const first = await claim();
        await store.session(first.id, first.leaseToken, randomUUID());
        await store.complete(first.id, first.leaseToken, { status: 'succeeded', exitCode: 0, output: '' });
        const followUp = await store.createFollowUp(rootId, 'and more', AUTHOR.id);
        if (typeof followUp === 'string') throw new Error(followUp);
        const second = await claim();
        expect(second.id).toBe(followUp.id);
        expect(await store.recordStartRevision(second.id, second.leaseToken, { head: HEAD, base: BASE })).toEqual({
            result: 'kept',
        });
        expect(await revisionsOf(second.id)).toEqual({ start_revision: null, base_revision: null });
    });

    it('refuses a wrong lease and an unknown job, writing nothing', async () => {
        await queue();
        const root = await claim();
        expect(await store.recordStartRevision(root.id, randomUUID(), { head: HEAD, base: BASE })).toEqual({
            result: 'lost',
        });
        expect(await revisionsOf(root.id)).toEqual({ start_revision: null, base_revision: null });
        expect(await store.recordStartRevision(randomUUID(), randomUUID(), { head: HEAD, base: BASE })).toEqual({
            result: 'missing',
        });
    });
});
