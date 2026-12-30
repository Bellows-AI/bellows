import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { createRequestResultStore } from '../src/orchestration/result-pass.js';
import { resultMethods } from '../src/db/jobs/job-store-results.js';
import { CallerClaimError } from '../src/db/jobs/caller-claim.js';
import { readRequestResult, ResultRefusedError } from '../src/db/request-result-store.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, startRow } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, resultMethods, runControlMethods, workerMethods);

const ORG = testOrg();
const USER = testUser('request-result');
const OK = { status: 'succeeded', exitCode: 0, output: 'ok' } as const;
const FAILED = { status: 'failed', exitCode: 1, output: 'no' } as const;
const PAYLOAD = { summary: 'two files need work', data: { files: ['a.ts', 'b.ts'] } };

interface ResultRow {
    request_job_id: string;
    job_id: string;
    claim_seq: string;
    status: string;
    state: string;
    reason: string | null;
    schema: string | null;
    payload: unknown;
}

describe.skipIf(!process.env.DATABASE_URL)('the final result of a request — database', () => {
    const db = useTestDb({ max: 8, orgs: [ORG], users: [USER] });
    const store = () => jobStoreOf({ sql: db.sql, orgId: ORG });
    const craft = (shape: Parameters<typeof craftJob>[1] = {}) =>
        craftJob({ sql: db.sql, org: ORG, author: USER.id }, shape);

    /** A run that starts a request a task asked for (or, with `asked: false`, a person). */
    const request = async (options: { asked?: boolean; status?: 'queued' | 'running' } = {}): Promise<string> => {
        const id = await craft({ status: options.status ?? 'running', lease: 'live' });
        await db.sql`
            update job set request_parent_root_job_id = ${options.asked === false ? null : randomUUID()}
            where org_id = ${ORG} and id = ${id}`;
        return id;
    };
    /** A run that continues `of`'s request on its thread: a workflow step, a wake's follow-up, a review. */
    const continuing = async (of: string, shape: Parameters<typeof craftJob>[1] = {}): Promise<string> => {
        const id = await craft({ ...shape, root: of });
        await db.sql`update job set request_job_id = ${of} where org_id = ${ORG} and id = ${id}`;
        return id;
    };
    const submit = (id: string, payload: object = PAYLOAD, schema = 'result/v1') =>
        db.sql`
            insert into result_submission (org_id, job_id, claim_seq, schema, payload, size_bytes)
            select org_id, id, claim_seq, ${schema}, ${db.sql.json(payload as never)}, 100
            from job where org_id = ${ORG} and id = ${id}`;
    const settle = async (id: string, status: 'succeeded' | 'failed' | 'dead' | 'stopped') => {
        await startRow(db.sql, id);
        await db.sql`update job set status = ${status}, finished_at = now() where org_id = ${ORG} and id = ${id}`;
    };
    const resultsOf = (id: string) =>
        db.sql<ResultRow[]>`
            select request_job_id, job_id, claim_seq::text, status, state, reason, schema, payload
            from request_result where org_id = ${ORG} and request_job_id = ${id}`;

    it('one final result per request', async () => {
        const first = await request();
        const next = await continuing(first, { status: 'queued' });
        await settle(first, 'succeeded');
        expect(await resultsOf(first)).toEqual([]);

        await submit(next);
        await settle(next, 'succeeded');
        const rows = await resultsOf(first);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ job_id: next, state: 'submitted', status: 'succeeded', payload: PAYLOAD });

        const [again] = await db.sql<{ wrote: boolean }[]>`select request_result_write(${ORG}, ${first}) as wrote`;
        expect(again!.wrote).toBe(false);
        expect(await resultsOf(first)).toHaveLength(1);
        await expect(
            db.sql`update request_result set state = 'none' where org_id = ${ORG} and request_job_id = ${first}`
        ).rejects.toThrow(/written once/);
    });

    it('an intermediate workflow step does not finalize', async () => {
        const step = await request();
        const successor = await db.sql.begin(async (tx) => {
            const id = await craftJob({ sql: tx, org: ORG, author: USER.id }, { root: step, status: 'queued' });
            await tx`update job set request_job_id = ${step} where org_id = ${ORG} and id = ${id}`;
            await tx`update job set status = 'succeeded', finished_at = now() where org_id = ${ORG} and id = ${step}`;
            return id;
        });
        expect(await resultsOf(step)).toEqual([]);

        await settle(successor, 'succeeded');
        expect(await resultsOf(step)).toMatchObject([{ job_id: successor, state: 'none' }]);
    });

    it.each([
        ['an open PR wait on the thread', 'wait'],
        ['a pending wake of a task below it', 'wake'],
        ['an unfinished task below it, at any depth', 'child'],
    ])('does not finalize while there is %s', async (_, kind) => {
        const id = await request();
        const below = async (parent: string, shape: Parameters<typeof craftJob>[1] = {}) => {
            const child = await craft(shape);
            await db.sql`update job set orchestrator_root_job_id = ${parent} where org_id = ${ORG} and id = ${child}`;
            return child;
        };
        if (kind === 'wait') {
            await db.sql`
                insert into workflow_wait (org_id, root_job_id, reason, repo, pr_number)
                values (${ORG}, ${id}, 'review', 'acme/widgets', 7)`;
        } else if (kind === 'wake') {
            const child = await below(id, { status: 'succeeded' });
            await db.sql`
                insert into orchestration_wake (org_id, child_job_id, claim_seq, child_root_job_id, parent_root_job_id, status)
                values (${ORG}, ${child}, 0, ${child}, ${id}, 'succeeded')`;
        } else {
            await below(await below(id, { status: 'succeeded' }), { status: 'queued' });
        }
        await settle(id, 'succeeded');
        expect(await resultsOf(id)).toEqual([]);
    });

    it('a late write by a stale claim is refused, and the newest submission of the run stands', async () => {
        const { id, lease } = await (async () => {
            const run = await request();
            const [row] = await db.sql<{ lease_token: string }[]>`
                update job set lease_token = gen_random_uuid(), claim_seq = 1 where org_id = ${ORG} and id = ${run}
                returning lease_token`;
            return { id: run, lease: row!.lease_token };
        })();
        const first = { jobId: id, claimSeq: 1 };
        await store().submitResult({ claim: first, schema: 'result/v1', payload: { summary: 'old' } });
        await db.sql`update job set claim_seq = 2 where org_id = ${ORG} and id = ${id}`;
        await expect(
            store().submitResult({ claim: first, schema: 'result/v1', payload: { summary: 'late' } })
        ).rejects.toBeInstanceOf(CallerClaimError);
        expect(lease).toBeTruthy();

        await settle(id, 'succeeded');
        expect(await resultsOf(id)).toMatchObject([
            { state: 'submitted', claim_seq: '1', payload: { summary: 'old' } },
        ]);

        const current = await request();
        await submit(current, { summary: 'old' });
        await db.sql`update job set claim_seq = claim_seq + 1 where org_id = ${ORG} and id = ${current}`;
        await submit(current, { summary: 'current' });
        await settle(current, 'succeeded');
        expect(await resultsOf(current)).toMatchObject([
            { state: 'submitted', claim_seq: '1', payload: { summary: 'current' } },
        ]);
    });

    it.each([
        ['stopped', 'stopped'],
        ['dead', 'dead'],
        ['failed', 'failed'],
    ] as const)('a %s run finalizes with its status', async (_, status) => {
        const id = await request();
        await settle(id, status);
        expect(await resultsOf(id)).toMatchObject([{ status, state: 'none', reason: null }]);
    });

    it('settles through the store: a finished and a failed run, with and without a submission', async () => {
        const done = await request();
        const [leased] = await db.sql<{ lease_token: string }[]>`
            update job set lease_token = gen_random_uuid() where org_id = ${ORG} and id = ${done} returning lease_token`;
        await submit(done);
        await store().complete(done, leased!.lease_token, OK);
        expect(await resultsOf(done)).toMatchObject([{ status: 'succeeded', state: 'submitted' }]);

        const broke = await request();
        const [held] = await db.sql<{ lease_token: string }[]>`
            update job set lease_token = gen_random_uuid() where org_id = ${ORG} and id = ${broke} returning lease_token`;
        await store().complete(broke, held!.lease_token, FAILED);
        expect(await resultsOf(broke)).toMatchObject([{ status: 'failed', state: 'none' }]);
    });

    it('records only a request a task asked for, or one that has a submission', async () => {
        const person = await request({ asked: false });
        await settle(person, 'succeeded');
        expect(await resultsOf(person)).toEqual([]);

        const submitted = await request({ asked: false });
        await submit(submitted);
        await settle(submitted, 'succeeded');
        expect(await resultsOf(submitted)).toMatchObject([{ state: 'submitted' }]);
    });

    it('a review that ends last does not answer: the newest run that is no review does', async () => {
        const id = await request();
        // A review is a root of its own that carries the review columns and continues the request it checks.
        const review = await craft({ status: 'queued' });
        await db.sql`
            update job set review_of = ${id}, request_job_id = ${id}, review_key = 'k', review_profile = 'p',
                           review_spec = '{}'::jsonb, review_revision = 'r', review_ref = 'ref'
            where org_id = ${ORG} and id = ${review}`;
        await submit(id);
        await settle(id, 'succeeded');
        expect(await resultsOf(id)).toEqual([]);

        await settle(review, 'failed');
        expect(await resultsOf(id)).toMatchObject([{ job_id: id, state: 'submitted' }]);
    });

    it('never fails the settle on odd data: the row says `none`, reason `internal`', async () => {
        const id = await request();
        // A submission whose schema violates the final row's own check must not make the settle fail.
        await db.sql`
            insert into result_submission (org_id, job_id, claim_seq, schema, payload, size_bytes)
            select org_id, id, claim_seq, repeat('x', 64), '{}'::jsonb, 2 from job where org_id = ${ORG} and id = ${id}`;
        await db.sql`alter table request_result add constraint request_result_odd check (schema is distinct from repeat('x', 64))`;
        try {
            await settle(id, 'succeeded');
        } finally {
            await db.sql`alter table request_result drop constraint request_result_odd`;
        }
        expect((await db.sql`select status from job where org_id = ${ORG} and id = ${id}`)[0]).toMatchObject({
            status: 'succeeded',
        });
        expect(await resultsOf(id)).toMatchObject([{ state: 'none', reason: 'internal' }]);
    });

    it('goes with the thread: removing the root removes the rows', async () => {
        const id = await request();
        await submit(id);
        await settle(id, 'succeeded');
        await db.sql`delete from job where org_id = ${ORG} and id = ${id}`;
        expect(await resultsOf(id)).toEqual([]);
        expect(await db.sql`select 1 from result_submission where org_id = ${ORG} and job_id = ${id}`).toHaveLength(0);
    });

    describe('a request that waits for others (210)', () => {
        const pass = () => createRequestResultStore({ sql: db.sql, orgId: ORG });
        /** A pending wait of `id`'s request, registered by its run, for requests that do not exist yet. */
        const waitOf = async (id: string) => {
            const [row] = await db.sql<{ id: string }[]>`
                insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
                select org_id, root_job_id, id, coalesce(request_job_id, id), array[gen_random_uuid()], 'all',
                       now() + interval '1 hour'
                from job where org_id = ${ORG} and id = ${id}
                returning id`;
            return row!.id;
        };
        const end = (wait: string, state: 'resolved' | 'cancelled') =>
            state === 'resolved'
                ? db.sql`
                    update task_wait set state = 'resolved', how = 'complete', settled_at = now()
                    where org_id = ${ORG} and id = ${wait}`
                : db.sql`
                    update task_wait set state = 'cancelled', cancel_reason = 'stopped', settled_at = now()
                    where org_id = ${ORG} and id = ${wait}`;

        it('a request that waits is not over, and is answered by the run after the wait', async () => {
            const first = await request();
            const wait = await waitOf(first);
            await settle(first, 'succeeded');
            expect(await resultsOf(first)).toEqual([]);

            const next = await continuing(first, { status: 'queued' });
            await end(wait, 'resolved');
            await settle(next, 'succeeded');
            expect(await resultsOf(first)).toMatchObject([{ job_id: next, status: 'succeeded' }]);
        });

        it('a cancelled wait lets the pass finish the request', async () => {
            const first = await request();
            const wait = await waitOf(first);
            await settle(first, 'succeeded');
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 0, failed: 0 });
            expect(await resultsOf(first)).toEqual([]);

            await end(wait, 'cancelled');
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 1, failed: 0 });
            expect(await resultsOf(first)).toMatchObject([{ job_id: first, state: 'none' }]);
        });

        it('a request stopped while it waited reads as stopped', async () => {
            const first = await request();
            const wait = await waitOf(first);
            await settle(first, 'succeeded');
            await end(wait, 'cancelled');
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 1, failed: 0 });

            // No run changed its status: the row says what the last run did, the read says what became of the request.
            expect(await resultsOf(first)).toMatchObject([{ status: 'succeeded' }]);
            const read = await readRequestResult(db.sql, ORG, first);
            expect(read).toMatchObject({ result: 'ok', answer: { state: 'none', status: 'stopped' } });
        });

        it('another request of the thread is answered meanwhile, when nothing below the thread is unfinished', async () => {
            const first = await request();
            await waitOf(first);
            await settle(first, 'succeeded');
            const second = await craft({ status: 'running', lease: 'live', root: first });
            await db.sql`
                update job set request_parent_root_job_id = ${randomUUID()}
                where org_id = ${ORG} and id = ${second}`;
            await settle(second, 'succeeded');
            expect(await resultsOf(second)).toMatchObject([{ job_id: second }]);
            expect(await resultsOf(first)).toEqual([]);
        });
    });

    describe('nothing requires an answer', () => {
        it('a run that submitted nothing ends `none`, whatever its status', async () => {
            for (const status of ['succeeded', 'failed'] as const) {
                const id = await request();
                await settle(id, status);
                expect(await resultsOf(id)).toMatchObject([{ status, state: 'none', reason: null, payload: null }]);
            }
        });

        it('a submission of another schema is an answer like any other', async () => {
            const id = await request();
            await submit(id, PAYLOAD, 'other/v1');
            await settle(id, 'succeeded');
            expect(await resultsOf(id)).toMatchObject([{ state: 'submitted', schema: 'other/v1' }]);
        });
    });

    describe('the pass over leftovers', () => {
        const pass = (sql = db.sql) => createRequestResultStore({ sql, orgId: ORG });
        const openWait = (root: string) =>
            db.sql`
                insert into workflow_wait (org_id, root_job_id, reason, repo, pr_number)
                values (${ORG}, ${root}, 'review', 'acme/widgets', 7)`;

        it('a cancelled wait finalizes the request', async () => {
            const id = await request();
            await openWait(id);
            await settle(id, 'succeeded');
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 0, failed: 0 });
            expect(await resultsOf(id)).toEqual([]);

            await db.sql`
                update workflow_wait set cancelled_at = now(), terminal_reason = 'closed'
                where org_id = ${ORG} and root_job_id = ${id}`;
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 1, failed: 0 });
            expect(await resultsOf(id)).toMatchObject([{ state: 'none', status: 'succeeded' }]);
        });

        it('a dropped wake finalizes the request', async () => {
            const id = await request();
            const child = await craft({ status: 'succeeded' });
            await db.sql`update job set orchestrator_root_job_id = ${id} where org_id = ${ORG} and id = ${child}`;
            await db.sql`
                insert into orchestration_wake (org_id, child_job_id, claim_seq, child_root_job_id, parent_root_job_id, status)
                values (${ORG}, ${child}, 0, ${child}, ${id}, 'succeeded')`;
            await settle(id, 'succeeded');
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 0, failed: 0 });

            await db.sql`update orchestration_wake set state = 'dropped', reason = 'task_done' where org_id = ${ORG}`;
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 1, failed: 0 });
            expect(await resultsOf(id)).toMatchObject([{ job_id: id, state: 'none' }]);
        });

        it('two replicas write one row', async () => {
            const ids = await Promise.all(Array.from({ length: 6 }, () => request()));
            for (const id of ids) await openWait(id);
            for (const id of ids) await settle(id, 'failed');
            await db.sql`update workflow_wait set cancelled_at = now() where org_id = ${ORG}`;

            const [a, b] = await Promise.all([pass().finalizeLeftovers(10), pass().finalizeLeftovers(10)]);

            expect(a!.failed + b!.failed).toBe(0);
            expect(a!.written + b!.written).toBeGreaterThanOrEqual(ids.length);
            const rows = await db.sql`select request_job_id from request_result where org_id = ${ORG}`;
            expect(rows).toHaveLength(ids.length);
        });

        it('a failed read writes nothing', async () => {
            const id = await request();
            await openWait(id);
            await settle(id, 'succeeded');
            await db.sql`update workflow_wait set cancelled_at = now() where org_id = ${ORG}`;
            const failing = new Proxy(db.sql, {
                apply: () => Promise.reject(new Error('the read failed')),
            }) as typeof db.sql;

            await expect(pass(failing).finalizeLeftovers(10)).rejects.toThrow('the read failed');
            expect(await resultsOf(id)).toEqual([]);
        });

        it('a person’s request that has a submission is found too', async () => {
            const id = await request({ asked: false });
            await submit(id);
            await openWait(id);
            await settle(id, 'succeeded');
            expect(await resultsOf(id)).toEqual([]);
            await db.sql`update workflow_wait set cancelled_at = now() where org_id = ${ORG} and root_job_id = ${id}`;
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 1, failed: 0 });
            expect(await resultsOf(id)).toMatchObject([{ state: 'submitted' }]);
        });

        it('keeps to its time budget and marks only the requests it tried, the least recently tried first', async () => {
            const ids = await Promise.all(Array.from({ length: 4 }, () => request()));
            for (const id of ids) await openWait(id);
            for (const id of ids) await settle(id, 'succeeded');
            await db.sql`update workflow_wait set cancelled_at = now() where org_id = ${ORG}`;
            // The clock runs out after two tries.
            let ticks = 0;
            const budgeted = createRequestResultStore({
                sql: db.sql,
                orgId: ORG,
                passBudgetMs: 100,
                now: () => (ticks++ < 5 ? 0 : 1_000),
            });
            const first = await budgeted.finalizeLeftovers(10);
            const marked =
                await db.sql`select id from job where org_id = ${ORG} and result_tried_at is not null and id = any(${ids})`;
            expect(first.written).toBe(marked.length);
            expect(marked.length).toBeLessThan(ids.length);
            // The next pass starts with the ones never tried.
            await pass().finalizeLeftovers(10);
            expect(await db.sql`select 1 from request_result where org_id = ${ORG}`).toHaveLength(ids.length);
        });

        it('marks a failed try, so a request that keeps failing goes last', async () => {
            const bad = await request();
            const good = await request();
            for (const id of [bad, good]) await openWait(id);
            for (const id of [bad, good]) await settle(id, 'succeeded');
            await db.sql`update workflow_wait set cancelled_at = now() where org_id = ${ORG}`;
            await db.sql`update job set created_at = now() - interval '1 hour' where org_id = ${ORG} and id = ${bad}`;
            await db.sql.unsafe(`create or replace function request_result_fail() returns trigger language plpgsql as $$
                begin raise exception 'forced' using errcode = '40P01'; end; $$`);
            await db.sql.unsafe(
                `create trigger request_result_fail before insert on request_result for each row when (new.request_job_id = '${bad}'::uuid) execute function request_result_fail()`
            );
            try {
                expect(await pass().finalizeLeftovers(10)).toMatchObject({ written: 1 });
                const [row] = await db.sql<
                    { tried: boolean }[]
                >`select result_tried_at is not null as tried from job where org_id = ${ORG} and id = ${bad}`;
                expect(row!.tried).toBe(true);
                expect(await resultsOf(bad)).toEqual([]);
                expect(await resultsOf(good)).toHaveLength(1);
            } finally {
                await db.sql`drop trigger request_result_fail on request_result`;
            }
        });

        it('a request that cannot be answered holds no place of one that can', async () => {
            const busy = await Promise.all(Array.from({ length: 3 }, () => request({ status: 'queued' })));
            const ready = await request();
            await settle(ready, 'succeeded');
            await db.sql`delete from request_result where org_id = ${ORG}`;
            // The older, unfinished requests come first by age; a limit of one must still reach the finished one.
            await db.sql`update job set created_at = now() - interval '1 hour' where org_id = ${ORG} and id = any(${busy})`;

            expect(await pass().finalizeLeftovers(1)).toEqual({ written: 1, failed: 0 });
            expect(await resultsOf(ready)).toHaveLength(1);
        });
    });

    describe('submitting', () => {
        const GOOD = { summary: 'looks right' };
        /** A running run with a live lease, a held lease token and the claim it runs under. */
        const running = async () => {
            const id = await request();
            const [row] = await db.sql<{ lease_token: string; claim_seq: string }[]>`
                update job set lease_token = gen_random_uuid(), claim_seq = 1 where org_id = ${ORG} and id = ${id}
                returning lease_token, claim_seq::text`;
            return { id, lease: row!.lease_token, claim: { jobId: id, claimSeq: Number(row!.claim_seq) } };
        };
        const stored = (id: string) =>
            db.sql<{ claim_seq: string; payload: unknown }[]>`
                select claim_seq::text, payload from result_submission where org_id = ${ORG} and job_id = ${id}
                order by claim_seq`;
        const version = async (root: string) => {
            const [row] = await db.sql<{ id: string }[]>`
                insert into artifact_version (org_id, name, version, media_type, size_bytes, sha256, body,
                                              producer_job_id, producer_root_job_id)
                values (${ORG}, 'plan', 1, 'text/markdown', 1, 'x', '#', ${root}, ${root}) returning id`;
            return row!.id;
        };

        it('the last submission of a claim wins', async () => {
            const { id, claim } = await running();
            await store().submitResult({ claim, schema: 'result/v1', payload: { summary: 'first' } });
            await store().submitResult({ claim, schema: 'result/v1', payload: GOOD });
            expect(await stored(id)).toEqual([{ claim_seq: '1', payload: GOOD }]);

            await settle(id, 'succeeded');
            expect(await resultsOf(id)).toMatchObject([{ state: 'submitted', payload: GOOD }]);
        });

        it('after a takeover the old claim is refused, and the new claim’s submission answers', async () => {
            const { id, claim } = await running();
            await store().submitResult({ claim, schema: 'result/v1', payload: { summary: 'old' } });
            await db.sql`update job set claim_seq = 2 where org_id = ${ORG} and id = ${id}`;

            await expect(store().submitResult({ claim, schema: 'result/v1', payload: GOOD })).rejects.toBeInstanceOf(
                CallerClaimError
            );
            expect((await stored(id)).map((row) => row.claim_seq)).toEqual(['1']);

            await store().submitResult({ claim: { jobId: id, claimSeq: 2 }, schema: 'result/v1', payload: GOOD });
            await settle(id, 'succeeded');
            expect(await resultsOf(id)).toMatchObject([{ claim_seq: '2', payload: GOOD }]);
        });

        it('an unreadable artifact is refused, and a readable one is kept as the lowercase id', async () => {
            const { id, claim } = await running();
            const stranger = await request();
            const foreign = await version(stranger);
            const own = await version(id);

            const refused = store().submitResult({
                claim,
                schema: 'result/v1',
                payload: { summary: 'x', artifacts: [foreign] },
            });
            await expect(refused).rejects.toMatchObject({ reason: 'artifact-unreadable' });
            await expect(refused).rejects.toBeInstanceOf(ResultRefusedError);
            expect(await stored(id)).toEqual([]);

            await store().submitResult({
                claim,
                schema: 'result/v1',
                payload: { summary: 'x', artifacts: [own.toUpperCase()] },
            });
            expect(await stored(id)).toMatchObject([{ payload: { artifacts: [own] } }]);
        });

        it.each([
            ['a payload that is not an object', [], 'not-object'],
            ['a field the schema does not have', { summary: 'x', extra: 1 }, 'unknown-field'],
            ['a verdict, which an answer does not carry', { summary: 'x', verdict: 'approved' }, 'unknown-field'],
            ['no summary', { data: {} }, 'bad-summary'],
            ['an artifact that is no id', { summary: 'x', artifacts: ['nope'] }, 'bad-artifacts'],
            ['data that is no object', { summary: 'x', data: 3 }, 'bad-data'],
            ['more than 64 KiB', { summary: 'x', data: { text: 'y'.repeat(70_000) } }, 'too-large'],
        ])('refuses %s at once, with the reason, and stores nothing', async (_, payload, reason) => {
            const { id, claim } = await running();
            await expect(store().submitResult({ claim, schema: 'result/v1', payload })).rejects.toMatchObject({
                reason,
            });
            expect(await stored(id)).toEqual([]);
        });

        it('refuses a schema it does not know', async () => {
            const { claim } = await running();
            await expect(store().submitResult({ claim, schema: 'other/v9', payload: GOOD })).rejects.toMatchObject({
                reason: 'unknown-schema',
            });
        });

        it.each([
            [
                'stopped',
                (id: string) => db.sql`update job set cancel_requested_at = now() where org_id = ${ORG} and id = ${id}`,
            ],
            ['settled', (id: string) => settle(id, 'succeeded')],
        ])('refuses a run that is %s', async (_, end) => {
            const { id, claim } = await running();
            await end(id);
            await expect(store().submitResult({ claim, schema: 'result/v1', payload: GOOD })).rejects.toBeInstanceOf(
                CallerClaimError
            );
            expect(await stored(id)).toEqual([]);
        });

        it('the runner’s door answers by its lease: stored, lost, stopping or missing', async () => {
            const { id, lease } = await running();
            const input = { schema: 'result/v1', payload: GOOD };
            expect(await store().submitResultLeased(id, lease, input)).toMatchObject({
                result: 'ok',
                submitted: { claimSeq: 1 },
            });
            expect(await store().submitResultLeased(id, randomUUID(), input)).toEqual({ result: 'lost' });
            expect(await store().submitResultLeased(randomUUID(), lease, input)).toEqual({ result: 'missing' });
            await db.sql`update job set cancel_requested_at = now() where org_id = ${ORG} and id = ${id}`;
            expect(await store().submitResultLeased(id, lease, input)).toEqual({ result: 'stopping' });
        });
    });

    describe('a workflow whose last step runs no agent', () => {
        /** A thread that walks `fix` (an agent) and `verify` (no agent), as the merge-conflict repair does. */
        const walk = async () => {
            const first = await request();
            await db.sql`
                update job set workflow_snapshot = '{"nodes":[{"name":"fix","agent":true},{"name":"again","agent":true},{"name":"verify","agent":false}]}'::jsonb,
                               workflow_node = 'fix', mode = 'workflow'
                where org_id = ${ORG} and id = ${first}`;
            const step = async (node: string, status: 'queued' | 'running' = 'queued') => {
                const id = await continuing(first, { status });
                await db.sql`update job set workflow_node = ${node}, mode = 'workflow' where org_id = ${ORG} and id = ${id}`;
                return id;
            };
            return { first, step };
        };

        it('takes the status from the last run and the submission from the newest run that has an agent', async () => {
            const { first, step } = await walk();
            const verify = await step('verify');
            await submit(first);
            await settle(first, 'succeeded');
            await settle(verify, 'failed');
            expect(await resultsOf(first)).toMatchObject([
                { job_id: verify, status: 'failed', state: 'submitted', payload: PAYLOAD },
            ]);
        });

        it('reads the summary from the newest run that has an agent, the status staying the last run’s', async () => {
            const { first, step } = await walk();
            const verify = await step('verify');
            await db.sql`update job set summary = 'repaired the conflict' where org_id = ${ORG} and id = ${first}`;
            await db.sql`update job set summary = 'verify ran' where org_id = ${ORG} and id = ${verify}`;
            await settle(first, 'succeeded');
            await settle(verify, 'failed');
            expect(await store().requestResult(first)).toMatchObject({
                result: 'ok',
                answer: {
                    state: 'none',
                    submitted: false,
                    status: 'failed',
                    jobId: verify,
                    summary: 'repaired the conflict',
                },
            });
        });

        it('an agent step followed by another agent step does not answer for it', async () => {
            const { first, step } = await walk();
            const again = await step('again');
            const verify = await step('verify');
            await submit(first);
            await settle(first, 'succeeded');
            await settle(again, 'succeeded');
            await settle(verify, 'succeeded');
            expect(await resultsOf(first)).toMatchObject([
                { status: 'succeeded', state: 'none', reason: null, payload: null },
            ]);
        });
    });

    describe('a failure that passes', () => {
        const withInsertFailing = async (code: string, settleIt: () => Promise<void>) => {
            await db.sql.unsafe(`
                create or replace function request_result_fail() returns trigger language plpgsql as $$
                begin raise exception 'forced' using errcode = '${code}'; end; $$`);
            await db.sql`create trigger request_result_fail before insert on request_result for each row when (new.reason is distinct from 'internal') execute function request_result_fail()`;
            try {
                await settleIt();
            } finally {
                await db.sql`drop trigger request_result_fail on request_result`;
            }
        };

        it.each(['40P01', '40001', '55P03', '53200'])(
            '%s writes nothing: the request is left to the pass',
            async (code) => {
                const id = await request();
                await withInsertFailing(code, () => settle(id, 'succeeded'));
                expect((await db.sql`select status from job where org_id = ${ORG} and id = ${id}`)[0]).toMatchObject({
                    status: 'succeeded',
                });
                expect(await resultsOf(id)).toEqual([]);
                expect(await createRequestResultStore({ sql: db.sql, orgId: ORG }).finalizeLeftovers(10)).toMatchObject(
                    {
                        written: 1,
                    }
                );
                expect(await resultsOf(id)).toMatchObject([{ state: 'none' }]);
            }
        );

        it('another error still writes `none` with the reason `internal`', async () => {
            const id = await request();
            await withInsertFailing('XX000', () => settle(id, 'succeeded'));
            expect(await resultsOf(id)).toMatchObject([{ state: 'none', reason: 'internal', status: 'succeeded' }]);
        });
    });
});
