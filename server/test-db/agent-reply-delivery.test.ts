import { replyMarker } from '@factory-ai/core/contract';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { createAgentReplyDeliverer, startAgentReplyDelivery } from '../src/agent-replies/delivery-loop.js';
import { createAgentReplyStore, type AgentReplyStore } from '../src/agent-replies/reply-store.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { createIssueCommentClient, type IssueCommentClient } from '../src/github/issue-comment.js';
import type { ServerMetrics } from '../src/metrics.js';
import { LEASE_MS } from '../src/notifications/delivery-loop.js';
import type { OrgRegistry } from '../src/orgs.js';
import { captureLogs } from '../test/helpers-log.js';
import { startFakeGitHub, type FakeGitHub } from '../test/fake-github-comments.js';
import { testOrg } from './fixtures-accounts.js';
import { insertAgent, insertInvocation } from './fixtures-agent-replies.js';
import { jobSlices } from './job-slices.js';
import { useTestDb } from './harness.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);

/** Delivery of agent replies: the real store and comment client against a fake GitHub, on an injected clock. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const WORKER = 'worker-1';
const HOUR_MS = 3_600_000;
const PUBLIC_URL = 'https://board.example.test';
const REPO = 'acme/api';
const THREAD = 7;
const db = useTestDb({ max: 4, orgs: [ORG] });

let sql: Sql;
let jobs: ReturnType<typeof jobStoreOf>;
let store: AgentReplyStore;
let fake: FakeGitHub;
let client: IssueCommentClient;
const clock = { t: Date.now() };

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    jobs = jobStoreOf({ sql, orgId: ORG });
    store = createAgentReplyStore({ sql, orgId: ORG, now: () => new Date(clock.t) });
});

beforeEach(async () => {
    clock.t = Date.now();
    if (enabled) {
        fake = await startFakeGitHub();
        client = createIssueCommentClient({ apiUrl: fake.url, tokens: { get: async () => 'test-token' } });
    }
});

afterEach(async () => {
    await fake?.close();
});

const succeeded = { status: 'succeeded', exitCode: 0, output: 'done' } as const;

/** A succeeded task with an invocation, so its reply is due at version 1; returns the invocation id. */
async function enqueued(replyTarget: unknown = { github_pr: `${REPO}#${THREAD}` }): Promise<string> {
    const agent = await insertAgent(sql, ORG);
    const job = await jobs.create('do the thing', null, { repo: null, executor: null });
    if (typeof job === 'string') throw new Error(job);
    const c = await jobs.claim(WORKER, 300);
    if (!c) throw new Error('nothing was claimable');
    const inv = await insertInvocation(sql, ORG, agent, { rootJobId: job.id, replyTarget });
    await jobs.complete(job.id, c.leaseToken, succeeded);
    return inv;
}

function deliverer(over: { store?: AgentReplyStore; client?: IssueCommentClient } = {}) {
    const runtime = { agentReplies: over.store ?? store, agentReplyComments: over.client ?? client };
    const orgs = { list: async () => [{ id: ORG }], for: async () => runtime } as unknown as Pick<
        OrgRegistry,
        'list' | 'for'
    >;
    return createAgentReplyDeliverer({
        orgs,
        publicUrl: PUBLIC_URL,
        now: () => clock.t,
        passBudgetMs: 60_000,
        itemTimeoutMs: 1_000,
    });
}

const rowOf = async (invocationId: string) => {
    const [row] = await sql<
        {
            version: string;
            posted_version: string;
            comment_id: string | null;
            comment_url: string | null;
            failed_at: Date | null;
            last_error: string | null;
        }[]
    >`
        select version::text, posted_version::text, comment_id::text, comment_url, failed_at, last_error
        from agent_reply where org_id = ${ORG} and invocation_id = ${invocationId}
    `;
    return row!;
};

const ops = () =>
    fake.requests.map((r) => `${r.method} ${r.path.replace(/\/\d+$/, '/:id').replace(/\/\d+\//, '/:n/')}`);
const writes = () => fake.requests.filter((r) => r.method === 'POST' || r.method === 'PATCH');
const bodyOf = (n = 0) => fake.comments(REPO, THREAD)[n]!.body;

describe.skipIf(!enabled)('agent reply delivery — database', () => {
    it('posts one comment for a settled thread', async () => {
        const inv = await enqueued();
        await deliverer()();

        expect(ops()).toEqual(['GET /repos/acme/api/issues/:n/comments', 'POST /repos/acme/api/issues/:n/comments']);
        expect(bodyOf().startsWith(replyMarker(inv, 1))).toBe(true);
        const row = await rowOf(inv);
        expect(row.comment_id).toBe('1001');
        expect(row.comment_url).toContain('#issuecomment-1001');
        expect(row.posted_version).toBe(row.version);
    });

    it('finds the marker after a crash between POST and storing the id', async () => {
        const inv = await enqueued();
        let first = true;
        const crashing: AgentReplyStore = {
            ...store,
            settle: async (...a) => {
                if (first) {
                    first = false;
                    throw new Error('crash');
                }
                return store.settle(...a);
            },
        };
        await deliverer({ store: crashing })().catch(() => undefined);
        expect(fake.comments(REPO, THREAD)).toHaveLength(1);
        expect((await rowOf(inv)).comment_id).toBeNull();

        clock.t += LEASE_MS + 1;
        fake.requests.length = 0;
        await deliverer({ store: crashing })();
        expect(fake.comments(REPO, THREAD)).toHaveLength(1);
        expect(fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
        expect(await rowOf(inv)).toMatchObject({ comment_id: '1001', posted_version: '1' });
    });

    it('updates the stored comment in place', async () => {
        const inv = await enqueued();
        await deliverer()();
        await store.requeue(inv);
        fake.requests.length = 0;
        await deliverer()();

        expect(ops()).toEqual(['GET /repos/acme/api/issues/comments/:id', 'PATCH /repos/acme/api/issues/comments/:id']);
        expect(fake.comments(REPO, THREAD)).toHaveLength(1);
        expect(bodyOf().startsWith(replyMarker(inv, 2))).toBe(true);
    });

    it('ignores a delivery older than the remote version', async () => {
        const inv = await enqueued();
        const newer = `${replyMarker(inv, 3)}\nnewer`;
        const comment = fake.seed(REPO, THREAD, { body: newer, userType: 'Bot' });
        await sql`update agent_reply set version = 2, comment_id = ${comment.id} where org_id = ${ORG} and invocation_id = ${inv}`;
        await deliverer()();

        expect(writes()).toHaveLength(0);
        expect(bodyOf()).toBe(newer);
        const row = await rowOf(inv);
        expect(row.posted_version).toBe(row.version);
        expect(row.failed_at).toBeNull();
    });

    it('retries a 5xx and a rate limit until the comment is posted', async () => {
        const inv = await enqueued();
        fake.failNext('create', { status: 502 });
        fake.failNext('create', { status: 429, headers: { 'retry-after': '30' } });
        const pass = deliverer();

        await pass();
        expect(await rowOf(inv)).toMatchObject({ failed_at: null, last_error: 'upstream-error' });
        clock.t += HOUR_MS;
        await pass();
        expect(await rowOf(inv)).toMatchObject({ failed_at: null, last_error: 'rate-limited' });
        clock.t += HOUR_MS;
        await pass();
        expect(fake.comments(REPO, THREAD)).toHaveLength(1);
        expect((await rowOf(inv)).comment_id).toBe('1001');
    });

    it('records a failure only after a second confirmed 404', async () => {
        const captured = captureLogs();
        try {
            const inv = await enqueued();
            fake.failNext('list', { status: 404 }, 5);
            const pass = deliverer();

            await pass();
            expect((await store.states([inv])).get(inv)).toMatchObject({ state: 'pending', error: 'target-not-found' });
            expect(captured.of('agent-replies')).toEqual([]);
            clock.t += HOUR_MS;
            await pass();
            expect((await store.states([inv])).get(inv)).toMatchObject({ state: 'failed', error: 'target-not-found' });

            expect(captured.of('agent-replies')).toEqual([['WARN', 'agent reply failed']]);
            expect(captured.everything()).not.toContain('acme');
        } finally {
            captured.stop();
        }
    });

    it('never marks a reply failed on an inconclusive answer', async () => {
        const fullPage = JSON.stringify(
            Array.from({ length: 100 }, (_, i) => ({
                id: 5000 + i,
                html_url: `${fake.url}/c/${i}`,
                body: 'plain',
                user: { type: 'Bot' },
            }))
        );
        const faults: Array<[string, () => void]> = [
            ['credential-unavailable', () => fake.failNext('list', { status: 401 })],
            ['transport', () => fake.dropNext('list')],
            ['scan-incomplete', () => fake.failNext('list', { status: 200, body: fullPage }, 10)],
            ['aborted', () => fake.hangNext('list')],
            ['aborted', () => fake.failNext('list', { status: 403, hang: true })],
        ];
        const pass = deliverer();
        for (const [expected, script] of faults) {
            const inv = await enqueued();
            script();
            await pass();
            expect(await rowOf(inv), expected).toMatchObject({ failed_at: null, last_error: expected });
            if (expected === 'aborted' && faults.at(-1)![1] === script) {
                clock.t += HOUR_MS;
                await sql`update agent_reply set next_attempt_at = now() + interval '100 hours'
                    where org_id = ${ORG} and invocation_id <> ${inv}`;
                fake.failNext('list', { status: 403, hang: true });
                await pass();
                expect(await rowOf(inv)).toMatchObject({ failed_at: null, last_error: 'aborted' });
            }
        }
    }, 30_000);

    it('posts again when the stored comment is gone', async () => {
        const inv = await enqueued();
        await sql`update agent_reply set version = 2, posted_version = 1, comment_id = 424242
            where org_id = ${ORG} and invocation_id = ${inv}`;
        await deliverer()();

        expect(ops()).toEqual([
            'GET /repos/acme/api/issues/comments/:id',
            'GET /repos/acme/api/issues/:n/comments',
            'POST /repos/acme/api/issues/:n/comments',
        ]);
        expect(await rowOf(inv)).toMatchObject({ comment_id: '1001', posted_version: '2' });
    });

    it('parks a reply whose stored target is not supported', async () => {
        const inv = await enqueued({ slack: 'x' });
        await deliverer()();

        expect(fake.requests).toHaveLength(0);
        const row = await rowOf(inv);
        expect(row.failed_at).not.toBeNull();
        expect(row.last_error).toBe('target-invalid');
    });

    it('a new deliverer drives rows left pending by a restart', async () => {
        const inv = await enqueued();
        deliverer();
        await deliverer()();
        expect(await rowOf(inv)).toMatchObject({ comment_id: '1001' });

        const lapsed = await enqueued();
        await sql`update agent_reply set claim_token = gen_random_uuid(), claimed_until = ${new Date(clock.t - 1000)}
            where org_id = ${ORG} and invocation_id = ${lapsed}`;
        await deliverer()();
        expect((await rowOf(lapsed)).posted_version).toBe('1');
        expect((await rowOf(lapsed)).comment_id).not.toBeNull();
    });

    it('repairs a stale write that lands after the lease lapsed', async () => {
        const inv = await enqueued();
        const seeded = fake.seed(REPO, THREAD, { body: 'placeholder', userType: 'Bot' });
        await sql`update agent_reply set comment_id = ${seeded.id} where org_id = ${ORG} and invocation_id = ${inv}`;
        let entered!: () => void;
        let release!: () => void;
        const updateEntered = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const slow: IssueCommentClient = {
            ...client,
            update: async (...a) => {
                entered();
                await held;
                return client.update(...a);
            },
        };

        const firstPass = deliverer({ client: slow })();
        await updateEntered;
        clock.t += LEASE_MS + 1;
        await store.requeue(inv);
        await deliverer()();
        expect(bodyOf().startsWith(replyMarker(inv, 2))).toBe(true);

        release();
        await firstPass;
        expect((await rowOf(inv)).version).toBe('3');
        await deliverer()();

        expect(bodyOf().startsWith(replyMarker(inv, 3))).toBe(true);
        expect((await store.states([inv])).get(inv)?.state).toBe('delivered');
    });

    it('does not post while the thread was resumed after its settle event, and delivers once it settles', async () => {
        const inv = await enqueued();
        const [owner] = await sql<{ root_job_id: string }[]>`
            select root_job_id from agent_invocation where org_id = ${ORG} and id = ${inv}`;
        const root = owner!.root_job_id;
        // A follow-up starts before the loop delivers: the newest job of the thread is running again.
        const follow = randomUUID();
        await sql`insert into job (org_id, id, command, status, parent_job_id, root_job_id)
            values (${ORG}, ${follow}, 'follow up', 'running', ${root}, ${root})`;
        await deliverer()();

        expect(fake.requests).toHaveLength(0);
        expect(await rowOf(inv)).toMatchObject({ posted_version: '0', failed_at: null, last_error: null });

        clock.t += HOUR_MS;
        await sql`update job set status = 'succeeded', finished_at = now() where org_id = ${ORG} and id = ${follow}`;
        await deliverer()();
        expect(fake.comments(REPO, THREAD)).toHaveLength(1);
        const row = await rowOf(inv);
        expect(row.posted_version).toBe(row.version);
    });

    it('sends no write when the lease is within the write margin', async () => {
        const inv = await enqueued();
        const slowFacts: AgentReplyStore = {
            ...store,
            facts: async (id) => {
                clock.t += LEASE_MS - 10_000;
                return store.facts(id);
            },
        };
        await deliverer({ store: slowFacts })();

        expect(writes()).toHaveLength(0);
        expect(await rowOf(inv)).toMatchObject({ failed_at: null, last_error: 'aborted' });
    });
});

describe('startAgentReplyDelivery', () => {
    const metrics = () => {
        const spy = vi.fn((_name: string, fn: () => Promise<unknown>) => fn());
        return { spy, timedPass: spy as unknown as ServerMetrics['timedPass'] };
    };

    afterEach(() => {
        vi.useRealTimers();
    });

    it('starts the agent reply loop only with a public URL', async () => {
        vi.useFakeTimers();
        const captured = captureLogs();
        const noInstall = { id: ORG };
        const orgs = {
            list: vi.fn(async () => [noInstall]),
            for: vi.fn(async () => ({ agentReplies: undefined, agentReplyComments: undefined })),
        };
        const off = metrics();
        startAgentReplyDelivery({
            publicUrl: null,
            orgs: orgs as unknown as OrgRegistry,
            metrics: off,
            ready: Promise.resolve(),
            track: (start) => void start(),
        });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(captured.of('agent-replies')).toEqual([['WARN', 'PUBLIC_URL unset: agent reply delivery off']]);
        expect(off.spy).not.toHaveBeenCalled();
        captured.stop();

        const on = metrics();
        startAgentReplyDelivery({
            publicUrl: PUBLIC_URL,
            orgs: orgs as unknown as OrgRegistry,
            metrics: on,
            ready: Promise.resolve(),
            track: (start) => void start(),
        });
        await vi.advanceTimersByTimeAsync(10);
        expect(on.spy).toHaveBeenCalledWith('agent_reply_delivery', expect.any(Function));
        expect(orgs.for).toHaveBeenCalled();
    });
});
