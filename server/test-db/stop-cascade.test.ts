import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { createAskerCascadeStore } from '../src/orchestration/asker-cascade.js';
import { createStopCascadeStore } from '../src/orchestration/stop-cascade.js';
import { createTaskWaitStore } from '../src/orchestration/wait-pass.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, expireLease } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, readMethods, runControlMethods, threadActionMethods, workerMethods);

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
        return createStopCascadeStore({
            sql: options.sql ?? db.sql,
            orgId: ORG,
            stopBelow: options.stopBelow ?? ((id, by) => jobs.stopBelow(id, by)),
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
            const top = await runningTop();
            const [issued] = await db.sql<{ lease_token: string }[]>`
                update job set lease_token = gen_random_uuid() where org_id = ${ORG} and id = ${top}
                returning lease_token`;
            const lease = issued!.lease_token;
            const child = await childOf(top);
            const grandchild = await childOf(child, { status: 'running', lease: 'live' });
            await end(top, lease);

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

    it('keeps the new wait of a thread a person followed up while the old stop was working', async () => {
        const top = await runningTop();
        const thread = await childOf(top, { status: 'succeeded', finishedMinutesAgo: 1 });
        await db.sql`
            insert into workflow_wait (org_id, root_job_id, reason, repo, pr_number)
            values (${ORG}, ${thread}, 'review', 'acme/widgets', 1)`;
        await store().stop(top, USER.id);
        // A transaction holds the thread's root, as a follow-up in flight does; the cascade has to wait for it.
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let begun!: () => void;
        const started = new Promise<void>((resolve) => {
            begun = resolve;
        });
        const person = db.sql.begin(async (tx) => {
            await tx`select id from job where org_id = ${ORG} and id = ${thread} for no key update`;
            begun();
            await held;
            // The person's follow-up: a run created after the stop, now the newest of the thread.
            await craftJob({ sql: tx, org: ORG, author: USER.id }, { parent: thread, status: 'queued' });
        });
        await started;

        const pass = cascadeOf().run();
        await new Promise((resolve) => setTimeout(resolve, 300));
        release();
        await person;
        await pass;

        const [wait] = await db.sql<{ cancelled_at: Date | null }[]>`
            select cancelled_at from workflow_wait where org_id = ${ORG} and root_job_id = ${thread}`;
        expect(wait!.cancelled_at).toBeNull();
    });

    it('tries a newer fence though older ones keep failing', async () => {
        const failing: string[] = [];
        for (let i = 0; i < 3; i += 1) {
            const top = await runningTop();
            failing.push(await childOf(top));
            await store().stop(top, USER.id);
        }
        const newer = await runningTop();
        const child = await childOf(newer);
        await store().stop(newer, USER.id);
        const jobs = store();
        const cascade = createStopCascadeStore({
            sql: db.sql,
            orgId: ORG,
            fencesPerPass: 2,
            stopBelow: async (id, by) => {
                if (failing.includes(id)) throw new Error('this one keeps failing');
                return jobs.stopBelow(id, by);
            },
        });

        await cascade.run();
        await cascade.run();

        expect((await statusOf(child)).status).toBe('stopped');
        expect((await fenceOf(newer)).cascaded_at).not.toBeNull();
        for (const id of failing) expect((await statusOf(id)).status).toBe('queued');
    });

    it('leaves the fences of a pass whose budget is spent for the next pass', async () => {
        const tops: string[] = [];
        const children: string[] = [];
        for (let i = 0; i < 3; i += 1) {
            const top = await runningTop();
            tops.push(top);
            children.push(await childOf(top));
            await store().stop(top, USER.id);
        }
        const jobs = store();
        const clock = { t: 0 };
        const cascade = createStopCascadeStore({
            sql: db.sql,
            orgId: ORG,
            passBudgetMs: 100,
            now: () => clock.t,
            stopBelow: async (id, by) => {
                clock.t += 150;
                return jobs.stopBelow(id, by);
            },
        });

        expect(await cascade.run()).toEqual({ stopped: 1, closed: 1, open: 2 });
        const stoppedNow = async () =>
            (await Promise.all(children.map(async (id) => (await statusOf(id)).status))).filter(
                (status) => status === 'stopped'
            ).length;
        expect(await stoppedNow()).toBe(1);

        clock.t = 0;
        await cascade.run();
        clock.t = 0;
        await cascade.run();
        expect(await stoppedNow()).toBe(3);
        for (const top of tops) expect((await fenceOf(top)).cascaded_at).not.toBeNull();
    });

    it('a slow fence that fails each time does not starve the one after it', async () => {
        const slow = await runningTop();
        const slowChild = await childOf(slow);
        await store().stop(slow, USER.id);
        const next = await runningTop();
        const nextChild = await childOf(next);
        await store().stop(next, USER.id);
        const jobs = store();
        const clock = { t: 0 };
        const cascade = createStopCascadeStore({
            sql: db.sql,
            orgId: ORG,
            passBudgetMs: 100,
            now: () => clock.t,
            stopBelow: async (id, by) => {
                if (id === slowChild) {
                    clock.t += 150;
                    throw new Error('this one is slow and fails');
                }
                return jobs.stopBelow(id, by);
            },
        });

        await cascade.run();
        clock.t = 0;
        await cascade.run();

        expect((await statusOf(nextChild)).status).toBe('stopped');
        expect((await statusOf(slowChild)).status).toBe('queued');
    });

    it('runFor works the fence of the run alone', async () => {
        const mine = await runningTop();
        const mineChild = await childOf(mine);
        const other = await runningTop();
        const otherChild = await childOf(other);
        await store().stop(mine, USER.id);
        await store().stop(other, USER.id);

        expect(await cascadeOf().runFor(mine)).toMatchObject({ stopped: 1, closed: 1 });

        expect((await statusOf(mineChild)).status).toBe('stopped');
        expect((await statusOf(otherChild)).status).toBe('queued');
    });

    describe('the stop of a run cancels the waits of its thread inside the transaction that stops it', () => {
        /** A store whose PR store reports every cancel made outside a transaction: a gap a follow-up can slip into. */
        const watched = () => {
            const outside: string[] = [];
            const real = createPrLifecycleStore({ sql: db.sql, orgId: ORG });
            const prs = {
                ...real,
                cancelWaitsForRoot: (...args: Parameters<typeof real.cancelWaitsForRoot>) => {
                    if (args[2] === undefined) outside.push(args[0]);
                    return real.cancelWaitsForRoot(...args);
                },
            };
            return { outside, jobs: jobStoreOf({ sql: db.sql, orgId: ORG, prs }) };
        };
        const openWait = (root: string) =>
            db.sql`
                insert into workflow_wait (org_id, root_job_id, reason, repo, pr_number)
                values (${ORG}, ${root}, 'review', 'acme/widgets', 1)`;
        const waitCancelled = async (root: string) =>
            (
                await db.sql<{ cancelled_at: Date | null }[]>`
                    select cancelled_at from workflow_wait where org_id = ${ORG} and root_job_id = ${root}`
            )[0]!.cancelled_at !== null;

        it('through stopBelow', async () => {
            const top = await runningTop();
            const thread = await childOf(top, { status: 'running', lease: 'expired' });
            await openWait(thread);
            await store().stop(top, USER.id);
            const { outside, jobs } = watched();

            await jobs.stopBelow(thread, USER.id);

            expect(outside).toEqual([]);
            expect(await waitCancelled(thread)).toBe(true);
        });

        it('through a person’s stop', async () => {
            const thread = await craft({ status: 'running', lease: 'expired' });
            await openWait(thread);
            const { outside, jobs } = watched();

            await jobs.stop(thread, USER.id);

            expect(outside).toEqual([]);
            expect(await waitCancelled(thread)).toBe(true);
        });
    });

    describe('a stop cancels the durable waits of the thread (210)', () => {
        /** A pending wait of `root`'s coordinator, registered by `by` (its run), for the requests `awaited`. */
        const waitOf = async (root: string, awaited: string[], by = root) =>
            (
                await db.sql<{ id: string }[]>`
                    insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
                    values (${ORG}, ${root}, ${by}, ${root}, ${awaited}::uuid[], 'all', now() + interval '1 hour')
                    returning id`
            )[0]!.id;
        /** A request the coordinator asked, already answered: the wait would resolve if nothing cancelled it. */
        const answered = async (coordinator: string) => {
            const id = await childOf(coordinator, { status: 'running', lease: 'live' });
            await db.sql`update job set request_parent_root_job_id = ${coordinator} where org_id = ${ORG} and id = ${id}`;
            await db.sql`update job set status = 'succeeded', finished_at = now() where org_id = ${ORG} and id = ${id}`;
            return id;
        };
        const stateOf = async (id: string) =>
            (
                await db.sql<{ state: string; cancel_reason: string | null }[]>`
                    select state, cancel_reason from task_wait where org_id = ${ORG} and id = ${id}`
            )[0]!;
        const waits = () => createTaskWaitStore({ sql: db.sql, orgId: ORG, githubApp: false });
        const runsOf = async (root: string) =>
            (await db.sql<{ id: string }[]>`select id from job where org_id = ${ORG} and root_job_id = ${root}`).length;
        const leased = async (id: string) =>
            (
                await db.sql<{ lease_token: string }[]>`
                    update job set lease_token = gen_random_uuid() where org_id = ${ORG} and id = ${id}
                    returning lease_token`
            )[0]!.lease_token;

        it('a stop of a coordinator that still runs cancels its waits, and nothing starts after it parks', async () => {
            const top = await runningTop();
            const lease = await leased(top);
            const wait = await waitOf(top, [await answered(top)]);

            expect(await store().stop(top, USER.id)).toMatchObject({ result: 'requested' });
            expect(await stateOf(wait)).toEqual({ state: 'cancelled', cancel_reason: 'stopped' });

            expect(await store().suspend(top, lease)).toMatchObject({ result: 'ok' });
            expect(await waits().resolve(25)).toMatchObject({ resolved: 0 });
            expect(await runsOf(top)).toBe(1);
            expect(await stateOf(wait)).toEqual({ state: 'cancelled', cancel_reason: 'stopped' });
        });

        it('the same with the wait left pending, as an older replica leaves it', async () => {
            const top = await runningTop();
            const lease = await leased(top);
            const wait = await waitOf(top, [await answered(top)]);
            expect(await store().stop(top, USER.id)).toMatchObject({ result: 'requested' });
            // An older replica knows no wait: it stops the run and leaves the wait as it was.
            await db.sql`
                update task_wait set state = 'pending', cancel_reason = null, settled_at = null
                where org_id = ${ORG} and id = ${wait}`;
            await store().suspend(top, lease);

            expect(await waits().resolve(25)).toMatchObject({ resolved: 0, cancelled: 1 });
            expect(await stateOf(wait)).toEqual({ state: 'cancelled', cancel_reason: 'stopped' });
            expect(await runsOf(top)).toBe(1);
        });

        it('a stop of a waiting coordinator cancels its waits and reaches the tasks below', async () => {
            const top = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            const below = await childOf(top, { status: 'running', lease: 'live' });
            const wait = await waitOf(top, [below]);

            expect(await store().stop(top, USER.id)).toEqual({ result: 'stopped' });

            expect(await stateOf(wait)).toEqual({ state: 'cancelled', cancel_reason: 'stopped' });
            expect(await fenceOf(top)).toMatchObject({ cascaded_at: null });
            await cascadeOf().run();
            expect((await statusOf(below)).cancel_requested_at).not.toBeNull();
        });

        it('an earlier run of a thread that has a running one: the stop answers as before', async () => {
            const root = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            await craft({ root, parent: root, status: 'running', lease: 'live' });
            const wait = await waitOf(root, [randomUUID()]);

            expect(await store().stop(root, USER.id)).toEqual({ result: 'conflict', status: 'succeeded' });
            expect(await stateOf(wait)).toEqual({ state: 'pending', cancel_reason: null });
        });

        it('a stop that commits first: the pass resolves nothing', async () => {
            const top = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            const wait = await waitOf(top, [await answered(top)]);
            expect(await store().stop(top, USER.id)).toEqual({ result: 'stopped' });
            expect(await waits().resolve(25)).toMatchObject({ resolved: 0 });
            expect(await runsOf(top)).toBe(1);
            expect(await stateOf(wait)).toEqual({ state: 'cancelled', cancel_reason: 'stopped' });
        });

        it('a stop of a finished task without a wait is still a conflict (guard)', async () => {
            const done = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            expect(await store().stop(done, USER.id)).toEqual({ result: 'conflict', status: 'succeeded' });
            expect((await db.sql`select 1 from task_stop where org_id = ${ORG} and root_job_id = ${done}`).length).toBe(
                0
            );
        });
    });

    it('is not removed with its fence open and a child running, and the cascade still finishes', async () => {
        const top = await craft({ status: 'running', lease: 'expired' });
        const child = await childOf(top, { status: 'running', lease: 'live' });
        expect(await store().stop(top, USER.id)).toEqual({ result: 'stopped' });
        expect((await fenceOf(top)).cascaded_at).toBeNull();

        // A task keeps everything below it: the coordinator stays, and with it the fence and the link.
        expect(await store().removeThread(top, USER.id)).toBe('conflict');
        const [kept] = await db.sql`select 1 from job where org_id = ${ORG} and id = ${top}`;
        expect(kept).toBeDefined();
        expect((await fenceOf(top)).cascaded_at).toBeNull();

        expect(await cascadeOf().run()).toMatchObject({ closed: 1, open: 0 });
        expect((await statusOf(child)).cancel_requested_at).not.toBeNull();
        expect((await fenceOf(top)).cascaded_at).not.toBeNull();
    });

    /**
     * The asker cascade (204): a subtask ends with the run that asked for it. Rows are written directly: the source and the
     * asker are fixed once a row is made.
     */
    describe('the asker cascade', () => {
        const insertRun = async (over: {
            root?: string;
            status?: string;
            source?: string;
            asker?: string | null;
            lease?: 'live' | 'expired';
        }) => {
            const id = randomUUID();
            await db.sql`
                insert into job (org_id, id, command, status, root_job_id, created_by, execution_user_id, repo,
                                 lease_expires_at, source_root_job_id, asked_by_job_id, finished_at)
                values (${ORG}, ${id}, 'sub', ${over.status ?? 'queued'}, ${over.root ?? id}, ${USER.id}, ${USER.id},
                        'acme/widgets',
                        ${over.lease === 'live' ? db.sql`now() + interval '5 minutes'` : db.sql`now() - interval '1 second'`},
                        ${over.source ?? null}, ${over.asker ?? null},
                        ${['succeeded', 'failed', 'dead', 'stopped'].includes(over.status ?? '') ? db.sql`now()` : null})
            `;
            return id;
        };
        /** A subtask root of `source` asked for by `asker`. */
        const subtaskOf = (source: string, asker: string | null, status = 'queued') =>
            insertRun({ source, asker, status, lease: status === 'running' ? 'live' : 'expired' });
        const askerCascade = (over: Partial<Parameters<typeof createAskerCascadeStore>[0]> = {}) => {
            const jobs = store();
            return createAskerCascadeStore({
                sql: db.sql,
                orgId: ORG,
                stopBelow: (id, by) => jobs.stopBelow(id, by),
                ...over,
            });
        };

        it.each(['succeeded', 'failed', 'stopped', 'dead'])('ends when the asker’s run is %s', async (ended) => {
            const source = await craft({ status: 'running', lease: 'live' });
            const asker = await craft({ status: 'running', lease: 'live', root: source });
            const queued = await subtaskOf(source, asker);
            const running = await subtaskOf(source, asker, 'running');
            expect(await askerCascade().run()).toEqual({ stopped: 0, failed: 0 });
            await db.sql`update job set status = ${ended}, finished_at = now() where org_id = ${ORG} and id = ${asker}`;

            expect(await askerCascade().run()).toEqual({ stopped: 2, failed: 0 });
            expect((await statusOf(queued)).status).toBe('stopped');
            expect((await statusOf(running)).cancel_requested_at).not.toBeNull();
            // No fence of its own is written: nothing below the subtask is covered by a stop above.
            expect((await db.sql`select 1 from task_stop where org_id = ${ORG}`).length).toBe(0);
            // And a second pass leaves the run alone that was already asked to stop.
            expect(await askerCascade().run()).toEqual({ stopped: 0, failed: 0 });
        });

        it('ends when the asker’s workflow goes on with another step, or the coordinator is woken into a new run', async () => {
            const source = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            const first = await craft({ status: 'succeeded', finishedMinutesAgo: 1, root: source, parent: source });
            const sub = await subtaskOf(source, first);
            // The next step is a new run of the same thread, queued and going: the earlier run is what was asked.
            await craft({ status: 'running', lease: 'live', root: source, parent: first });
            expect(await askerCascade().run()).toMatchObject({ stopped: 1 });
            expect((await statusOf(sub)).status).toBe('stopped');
        });

        it('goes on while the asker is queued or running again, after a lost runner', async () => {
            const source = await craft({ status: 'running', lease: 'expired' });
            const sub = await subtaskOf(source, source, 'running');
            for (const status of ['queued', 'running']) {
                await db.sql`update job set status = ${status} where org_id = ${ORG} and id = ${source}`;
                expect(await askerCascade().run()).toEqual({ stopped: 0, failed: 0 });
                expect(await statusOf(sub)).toMatchObject({ status: 'running', cancel_requested_at: null });
            }
        });

        it('ends a continuation of the subtask itself with the first asker, and not a person’s follow-up', async () => {
            const source = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            const asker = await craft({ status: 'succeeded', finishedMinutesAgo: 1, root: source, parent: source });
            const sub = await subtaskOf(source, asker, 'succeeded');
            const continuation = await insertRun({ root: sub, asker });
            const personal = await insertRun({ root: sub, asker: null });

            expect(await askerCascade().run()).toEqual({ stopped: 1, failed: 0 });
            expect((await statusOf(continuation)).status).toBe('stopped');
            expect((await statusOf(personal)).status).toBe('queued');
        });

        it('keeps to a time budget, leaving the rest for the next pass', async () => {
            const source = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            const ended = await craft({ status: 'failed', finishedMinutesAgo: 1, root: source, parent: source });
            const subs = [
                await subtaskOf(source, ended),
                await subtaskOf(source, ended),
                await subtaskOf(source, ended),
            ];
            const jobs = store();
            const clock = { t: 0 };
            const cascade = askerCascade({
                passBudgetMs: 100,
                now: () => clock.t,
                stopBelow: async (id, by) => {
                    clock.t += 150;
                    return jobs.stopBelow(id, by);
                },
            });
            expect(await cascade.run()).toEqual({ stopped: 1, failed: 0 });
            clock.t = 0;
            await cascade.run();
            clock.t = 0;
            await cascade.run();
            for (const id of subs) expect((await statusOf(id)).status).toBe('stopped');
        });

        it('queues the reclaim of a freed source even when the stops used up the budget', async () => {
            const source = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            await db.sql`update job set done_at = now() where org_id = ${ORG} and id = ${source}`;
            const ended = await craft({ status: 'failed', finishedMinutesAgo: 1, root: source, parent: source });
            // A subtask that stopped without a verdict that queued the reclaim: it is over, and nothing asks for the files.
            await insertRun({ source, asker: ended, status: 'stopped' });
            const asked = await subtaskOf(source, ended);
            const jobs = store();
            const clock = { t: 0 };
            const cascade = askerCascade({
                passBudgetMs: 100,
                now: () => clock.t,
                stopBelow: async (id, by) => {
                    clock.t += 150;
                    return jobs.stopBelow(id, by);
                },
            });
            await cascade.run();
            expect((await statusOf(asked)).status).toBe('stopped');
            const queued = await db.sql`select 1 from task_reclaim where org_id = ${ORG} and root_job_id = ${source}`;
            expect(queued).toHaveLength(1);
        });

        it('a freed source that fails each time does not keep the next one from its turn', async () => {
            const freed = async (minutesAgo: number) => {
                const source = await craft({ status: 'succeeded', finishedMinutesAgo: minutesAgo });
                await db.sql`
                    update job set done_at = now(), created_at = now() - make_interval(mins => ${minutesAgo})
                    where org_id = ${ORG} and id = ${source}`;
                const ended = await craft({ status: 'failed', finishedMinutesAgo: 1, root: source, parent: source });
                await insertRun({ source, asker: ended, status: 'stopped' });
                return source;
            };
            const stuck = await freed(20);
            const next = await freed(10);
            await db.sql.unsafe(`
                create function test_refuse_reclaim() returns trigger language plpgsql as
                $$ begin if new.root_job_id = '${stuck}' then raise exception 'stuck'; end if; return new; end $$;
                create trigger test_refuse_reclaim before insert on task_reclaim
                    for each row execute function test_refuse_reclaim()`);
            try {
                // Every look at the clock finds the budget spent, so a pass tries one source.
                const clock = { t: 0 };
                const cascade = askerCascade({ passBudgetMs: 1, now: () => (clock.t += 1000) });
                const queued = async () =>
                    (
                        await db.sql<{ root_job_id: string }[]>`
                            select root_job_id from task_reclaim where org_id = ${ORG} and root_job_id = any(${[stuck, next]}::uuid[])`
                    ).map((row) => row.root_job_id);
                await cascade.run();
                expect(await queued()).toEqual([]);
                await cascade.run();
                expect(await queued()).toEqual([next]);
            } finally {
                await db.sql.unsafe(
                    'drop trigger test_refuse_reclaim on task_reclaim; drop function test_refuse_reclaim()'
                );
            }
        });

        it('a slow run that fails each time does not starve the one after it', async () => {
            const source = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            const ended = await craft({ status: 'failed', finishedMinutesAgo: 1, root: source, parent: source });
            const slow = await subtaskOf(source, ended);
            const next = await subtaskOf(source, ended);
            const jobs = store();
            const clock = { t: 0 };
            const cascade = askerCascade({
                passBudgetMs: 100,
                now: () => clock.t,
                stopBelow: async (id, by) => {
                    if (id === slow) {
                        clock.t += 150;
                        throw new Error('this one is slow and fails');
                    }
                    return jobs.stopBelow(id, by);
                },
            });
            await cascade.run();
            clock.t = 0;
            await cascade.run();
            expect((await statusOf(next)).status).toBe('stopped');
            expect((await statusOf(slow)).status).toBe('queued');
        });

        it('changes nothing for a missing asker or a failed read, and one that cannot be stopped holds back no other', async () => {
            const source = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
            const missing = await subtaskOf(source, randomUUID());
            expect(await askerCascade().run()).toEqual({ stopped: 0, failed: 0 });
            expect((await statusOf(missing)).status).toBe('queued');

            const failing = new Proxy(db.sql, {
                apply: () => Promise.reject(new Error('the read failed')),
            }) as unknown as typeof db.sql;
            await expect(askerCascade({ sql: failing }).run()).rejects.toThrow('the read failed');
            expect((await statusOf(missing)).status).toBe('queued');

            const ended = await craft({ status: 'failed', finishedMinutesAgo: 1, root: source, parent: source });
            const first = await subtaskOf(source, ended);
            const second = await subtaskOf(source, ended);
            const jobs = store();
            const tally = await askerCascade({
                stopBelow: (id, by) => (id === first ? Promise.reject(new Error('busy')) : jobs.stopBelow(id, by)),
            }).run();
            expect(tally).toEqual({ stopped: 1, failed: 1 });
            expect((await statusOf(first)).status).toBe('queued');
            expect((await statusOf(second)).status).toBe('stopped');
        });
    });
});
