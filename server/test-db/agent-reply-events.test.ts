import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { useTestDb } from './harness.js';
import { testOrg } from './fixtures-accounts.js';
import { insertAgent, insertInvocation } from './fixtures-agent-replies.js';
import { craftJob } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * A thread's settle events: failed or dead heads also emit task.failed, stopped heads task.canceled, and every
 * settle event bumps the reply row of the thread's newest invocation (183).
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER_ORG = testOrg();
const WORKER = 'worker-1';
const LEASE_SECONDS = 300;
const db = useTestDb({ max: 4, orgs: [ORG, OTHER_ORG] });

let sql: Sql;
let store: JobSlices;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
});

async function queue(command = 'do the thing', repo: string | null = null): Promise<string> {
    const job = await store.create(command, null, { repo, executor: null });
    if (typeof job === 'string') throw new Error(job);
    return job.id;
}

const claim = async (): Promise<Claim> => {
    const c = await store.claim(WORKER, LEASE_SECONDS);
    if (!c) throw new Error('nothing was claimable');
    return c;
};

const age = (id: string) => sql`update job set lease_expires_at = now() where org_id = ${ORG} and id = ${id}`;

const succeeded = { status: 'succeeded', exitCode: 0, output: 'done' } as const;

/** Every column job_review_ck requires, so the row is a named-profile review of a caller. */
const asReview = (id: string) => sql`
    update job set review_of = ${randomUUID()}, review_key = 'k', review_profile = 'security',
        review_spec = '{}'::jsonb, review_revision = 'rev', review_ref = 'ref'
    where org_id = ${ORG} and id = ${id}
`;

const kindsOf = (id: string) =>
    sql<{ kind: string; reason: string | null }[]>`
        select kind, reason from notification_event where org_id = ${ORG} and job_id = ${id} order by kind
    `;

const replyOf = async (invocationId: string) => {
    const rows = await sql<
        {
            version: string;
            posted_version: string;
            failed_at: Date | null;
            attempts: number;
            comment_id: string | null;
        }[]
    >`
        select version, posted_version, failed_at, attempts, comment_id from agent_reply
        where org_id = ${ORG} and invocation_id = ${invocationId}
    `;
    return rows[0];
};

const countReplies = async () => {
    const [row] = await sql<{ n: number }[]>`select count(*)::int as n from agent_reply where org_id = ${ORG}`;
    return row!.n;
};

describe.skipIf(!enabled)('agent reply events — database', () => {
    it('a failed verdict emits task.blocked and task.failed', async () => {
        const id = await queue();
        const c = await claim();
        await store.complete(id, c.leaseToken, { status: 'failed', exitCode: 1, output: 'no', failureKind: 'timeout' });
        expect(await kindsOf(id)).toEqual([
            { kind: 'task.blocked', reason: 'timeout' },
            { kind: 'task.failed', reason: 'timeout' },
        ]);
    });

    it('a job retired dead emits task.blocked and task.failed', async () => {
        const id = await queue();
        await claim();
        await sql`update job set attempts = max_attempts where org_id = ${ORG} and id = ${id}`;
        await sql`update job set interruptions = (
            select coalesce(jsonb_agg(jsonb_build_object('at', now(), 'reason', 'lost', 'claimSeq', n)), '[]'::jsonb)
            from generate_series(1, 10) n) where org_id = ${ORG} and id = ${id}`;
        await age(id);
        expect(await store.claim(WORKER, 60)).toBeNull();
        expect(await store.get(id)).toMatchObject({ status: 'dead' });
        expect(await kindsOf(id)).toEqual([
            { kind: 'task.blocked', reason: 'dead' },
            { kind: 'task.failed', reason: 'dead' },
        ]);
    });

    it('a stop emits task.canceled from queued and from running', async () => {
        const queued = await queue();
        await store.stop(queued, null);
        expect(await store.get(queued)).toMatchObject({ status: 'stopped' });

        const running = await queue();
        const c = await claim();
        expect(c.id).toBe(running);
        await store.stop(running, null);
        await store.interrupt(running, c.leaseToken, { reason: 'stop', release: true });
        expect(await store.get(running)).toMatchObject({ status: 'stopped' });

        expect(await kindsOf(queued)).toEqual([{ kind: 'task.canceled', reason: null }]);
        expect(await kindsOf(running)).toEqual([{ kind: 'task.canceled', reason: null }]);
    });

    it('a superseded failed job and a succeeded job emit no failed event', async () => {
        const root = await craftJob(
            { sql, org: ORG, author: '' },
            { author: null, status: 'running', createdMinutesAgo: 1 }
        );
        await sql.begin(async (tx) => {
            await tx`insert into job (org_id, id, command, status, parent_job_id, root_job_id)
                values (${ORG}, ${randomUUID()}, 'next node', 'queued', ${root}, ${root})`;
            await tx`update job set status = 'failed', finished_at = now() where org_id = ${ORG} and id = ${root}`;
        });
        const review = await craftJob({ sql, org: ORG, author: '' }, { author: null, status: 'running' });
        await asReview(review);
        await sql`update job set status = 'failed', finished_at = now() where org_id = ${ORG} and id = ${review}`;
        const ok = await queue();
        await store.complete(ok, (await claim()).leaseToken, succeeded);

        for (const id of [root, review, ok]) {
            const kinds = (await kindsOf(id)).map((r) => r.kind);
            expect(kinds).not.toContain('task.failed');
            expect(kinds).not.toContain('task.canceled');
        }
    });

    it('a settle event of the invocation thread enqueues version 1', async () => {
        const agent = await insertAgent(sql, ORG);
        const id = await queue();
        const c = await claim();
        const inv = await insertInvocation(sql, ORG, agent, { rootJobId: id });
        await store.complete(id, c.leaseToken, succeeded);
        expect(await replyOf(inv)).toMatchObject({
            version: '1',
            posted_version: '0',
            failed_at: null,
            comment_id: null,
        });
    });

    it('a later settle event bumps the version and reopens a failed reply', async () => {
        const agent = await insertAgent(sql, ORG);
        const id = await queue();
        const c = await claim();
        const inv = await insertInvocation(sql, ORG, agent, { rootJobId: id });
        await store.complete(id, c.leaseToken, succeeded);
        await sql`update agent_reply set failed_at = now(), attempts = 4, posted_version = 1, last_error = 'target-forbidden'
            where org_id = ${ORG} and invocation_id = ${inv}`;
        const follow = await craftJob(
            { sql, org: ORG, author: '' },
            { author: null, status: 'running', createdMinutesAgo: 0 }
        );
        await sql`update job set parent_job_id = ${id}, root_job_id = ${id} where org_id = ${ORG} and id = ${follow}`;
        await sql`update job set status = 'failed', failure_kind = 'timeout', finished_at = now()
            where org_id = ${ORG} and id = ${follow}`;
        expect(await replyOf(inv)).toMatchObject({ version: '3', posted_version: '1', failed_at: null, attempts: 0 });
        const [row] = await sql<{ last_error: string | null }[]>`
            select last_error from agent_reply where org_id = ${ORG} and invocation_id = ${inv}`;
        expect(row!.last_error).toBeNull();
    });

    it('a thread without an invocation or a reply target enqueues nothing', async () => {
        const agent = await insertAgent(sql, ORG);
        const bare = await queue();
        await store.complete(bare, (await claim()).leaseToken, succeeded);
        const noTarget = await queue();
        const c = await claim();
        await insertInvocation(sql, ORG, agent, { rootJobId: noTarget, replyTarget: null });
        await store.complete(noTarget, c.leaseToken, succeeded);
        expect(await countReplies()).toBe(0);
    });

    it('question and cancel events enqueue and an admin action does not', async () => {
        const agent = await insertAgent(sql, ORG);
        const asked = await queue();
        const claimAsked = await claim();
        const inv = await insertInvocation(sql, ORG, agent, { rootJobId: asked });
        await sql`insert into job_question (org_id, job_id, question_id, attempt, claim_seq, lease_token, questions, state)
            values (${ORG}, ${asked}, 'q1', 1, 1, ${claimAsked.leaseToken}, ${sql.json([{ question: 'Which branch?' }])}, 'pending')`;
        expect(await replyOf(inv)).toMatchObject({ version: '1' });

        const stopped = await queue();
        const cs = await claim();
        const inv2 = await insertInvocation(sql, ORG, agent, { rootJobId: stopped });
        await store.stop(stopped, null);
        await store.interrupt(stopped, cs.leaseToken, { reason: 'stop', release: true });
        expect(await replyOf(inv2)).toMatchObject({ version: '1' });

        await sql`insert into notification_event (org_id, id, kind, job_id, root_job_id, command, action, occurred_at)
            values (${ORG}, ${randomUUID()}, 'task.admin_action', ${stopped}, ${stopped}, 'cmd', 'retry', now())`;
        expect(await replyOf(inv2)).toMatchObject({ version: '1' });
    });

    it('enqueues the reply of the newest invocation of the thread only', async () => {
        const agent = await insertAgent(sql, ORG);
        const id = await queue();
        const c = await claim();
        const first = await insertInvocation(sql, ORG, agent, { rootJobId: id });
        const second = await insertInvocation(sql, ORG, agent, { rootJobId: id });
        await sql`update agent_invocation set created_at = created_at + interval '1 second'
            where org_id = ${ORG} and id = ${second}`;
        await store.complete(id, c.leaseToken, succeeded);
        expect(await replyOf(second)).toMatchObject({ version: '1' });
        expect(await replyOf(first)).toBeUndefined();
    });

    it('enqueues nothing when the newest invocation has no reply target', async () => {
        const agent = await insertAgent(sql, ORG);
        const id = await queue();
        const c = await claim();
        const first = await insertInvocation(sql, ORG, agent, { rootJobId: id });
        const second = await insertInvocation(sql, ORG, agent, { rootJobId: id, replyTarget: null });
        await sql`update agent_invocation set created_at = created_at + interval '1 second'
            where org_id = ${ORG} and id = ${second}`;
        await store.complete(id, c.leaseToken, succeeded);
        expect(await replyOf(first)).toBeUndefined();
        expect(await replyOf(second)).toBeUndefined();
    });
});
