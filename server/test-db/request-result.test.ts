import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { createRequestResultStore } from '../src/orchestration/result-pass.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, startRow } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, runControlMethods, workerMethods);

const ORG = testOrg();
const USER = testUser('request-result');
const OK = { status: 'succeeded', exitCode: 0, output: 'ok' } as const;
const FAILED = { status: 'failed', exitCode: 1, output: 'no' } as const;
const PAYLOAD = { verdict: 'changes_requested', summary: 'two files need work' };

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

    /** A run that starts a request a task asked for (or, with `asked: false`, a person); `expected` is the schema it requires. */
    const request = async (
        options: { asked?: boolean; expected?: string; status?: 'queued' | 'running' } = {}
    ): Promise<string> => {
        const id = await craft({ status: options.status ?? 'running', lease: 'live' });
        await db.sql`
            update job set request_parent_root_job_id = ${options.asked === false ? null : randomUUID()},
                           expected_result = ${options.expected ?? null}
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

    it('a stale claim’s submission is ignored', async () => {
        const id = await request({ expected: 'result/v1' });
        await submit(id);
        await db.sql`update job set claim_seq = claim_seq + 1 where org_id = ${ORG} and id = ${id}`;
        await settle(id, 'succeeded');
        expect(await resultsOf(id)).toMatchObject([{ state: 'contract_error', reason: 'missing', payload: null }]);

        const current = await request({ expected: 'result/v1' });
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
        const id = await request({ expected: 'result/v1' });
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

    it('records only a request a task asked for, one with an expected schema, or one that has a submission', async () => {
        const person = await request({ asked: false });
        await settle(person, 'succeeded');
        expect(await resultsOf(person)).toEqual([]);

        const submitted = await request({ asked: false });
        await submit(submitted);
        await settle(submitted, 'succeeded');
        expect(await resultsOf(submitted)).toMatchObject([{ state: 'submitted' }]);

        const expecting = await request({ asked: false, expected: 'result/v1' });
        await settle(expecting, 'succeeded');
        expect(await resultsOf(expecting)).toMatchObject([{ state: 'contract_error', reason: 'missing' }]);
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

    describe('the pass over leftovers', () => {
        const pass = (sql = db.sql) => createRequestResultStore({ sql, orgId: ORG });
        const openWait = (root: string) =>
            db.sql`
                insert into workflow_wait (org_id, root_job_id, reason, repo, pr_number)
                values (${ORG}, ${root}, 'review', 'acme/widgets', 7)`;

        it('a cancelled wait finalizes the request', async () => {
            const id = await request({ expected: 'result/v1' });
            await openWait(id);
            await settle(id, 'succeeded');
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 0, failed: 0 });
            expect(await resultsOf(id)).toEqual([]);

            await db.sql`
                update workflow_wait set cancelled_at = now(), terminal_reason = 'closed'
                where org_id = ${ORG} and root_job_id = ${id}`;
            expect(await pass().finalizeLeftovers(10)).toEqual({ written: 1, failed: 0 });
            expect(await resultsOf(id)).toMatchObject([{ state: 'contract_error', reason: 'missing', status: 'succeeded' }]);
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
});
