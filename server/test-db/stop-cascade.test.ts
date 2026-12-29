import { describe, expect, it } from 'vitest';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { createStopCascadeStore } from '../src/orchestration/stop-cascade.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, expireLease } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, runControlMethods, workerMethods);

const ORG = testOrg();
const USER = testUser('stop-cascade');
const OK = { status: 'succeeded', exitCode: 0, output: 'ok' } as const;
const FAILED = { status: 'failed', exitCode: 1, output: 'no' } as const;

describe.skipIf(!process.env.DATABASE_URL)('the stop cascade — database', () => {
    const db = useTestDb({ max: 8, orgs: [ORG], users: [USER] });
    const store = () => jobStoreOf({ sql: db.sql, orgId: ORG });
    const craft = (shape: Parameters<typeof craftJob>[1] = {}) =>
        craftJob({ sql: db.sql, org: ORG, author: USER.id }, shape);
    /** A task below `parent`: a root of its own whose orchestrator is the parent's thread. */
    const childOf = async (parent: string, shape: Parameters<typeof craftJob>[1] = {}) => {
        const id = await craft(shape);
        await db.sql`update job set orchestrator_root_job_id = ${parent} where org_id = ${ORG} and id = ${id}`;
        return id;
    };
    const cascadeOf = (
        options: { sql?: typeof db.sql; stopBelow?: (id: string, by: string | null) => Promise<unknown> } = {}
    ) => {
        const jobs = store();
        const prs = createPrLifecycleStore({ sql: db.sql, orgId: ORG });
        return createStopCascadeStore({
            sql: options.sql ?? db.sql,
            orgId: ORG,
            stopBelow: options.stopBelow ?? ((id, by) => jobs.stopBelow(id, by)),
            cancelWaits: (root, reason, by) => prs.cancelWaitsForRoot(root, reason, undefined, by),
        });
    };
    const statusOf = async (id: string) =>
        (
            await db.sql<{ status: string; cancel_requested_at: Date | null; stopped_by: string | null }[]>`
                select status, cancel_requested_at, stopped_by from job where org_id = ${ORG} and id = ${id}`
        )[0]!;
    const fenceOf = async (root: string) =>
        (
            await db.sql<{ cascaded_at: Date | null; revision: string }[]>`
                select cascaded_at, revision::text from task_stop where org_id = ${ORG} and root_job_id = ${root}`
        )[0]!;
    /** A queued review of `of`: a root of its own that carries the review columns. */
    const reviewOf = async (of: string) => {
        const id = await craft();
        await db.sql`
            update job set review_of = ${of}, review_key = 'k', review_profile = 'p', review_spec = '{}'::jsonb,
                           review_revision = 'r', review_ref = 'ref'
            where org_id = ${ORG} and id = ${id}`;
        return id;
    };
    const runningTop = () => craft({ status: 'running', lease: 'live' });

    it('stops queued, running and waiting runs three levels down', async () => {
        const top = await runningTop();
        const one = await childOf(top);
        const two = await childOf(one, { status: 'running', lease: 'live' });
        const three = await childOf(two);
        const waiting = await childOf(two, { status: 'succeeded', finishedMinutesAgo: 1 });
        await db.sql`
            insert into workflow_wait (org_id, root_job_id, reason, repo, pr_number)
            values (${ORG}, ${waiting}, 'review', 'acme/widgets', 1)`;
        await store().stop(top, USER.id);

        const tally = await cascadeOf().run();

        expect(tally).toMatchObject({ stopped: 3, closed: 1, open: 0 });
        expect(await statusOf(one)).toMatchObject({ status: 'stopped', stopped_by: USER.id });
        const running = await statusOf(two);
        expect(running.status).toBe('running');
        expect(running.cancel_requested_at).not.toBeNull();
        expect(await statusOf(three)).toMatchObject({ status: 'stopped', stopped_by: USER.id });
        const [wait] = await db.sql<{ cancelled_at: Date | null; terminal_reason: string | null }[]>`
            select cancelled_at, terminal_reason from workflow_wait where org_id = ${ORG} and root_job_id = ${waiting}`;
        expect(wait!.cancelled_at).not.toBeNull();
        expect(wait!.terminal_reason).toBe('task stopped');
        expect((await fenceOf(top)).cascaded_at).not.toBeNull();
    });

    describe('a coordinator that ends on its own stops nothing below', () => {
        const ENDINGS: [string, (id: string, lease: string) => Promise<unknown>][] = [
            ['finishes', (id, lease) => store().complete(id, lease, OK)],
            ['fails', (id, lease) => store().complete(id, lease, FAILED)],
            ['loses its lease', (id) => expireLease(db.sql, id)],
        ];
        it.each(ENDINGS)('when it %s', async (_, end) => {
            const top = await craft();
            const claimed = (await store().claim('worker', 60))!;
            expect(claimed.id).toBe(top);
            const child = await childOf(top);
            const grandchild = await childOf(child, { status: 'running', lease: 'live' });
            await end(top, claimed.leaseToken);

            expect(await cascadeOf().run()).toEqual({ stopped: 0, closed: 0, open: 0 });
            expect((await statusOf(child)).status).toBe('queued');
            expect(await statusOf(grandchild)).toMatchObject({ status: 'running', cancel_requested_at: null });
            expect((await db.sql`select 1 from task_stop where org_id = ${ORG}`).length).toBe(0);
        });
    });

    it('lets a run started after the stop go on', async () => {
        const top = await runningTop();
        const before = await childOf(top);
        await store().stop(top, USER.id);
        const after = await childOf(top);

        await cascadeOf().run();

        expect((await statusOf(before)).status).toBe('stopped');
        expect((await statusOf(after)).status).toBe('queued');
    });

    it('stops nothing on a failed read, and leaves the fence open', async () => {
        const top = await runningTop();
        const child = await childOf(top);
        await store().stop(top, USER.id);
        let failing = true;
        const flaky = new Proxy(db.sql, {
            apply(target, self, args: unknown[]) {
                if (failing) throw new Error('the read failed');
                return Reflect.apply(target, self, args);
            },
        });

        await expect(cascadeOf({ sql: flaky }).run()).rejects.toThrow('the read failed');
        expect((await statusOf(child)).status).toBe('queued');
        expect((await fenceOf(top)).cascaded_at).toBeNull();

        failing = false;
        expect(await cascadeOf({ sql: flaky }).run()).toMatchObject({ stopped: 1, closed: 1 });
        expect((await statusOf(child)).status).toBe('stopped');
    });

    it('finishes on a second pass after a crash between two children', async () => {
        const top = await runningTop();
        const children = [await childOf(top), await childOf(top)];
        await store().stop(top, USER.id);
        const jobs = store();
        let calls = 0;
        const crashing = cascadeOf({
            stopBelow: async (id, by) => {
                calls += 1;
                if (calls === 2) throw new Error('crash');
                return jobs.stopBelow(id, by);
            },
        });

        expect(await crashing.run()).toMatchObject({ stopped: 1, closed: 0, open: 1 });
        expect((await fenceOf(top)).cascaded_at).toBeNull();

        expect(await cascadeOf().run()).toMatchObject({ stopped: 1, closed: 1, open: 0 });
        for (const id of children) expect((await statusOf(id)).status).toBe('stopped');
    });

    it('stops each run once when two replicas run at once', async () => {
        const top = await runningTop();
        const children = await Promise.all(Array.from({ length: 6 }, () => childOf(top)));
        await store().stop(top, USER.id);
        const jobs = store();
        let stopped = 0;
        const counting = () =>
            cascadeOf({
                stopBelow: async (id, by) => {
                    const answer = await jobs.stopBelow(id, by);
                    if (typeof answer === 'object' && answer.result === 'stopped') stopped += 1;
                    return answer;
                },
            });

        await Promise.all([counting().run(), counting().run()]);

        expect(stopped).toBe(children.length);
        for (const id of children) expect((await statusOf(id)).status).toBe('stopped');
        expect((await fenceOf(top)).cascaded_at).not.toBeNull();
    });

    it('does not mark a newer stop done', async () => {
        const top = await runningTop();
        await childOf(top);
        await store().stop(top, USER.id);
        const jobs = store();
        const cascade = cascadeOf({
            stopBelow: async (id, by) => {
                // A second stop of the same task lands while the pass is working.
                await jobs.stop(top, USER.id);
                return jobs.stopBelow(id, by);
            },
        });

        expect(await cascade.run()).toMatchObject({ closed: 0, open: 1 });
        expect(await fenceOf(top)).toMatchObject({ cascaded_at: null, revision: '2' });

        expect(await cascadeOf().run()).toMatchObject({ closed: 1 });
        expect((await fenceOf(top)).cascaded_at).not.toBeNull();
    });

    it('a crash between the stop and its reviews: the next pass stops the reviews', async () => {
        const top = await craft({ status: 'running', lease: 'live' });
        const ownReview = await reviewOf(top);
        const child = await childOf(top, { status: 'stopped', finishedMinutesAgo: 1 });
        const childReview = await reviewOf(child);
        await store().stop(top, USER.id);

        await cascadeOf().run();

        expect((await statusOf(childReview)).status).toBe('stopped');
        expect((await statusOf(ownReview)).status).toBe('stopped');
        expect((await fenceOf(top)).cascaded_at).not.toBeNull();
    });
});
