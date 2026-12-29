import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, claimMethods, readMethods, runControlMethods);

const ORG = testOrg();
const USER = testUser('stop-below');

describe.skipIf(!process.env.DATABASE_URL)('the fence a stop records — database', () => {
    const db = useTestDb({ max: 6, orgs: [ORG], users: [USER] });
    const store = () => jobStoreOf({ sql: db.sql, orgId: ORG });
    const craft = (shape: Parameters<typeof craftJob>[1] = {}) =>
        craftJob({ sql: db.sql, org: ORG, author: USER.id }, shape);
    const fenceOf = async (root: string) => {
        const rows = await db.sql<
            { stopped_at: Date; stopped_by: string | null; revision: string; cascaded_at: Date | null }[]
        >`select stopped_at, stopped_by, revision::text, cascaded_at from task_stop where org_id = ${ORG} and root_job_id = ${root}`;
        return rows[0] ?? null;
    };

    it('records the fence in the transaction that stops the run', async () => {
        const queued = await craft();
        const running = await craft({ status: 'running', lease: 'live' });
        expect(await store().stop(queued, USER.id)).toEqual({ result: 'stopped' });
        expect(await store().stop(running, USER.id)).toMatchObject({ result: 'requested' });
        for (const id of [queued, running]) {
            expect(await fenceOf(id)).toMatchObject({ stopped_by: USER.id, revision: '1', cascaded_at: null });
        }
        // A stop that cannot take its row leaves no fence behind: both commit together or not at all.
        const top = await craft({ status: 'succeeded', finishedMinutesAgo: 2 });
        const held = await craft({ parent: top, status: 'running', lease: 'live' });
        await db.sql.begin(async (tx) => {
            await tx`select id from job where org_id = ${ORG} and id = ${held} for update`;
            await expect(store().stop(held, USER.id)).rejects.toMatchObject({ retryable: true });
        });
        expect(await fenceOf(top)).toBeNull();
    });

    it('records none when the run had already ended', async () => {
        const ended = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
        expect(await store().stop(ended, USER.id)).toEqual({ result: 'conflict', status: 'succeeded' });
        expect(await store().stop(randomUUID(), USER.id)).toBe('missing');
        expect(await fenceOf(ended)).toBeNull();
    });

    it('a second stop moves the fence forward', async () => {
        const running = await craft({ status: 'running', lease: 'live' });
        await store().stop(running, null);
        const first = (await fenceOf(running))!;
        await db.sql`update task_stop set cascaded_at = now() where org_id = ${ORG} and root_job_id = ${running}`;
        await store().stop(running, USER.id);
        const second = (await fenceOf(running))!;
        expect(second.stopped_at.getTime()).toBeGreaterThan(first.stopped_at.getTime());
        expect(second).toMatchObject({ revision: '2', cascaded_at: null, stopped_by: USER.id });
    });

    describe('the claim', () => {
        /** A stopped top, and a task below it created before the stop (`before`) or after it. */
        async function below(shape: Parameters<typeof craftJob>[1], when: 'before' | 'after' = 'before') {
            const top = await craft({ status: 'running', lease: 'live' });
            const make = async () => {
                const id = await craft(shape);
                await db.sql`update job set orchestrator_root_job_id = ${top} where org_id = ${ORG} and id = ${id}`;
                return id;
            };
            const early = when === 'before' ? await make() : null;
            await store().stop(top, USER.id);
            return { top, child: early ?? (await make()) };
        }
        const statusOf = async (id: string) =>
            (
                await db.sql<{ status: string; attempts: number }[]>`
                select status, attempts from job where org_id = ${ORG} and id = ${id}`
            )[0];

        it('settles a queued run below a stopped task at the claim, never handing it out', async () => {
            const { child } = await below({});
            expect(await store().claim('worker', 60)).toBeNull();
            expect(await statusOf(child)).toEqual({ status: 'stopped', attempts: 0 });
        });

        it('does not take over an expired run below', async () => {
            const { child } = await below({ status: 'running', lease: 'expired' });
            expect(await store().claim('worker', 60)).toBeNull();
            expect((await statusOf(child))?.status).toBe('stopped');
        });

        it('claims a run started after the stop', async () => {
            const { child } = await below({}, 'after');
            expect(await store().claim('worker', 60)).toMatchObject({ id: child });
        });
    });
});
