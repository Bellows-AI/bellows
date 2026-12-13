import { randomUUID } from 'node:crypto';
import { invocationStatusOf } from '@factory-ai/core/contract';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createAgentReplyStore, type AgentReplyStore } from '../src/agent-replies/reply-store.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { testOrg } from './fixtures-accounts.js';
import { insertAgent, insertInvocation } from './fixtures-agent-replies.js';
import { jobSlices } from './job-slices.js';
import { useTestDb } from './harness.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);

/** The agent reply store: lease, settle, requeue, thread facts and reply states against the real tables. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const WORKER = 'worker-1';
const HOUR_MS = 3_600_000;
const LEASE_MS = 60_000;
const db = useTestDb({ max: 4, orgs: [ORG] });

let sql: Sql;
let jobs: ReturnType<typeof jobStoreOf>;
let store: AgentReplyStore;
const clock = { t: Date.now() };

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    jobs = jobStoreOf({ sql, orgId: ORG });
    store = createAgentReplyStore({ sql, orgId: ORG, now: () => new Date(clock.t) });
});

beforeEach(() => {
    clock.t = Date.now();
});

const succeeded = { status: 'succeeded', exitCode: 0, output: 'done' } as const;

async function running(): Promise<{ id: string; leaseToken: string }> {
    const job = await jobs.create('do the thing', null, { repo: null, executor: null });
    if (typeof job === 'string') throw new Error(job);
    const c = await jobs.claim(WORKER, 300);
    if (!c) throw new Error('nothing was claimable');
    return { id: job.id, leaseToken: c.leaseToken };
}

/** A succeeded task with an invocation, so its reply is enqueued at version 1. */
async function enqueued(): Promise<string> {
    const agent = await insertAgent(sql, ORG);
    const t = await running();
    const inv = await insertInvocation(sql, ORG, agent, { rootJobId: t.id });
    await jobs.complete(t.id, t.leaseToken, succeeded);
    return inv;
}

const rowOf = async (invocationId: string) => {
    const [row] = await sql<
        {
            version: string;
            posted_version: string;
            comment_id: string | null;
            failed_at: Date | null;
            attempts: number;
            delivered_at: Date | null;
            last_error: string | null;
            next_attempt_at: Date | null;
            claim_token: string | null;
        }[]
    >`
        select version::text, posted_version::text, comment_id::text, failed_at, attempts, delivered_at, last_error,
               next_attempt_at, claim_token
        from agent_reply where org_id = ${ORG} and invocation_id = ${invocationId}
    `;
    return row!;
};

const mustLease = async () => {
    const lease = await store.lease(10, LEASE_MS);
    if (!lease) throw new Error('nothing was due');
    return lease;
};

describe.skipIf(!enabled)('agent reply store — database', () => {
    it('leases only a due unfailed unleased reply, once', async () => {
        const due = await enqueued();
        const posted = await enqueued();
        const failed = await enqueued();
        const elsewhere = await enqueued();
        const later = await enqueued();
        await sql`update agent_reply set posted_version = version where org_id = ${ORG} and invocation_id = ${posted}`;
        await sql`update agent_reply set failed_at = now() where org_id = ${ORG} and invocation_id = ${failed}`;
        await sql`update agent_reply set claim_token = gen_random_uuid(), claimed_until = now() + interval '1 hour'
            where org_id = ${ORG} and invocation_id = ${elsewhere}`;
        await sql`update agent_reply set next_attempt_at = now() + interval '1 hour'
            where org_id = ${ORG} and invocation_id = ${later}`;

        const first = await store.lease(10, LEASE_MS);
        expect(first?.items).toHaveLength(1);
        expect(first!.items[0]).toMatchObject({
            invocationId: due,
            version: 1,
            commentId: null,
            replyTarget: { github_pr: 'acme/api#7' },
        });
        expect(first!.items[0]!.invocationCreatedAt).toBeInstanceOf(Date);
        expect(await store.lease(10, LEASE_MS)).toBeNull();
    });

    it('settles delivered under the token and keeps a newer version due', async () => {
        const inv = await enqueued();
        const lease = await mustLease();
        const item = lease.items[0]!;
        await sql`update agent_reply set version = 2 where org_id = ${ORG} and invocation_id = ${inv}`;
        const result = {
            status: 'delivered',
            commentId: '555',
            commentUrl: 'https://example.test/c/555',
            postedVersion: 1,
        } as const;

        expect(await store.settle(randomUUID(), item, result)).toBe(false);
        expect((await rowOf(inv)).comment_id).toBeNull();

        expect(await store.settle(lease.token, item, result)).toBe(true);
        expect(await rowOf(inv)).toMatchObject({
            comment_id: '555',
            posted_version: '1',
            attempts: 0,
            claim_token: null,
        });
        expect((await rowOf(inv)).delivered_at).not.toBeNull();
        expect((await store.lease(10, LEASE_MS))?.items[0]).toMatchObject({
            invocationId: inv,
            version: 2,
            commentId: '555',
        });
    });

    it('parks a reply only after a confirmed 404 or 403', async () => {
        const inv = await enqueued();
        const first = await mustLease();
        await store.settle(first.token, first.items[0]!, { status: 'permanent', reason: 'target-not-found' });
        const after = await rowOf(inv);
        expect(after.failed_at).toBeNull();
        expect(after.last_error).toBe('target-not-found');
        expect(after.next_attempt_at!.getTime()).toBeGreaterThan(clock.t);

        clock.t += HOUR_MS;
        const second = await mustLease();
        await store.settle(second.token, second.items[0]!, { status: 'permanent', reason: 'target-not-found' });
        expect((await rowOf(inv)).failed_at).not.toBeNull();

        const refused = await enqueued();
        const lease = await mustLease();
        expect(lease.items.map((i) => i.invocationId)).toEqual([refused]);
        await store.settle(lease.token, lease.items[0]!, { status: 'permanent', reason: 'payload-refused' });
        expect((await rowOf(refused)).failed_at).not.toBeNull();
    });

    it('backs off a retryable reply and never parks it', async () => {
        const inv = await enqueued();
        let previous = 0;
        for (const retryAfterMs of [undefined, undefined, 120_000]) {
            const lease = await mustLease();
            const result = {
                status: 'retryable',
                reason: 'upstream-error',
                ...(retryAfterMs ? { retryAfterMs } : {}),
            } as const;
            await store.settle(lease.token, lease.items[0]!, result);
            const row = await rowOf(inv);
            expect(row.failed_at).toBeNull();
            expect(row.next_attempt_at!.getTime()).toBeGreaterThan(previous);
            previous = row.next_attempt_at!.getTime();
            clock.t = previous + 1;
        }
        const row = await rowOf(inv);
        expect(row.attempts).toBe(3);
        expect(previous).toBeGreaterThanOrEqual(clock.t - 1);
    });

    it('reads thread facts and reply states', async () => {
        const agent = await insertAgent(sql, ORG, 'Fixer');
        const blockedTask = await running();
        const blocked = await insertInvocation(sql, ORG, agent, { rootJobId: blockedTask.id });
        await jobs.complete(blockedTask.id, blockedTask.leaseToken, {
            status: 'failed',
            exitCode: 1,
            output: 'no',
            failureKind: 'blocked',
        });
        await sql`update job set summary = 'stuck' where org_id = ${ORG} and id = ${blockedTask.id}`;
        await sql`insert into job_pr (org_id, root_job_id, repo, pr_number, pr_url, head_branch, base_branch)
            values (${ORG}, ${blockedTask.id}, 'acme/api', 7, 'https://github.com/acme/api/pull/7', 'b', 'main')`;

        const askedTask = await running();
        const asked = await insertInvocation(sql, ORG, agent, { rootJobId: askedTask.id });
        await sql`insert into job_question (org_id, job_id, question_id, attempt, claim_seq, lease_token, questions, state)
            values (${ORG}, ${askedTask.id}, 'q1', 1, 1, ${askedTask.leaseToken}, ${sql.json([{ question: 'Which branch?' }])}, 'pending')`;

        const failed = await enqueued();
        await sql`update agent_reply set failed_at = now(), last_error = 'target-forbidden'
            where org_id = ${ORG} and invocation_id = ${failed}`;
        const delivered = await enqueued();
        await sql`update agent_reply set posted_version = version where org_id = ${ORG} and invocation_id = ${delivered}`;
        const pending = await enqueued();

        const blockedFacts = await store.facts(blocked);
        expect(blockedFacts).toMatchObject({
            agentName: 'Fixer',
            summary: 'stuck',
            prUrl: 'https://github.com/acme/api/pull/7',
            rootJobId: blockedTask.id,
        });
        expect(invocationStatusOf(blockedFacts!)).toBe('blocked');
        const askedFacts = await store.facts(asked);
        expect(askedFacts).toMatchObject({ questionOpen: true, questions: ['Which branch?'] });
        expect(invocationStatusOf(askedFacts!)).toBe('question');
        expect(await store.facts(randomUUID())).toBeNull();

        const states = await store.states([failed, delivered, pending, blocked]);
        expect(states.get(failed)).toMatchObject({ state: 'failed', error: 'target-forbidden' });
        expect(states.get(delivered)?.state).toBe('delivered');
        expect(states.get(pending)?.state).toBe('pending');
        expect(states.has(blocked)).toBe(true);
        expect((await store.states([])).size).toBe(0);
    });

    it('does not park a superseded delivery and requeues on demand', async () => {
        const inv = await enqueued();
        const lease = await mustLease();
        await sql`update agent_reply set version = 2 where org_id = ${ORG} and invocation_id = ${inv}`;
        const refused = { status: 'permanent', reason: 'payload-refused' } as const;
        expect(await store.settle(lease.token, lease.items[0]!, refused)).toBe(true);
        expect(await rowOf(inv)).toMatchObject({ failed_at: null, version: '2', last_error: 'payload-refused' });
        expect(await store.settle(randomUUID(), lease.items[0]!, refused)).toBe(false);

        const done = await enqueued();
        await sql`update agent_reply set posted_version = version where org_id = ${ORG} and invocation_id = ${done}`;
        await store.requeue(done);
        expect(await rowOf(done)).toMatchObject({ version: '2', posted_version: '1', failed_at: null });
        clock.t += HOUR_MS;
        expect((await mustLease()).items.map((i) => i.invocationId)).toContain(done);
    });
});
