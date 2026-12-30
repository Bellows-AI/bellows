import { readFileSync } from 'node:fs';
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
import { followUpInTx, threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { startOrchestrationWakes } from '../src/orchestration/wake-loop.js';
import { createStopCascadeStore } from '../src/orchestration/stop-cascade.js';
import { createOrchestrationWakeStore } from '../src/orchestration/wake-store.js';
import { createIssueCommentClient, type IssueCommentClient } from '../src/github/issue-comment.js';
import type { ServerMetrics } from '../src/metrics.js';
import { LEASE_MS } from '../src/notifications/delivery-loop.js';
import type { OrgRegistry } from '../src/orgs.js';
import { captureLogs } from '../test/helpers-log.js';
import { startFakeGitHub, type FakeGitHub } from '../test/fake-github-comments.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { insertAgent, insertInvocation } from './fixtures-agent-replies.js';
import { archiveAct, linkBelow, stopFence, uncommittedStop } from './fixtures-stop.js';
import { jobSlices } from './job-slices.js';
import { useTestDb } from './harness.js';

// The real follow-up, except where a test makes it answer `missing` once (an empty read of a thread that exists).
vi.mock('../src/db/jobs/job-store-thread-actions.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/db/jobs/job-store-thread-actions.js')>();
    return { ...actual, followUpInTx: vi.fn(actual.followUpInTx) };
});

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
const USER = testUser('wake-user');
const db = useTestDb({ max: 4, orgs: [ORG], users: [USER] });

let sql: Sql;
let jobs: ReturnType<typeof jobStoreOf>;
let store: AgentReplyStore;
let wakes: ReturnType<typeof createOrchestrationWakeStore>;
let fake: FakeGitHub;
let client: IssueCommentClient;
const clock = { t: Date.now() };

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    jobs = jobStoreOf({ sql, orgId: ORG });
    store = createAgentReplyStore({ sql, orgId: ORG, now: () => new Date(clock.t) });
    wakes = createOrchestrationWakeStore({ sql, orgId: ORG, githubApp: false });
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

/** Claims the only queued row and completes it with `status`. */
async function settle(id: string, status: 'succeeded' | 'failed'): Promise<void> {
    const claim = await jobs.claim('worker-1', 60);
    if (!claim) throw new Error('nothing was claimable');
    expect(claim.id).toBe(id);
    await jobs.complete(id, claim.leaseToken, { status, exitCode: status === 'succeeded' ? 0 : 1, output: status });
}

async function create(orchestratorRootJobId?: string): Promise<string> {
    const created = await jobs.create('do the work', USER.id, {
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
        expect(rows[0]).toMatchObject({
            child_job_id: c,
            parent_root_job_id: p,
            status: 'succeeded',
            state: 'pending',
        });
        const [all] = await sql<
            { n: number }[]
        >`select count(*)::int as n from orchestration_wake where org_id = ${ORG}`;
        expect(all!.n).toBe(1);
    });

    const wakeRows = (p: string) => sql<
        { state: string; reason: string | null; follow_up_job_id: string | null; tried_at: Date | null }[]
    >`
        select state, reason, follow_up_job_id, tried_at from orchestration_wake
        where org_id = ${ORG} and parent_root_job_id = ${p} order by created_at, child_job_id
    `;
    const followUpsOf = async (p: string) => (await jobs.thread(p))!.filter((j) => j.id !== p);

    it('delivers one follow-up on an idle parent carrying every pending child', async () => {
        const p = await create();
        await settle(p, 'succeeded');
        const c1 = await create(p);
        const c2 = await create(p);
        await settle(c1, 'failed');
        await settle(c2, 'succeeded');

        expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 0, dropped: 0 });

        const followUps = await followUpsOf(p);
        expect(followUps).toHaveLength(1);
        const [row] = await sql<{ command: string; created_by: string | null }[]>`
            select command, created_by from job where org_id = ${ORG} and id = ${followUps[0]!.id}
        `;
        expect(row!.command).toContain(`- Task ${c1} (no repository): failed`);
        expect(row!.command).toContain(`- Task ${c2} (no repository): succeeded`);
        expect(row!.created_by).toBe(USER.id);
        const states = await wakeRows(p);
        expect(states.map((w) => [w.state, w.follow_up_job_id])).toEqual([
            ['delivered', followUps[0]!.id],
            ['delivered', followUps[0]!.id],
        ]);
    });

    it('one parent whose delivery always throws holds back no other parent, and is marked tried', async () => {
        const bad = await parentAndChild();
        await settle(bad.c, 'succeeded');
        const good = await parentAndChild();
        await settle(good.c, 'succeeded');
        await sql.unsafe(`create or replace function wake_fail() returns trigger language plpgsql as $$
            begin raise exception 'forced' using errcode = 'XX000'; end; $$`);
        await sql.unsafe(
            `create trigger wake_fail before insert on job for each row when (new.root_job_id = '${bad.p}'::uuid) execute function wake_fail()`
        );
        try {
            // The failure is reported after every parent was tried: the other parent is delivered first.
            await expect(wakes.deliver(25)).rejects.toThrow('forced');
        } finally {
            await sql`drop trigger wake_fail on job`;
        }
        expect((await wakeRows(good.p))[0]!.state).toBe('delivered');
        const [failed] = await wakeRows(bad.p);
        expect(failed).toMatchObject({ state: 'pending' });
        expect(failed!.tried_at).not.toBeNull();
    });

    it('a coordinator over the limit is still woken once and can finish', async () => {
        const { p, c } = await parentAndChild();
        await settle(c, 'succeeded');
        const limit = 1000;
        await sql`insert into task_token_usage (org_id, root_job_id, tokens) values (${ORG}, ${c}, ${limit})`;
        const limited = jobStoreOf({
            sql,
            orgId: ORG,
            orchestration: { maxDepth: 1, maxChildren: 10, maxTreeTokens: limit },
        });
        // The tree is over its budget: a task's new work is refused here, but the board's own wake is not.
        await expect(
            limited.create('more', USER.id, {
                repo: null,
                executor: null,
                orchestratorRootJobId: p,
            })
        ).rejects.toMatchObject({ limit: 'tokens' });

        expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 0, dropped: 0 });
        const [wakeRun] = await followUpsOf(p);
        await settle(wakeRun!.id, 'succeeded');
        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 0, dropped: 0 });
        expect(await followUpsOf(p)).toHaveLength(1);
    });

    it('keeps a wake pending while the parent thread is busy, and delivers once it is idle', async () => {
        const { p, c } = await parentAndChild();
        await settle(c, 'succeeded');
        const busy = await jobs.createFollowUp(p, 'more', USER.id);
        if (typeof busy === 'string') throw new Error(busy);

        await wakes.deliver(25);
        expect((await wakeRows(p))[0]!.state).toBe('pending');
        expect(await followUpsOf(p)).toHaveLength(1);

        await settle(busy.id, 'succeeded');
        await wakes.deliver(25);
        expect((await wakeRows(p))[0]!.state).toBe('delivered');
        expect(await followUpsOf(p)).toHaveLength(2);
    });

    /** A subtask's root, running, of `source`'s thread (rows written directly: the claim path is not under test). */
    async function subtaskRow(source: string, extra: { root?: string } = {}): Promise<string> {
        const id = randomUUID();
        await sql`
            insert into job (org_id, id, root_job_id, command, status, created_by, execution_user_id,
                             orchestrator_root_job_id, source_root_job_id, asked_by_job_id)
            values (${ORG}, ${id}, ${extra.root ?? id}, 'look', 'running', ${USER.id}, ${USER.id}, ${source}, ${source},
                    ${source})
        `;
        return id;
    }
    const finish = (id: string, status: string) =>
        sql`update job set status = ${status}, finished_at = now() where org_id = ${ORG} and id = ${id}`;
    const wakeCount = async () =>
        (await sql<{ n: number }[]>`select count(*)::int as n from orchestration_wake where org_id = ${ORG}`)[0]!.n;

    it('a settled subtask of a coordinator records no wake, waited for or not, and one stopped because its asker ended records none', async () => {
        const p = await create();
        await settle(p, 'succeeded');
        for (const status of ['succeeded', 'failed', 'dead', 'stopped']) {
            await finish(await subtaskRow(p), status);
        }
        expect(await wakeCount()).toBe(0);
        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 0, dropped: 0 });
    });

    it('a repository task is not started again by its subtask', async () => {
        const made = await jobs.create('change it', USER.id, { repo: REPO, executor: null });
        if (typeof made === 'string') throw new Error(made);
        await settle(made.id, 'succeeded');
        await finish(await subtaskRow(made.id), 'succeeded');
        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 0, dropped: 0 });
        expect(await followUpsOf(made.id)).toHaveLength(0);
    });

    it('a person’s follow-up on a subtask wakes nobody', async () => {
        const p = await create();
        await settle(p, 'succeeded');
        const root = await subtaskRow(p);
        await finish(root, 'succeeded');
        const later = randomUUID();
        await sql`
            insert into job (org_id, id, root_job_id, command, status, created_by, execution_user_id)
            values (${ORG}, ${later}, ${root}, 'again', 'running', ${USER.id}, ${USER.id})
        `;
        await finish(later, 'succeeded');
        expect(await wakeCount()).toBe(0);
    });

    it('drops a wake of a subtask that an earlier release recorded, and keeps an ordinary task’s', async () => {
        const { p, c } = await parentAndChild();
        await settle(c, 'succeeded');
        const root = await subtaskRow(p);
        await sql`
            insert into orchestration_wake (org_id, child_job_id, claim_seq, child_root_job_id, parent_root_job_id, status)
            values (${ORG}, ${root}, 1, ${root}, ${p}, 'succeeded')
        `;
        const migration = readFileSync(
            new URL('../migrations/209_subtask_no_wake.sql', import.meta.url),
            'utf8'
        );
        await sql.unsafe(migration.slice(migration.indexOf('update orchestration_wake')));
        const states = await sql<{ child: string; state: string }[]>`
            select child_job_id as child, state from orchestration_wake where org_id = ${ORG}`;
        expect(Object.fromEntries(states.map((w) => [w.child, w.state]))).toEqual({
            [c]: 'pending',
            [root]: 'dropped',
        });
    });

    it('a wake keeps the asker of the run it continues, and a person’s run has none', async () => {
        const asker = randomUUID();
        const p = randomUUID();
        await sql`
            insert into job (org_id, id, root_job_id, command, status, created_by, execution_user_id, finished_at,
                             asked_by_job_id)
            values (${ORG}, ${p}, ${p}, 'parent', 'succeeded', ${USER.id}, ${USER.id}, now(), ${asker})
        `;
        const c = await create(p);
        await settle(c, 'succeeded');
        expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 0, dropped: 0 });
        const [wake] = await sql<{ id: string }[]>`
            select follow_up_job_id as id from orchestration_wake where org_id = ${ORG} and child_job_id = ${c}
        `;
        const askerOf = async (id: string) =>
            (await sql<{ a: string | null }[]>`select asked_by_job_id as a from job where id = ${id}`)[0]!.a;
        expect(await askerOf(wake!.id)).toBe(asker);
        // A person's follow-up on the same thread asked for it alone.
        await settle(wake!.id, 'succeeded');
        const personal = await jobs.createFollowUp(p, 'more', USER.id);
        if (typeof personal === 'string') throw new Error(personal);
        expect(await askerOf(personal.id)).toBeNull();
    });

    it('the wake run keeps the request of the run it continues', async () => {
        const { p, c } = await parentAndChild();
        const requestOf = async (id: string) =>
            (await sql<{ request: string | null }[]>`select request_job_id as request from job where id = ${id}`)[0]!
                .request;
        /** Settles `child`, delivers its wake and answers the run the wake made. */
        const wokenBy = async (child: string): Promise<string> => {
            await settle(child, 'succeeded');
            expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 0, dropped: 0 });
            const [row] = await sql<{ id: string }[]>`
                select follow_up_job_id as id from orchestration_wake where org_id = ${ORG} and child_job_id = ${child}
            `;
            return row!.id;
        };

        const first = await wokenBy(c);
        expect(await requestOf(first)).toBe(p);
        await settle(first, 'succeeded');
        const second = await wokenBy(await create(p));
        expect(await requestOf(second)).toBe(p);
        await settle(second, 'succeeded');

        const asked = await jobs.createFollowUp(p, 'one more thing', USER.id);
        if (typeof asked === 'string') throw new Error(asked);
        await settle(asked.id, 'succeeded');
        expect(await requestOf(asked.id)).toBeNull();
        expect(await requestOf(await wokenBy(await create(p)))).toBe(asked.id);
    });

    it('leaves a wake pending when the follow-up answers missing, and delivers it on a healthy read', async () => {
        const { p, c } = await parentAndChild();
        await settle(c, 'succeeded');
        vi.mocked(followUpInTx).mockResolvedValueOnce('missing');

        await expect(wakes.deliver(25)).rejects.toThrow(/left pending/);
        expect(await wakeRows(p)).toMatchObject([{ state: 'pending', reason: null, follow_up_job_id: null }]);
        expect(await followUpsOf(p)).toHaveLength(0);

        expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 0, dropped: 0 });
        expect((await wakeRows(p))[0]!.state).toBe('delivered');
    });

    it('drops the wake of a parent marked done', async () => {
        const { p, c } = await parentAndChild();
        await settle(c, 'succeeded');
        await jobs.markDone(p, USER.id);

        await wakes.deliver(25);
        expect(await wakeRows(p)).toMatchObject([{ state: 'dropped', reason: 'task_done' }]);
        expect(await followUpsOf(p)).toHaveLength(0);
    });

    /** The stop of a running coordinator, and the cascade that stops what runs below it. */
    const stopWithCascade = async (id: string) => {
        await jobs.stop(id, USER.id);
        await createStopCascadeStore({
            sql,
            orgId: ORG,
            stopBelow: (child, by) => jobs.stopBelow(child, by),
        }).run();
    };
    const runningCoordinator = async () => {
        const p = await create();
        expect((await jobs.claim('worker-1', 60))!.id).toBe(p);
        return p;
    };

    it('a stopped coordinator is not woken by the children the stop ended', async () => {
        const p = await runningCoordinator();
        const done = await create(p);
        await settle(done, 'succeeded');
        const queued = await create(p);
        await stopWithCascade(p);
        expect(
            (await sql`select 1 from job where org_id = ${ORG} and id = ${queued} and status = 'stopped'`).length
        ).toBe(1);

        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 0, dropped: 1 });

        expect(await wakeRows(p)).toMatchObject([
            { state: 'dropped', reason: 'task_stopped' },
            { state: 'dropped', reason: 'task_stopped' },
        ]);
        expect(await followUpsOf(p)).toHaveLength(0);
    });

    it('a child the person started afterwards still wakes it', async () => {
        const p = await runningCoordinator();
        await stopWithCascade(p);
        const lease = (await sql<{ lease_token: string }[]>`select lease_token from job where id = ${p}`)[0]!;
        await jobs.suspend(p, lease.lease_token);
        const later = await create(p);
        await settle(later, 'succeeded');

        expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 0, dropped: 0 });
        expect(await wakeRows(p)).toMatchObject([{ state: 'delivered', reason: null }]);
    });

    it('a child started after the stop wakes the coordinator once it has stopped', async () => {
        const p = await runningCoordinator();
        const child = await create(p);
        await stopWithCascade(p);
        // A person follows up on the stopped child: a run the stop does not cover, ended while the coordinator still
        // has its stop request.
        const again = await jobs.createFollowUp(child, 'carry on', USER.id);
        if (typeof again === 'string') throw new Error(again);
        await settle(again.id, 'succeeded');

        // The stop's own wake is dropped; the later one waits for the coordinator to end.
        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 1, dropped: 0 });
        expect(await wakeRows(p)).toMatchObject([
            { state: 'dropped', reason: 'task_stopped' },
            { state: 'pending', reason: null },
        ]);
        expect(await followUpsOf(p)).toHaveLength(0);

        const lease = (await sql<{ lease_token: string }[]>`select lease_token from job where id = ${p}`)[0]!;
        await jobs.suspend(p, lease.lease_token);
        expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 0, dropped: 0 });
        expect(await followUpsOf(p)).toHaveLength(1);
        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 0, dropped: 0 });
    });

    it('stopping only a child still wakes its coordinator', async () => {
        const { p, c } = await parentAndChild();
        await stopWithCascade(c);

        expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 0, dropped: 0 });
        expect(await wakeRows(p)).toMatchObject([{ state: 'delivered' }]);
    });

    it('drops the wakes of a coordinator whose own parent was stopped', async () => {
        const top = await runningCoordinator();
        const mid = await create(top);
        const leaf = await create();
        await sql`update job set orchestrator_root_job_id = ${mid} where org_id = ${ORG} and id = ${leaf}`;
        await settle(mid, 'succeeded');
        await settle(leaf, 'succeeded');
        await jobs.stop(top, USER.id);

        expect(await wakes.deliver(25)).toMatchObject({ dropped: 2 });
        expect(await wakeRows(mid)).toMatchObject([{ state: 'dropped', reason: 'task_stopped' }]);
    });

    /** A running top, a settled coordinator below it, and a child of the coordinator that settles after `before`. */
    const belowTop = async () => {
        const top = await runningCoordinator();
        const mid = await create(top);
        await settle(mid, 'succeeded');
        // The coordinator's own settle woke the top; that wake is not what these cases are about.
        await sql`update orchestration_wake set state = 'delivered' where org_id = ${ORG} and parent_root_job_id = ${top}`;
        const settledChild = async () => {
            const leaf = await create();
            await linkBelow(sql, ORG, leaf, mid);
            await settle(leaf, 'succeeded');
            return leaf;
        };
        return { top, mid, settledChild };
    };

    it('leaves a wake pending while the stop above is not committed, then drops it', async () => {
        const { top, mid, settledChild } = await belowTop();
        await settledChild();
        // The stop above has not committed: a read of the fence alone would miss it.
        const stopping = await uncommittedStop(sql, ORG, top);

        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 1, dropped: 0 });
        expect(await followUpsOf(mid)).toHaveLength(0);

        await stopping.commit();
        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 0, dropped: 1 });
        expect(await wakeRows(mid)).toMatchObject([{ state: 'dropped', reason: 'task_stopped' }]);
    });

    it('a parent below an archived task is not woken', async () => {
        const { top, mid, settledChild } = await belowTop();
        await settledChild();
        // The archive above is recorded and has not reached the parent: the wake waits, nothing is followed up.
        await archiveAct(sql, ORG, top);

        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 1, dropped: 0 });
        expect(await wakeRows(mid)).toMatchObject([{ state: 'pending', reason: null }]);
        expect(await followUpsOf(mid)).toHaveLength(0);

        // Once the archive reaches the parent (the stamp the cascade writes) the wake is dropped as archived.
        await sql`update job set archived_at = now(), archived_from = ${top} where org_id = ${ORG} and root_job_id = ${mid}`;
        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 0, dropped: 1 });
        expect(await wakeRows(mid)).toMatchObject([{ state: 'dropped', reason: 'task_archived' }]);
    });

    it('drops the wake of a coordinator a committed stop covers, though its child started after the stop', async () => {
        const { top, mid, settledChild } = await belowTop();
        await stopFence(sql, ORG, top);
        await settledChild();

        expect(await wakes.deliver(25)).toEqual({ delivered: 0, waiting: 0, dropped: 1 });
        expect(await wakeRows(mid)).toMatchObject([{ state: 'dropped', reason: 'task_stopped' }]);
        expect(await followUpsOf(mid)).toHaveLength(0);
    });

    it('still wakes a coordinator the person followed up after the stop', async () => {
        const { top, mid, settledChild } = await belowTop();
        await stopFence(sql, ORG, top);
        const again = await jobs.createFollowUp(mid, 'carry on', USER.id);
        if (typeof again === 'string') throw new Error(again);
        await settle(again.id, 'succeeded');
        await settledChild();

        // The settled follow-up woke the running top as well, which is busy: it waits.
        expect(await wakes.deliver(25)).toEqual({ delivered: 1, waiting: 1, dropped: 0 });
        expect(await wakeRows(mid)).toMatchObject([{ state: 'delivered' }]);
    });

    it('never queues two follow-ups for one wake when two passes race', async () => {
        const { p, c } = await parentAndChild();
        await settle(c, 'succeeded');
        const other = createOrchestrationWakeStore({ sql, orgId: ORG, githubApp: false });

        await Promise.all([wakes.deliver(25), other.deliver(25)]);
        expect(await followUpsOf(p)).toHaveLength(1);
        expect((await wakeRows(p))[0]!.state).toBe('delivered');
    });

    it('takes the least recently tried parent first, so a busy parent never starves an idle one', async () => {
        const p1 = await create();
        await settle(p1, 'succeeded');
        const p2 = await create();
        await settle(p2, 'succeeded');
        const c1 = await create(p1);
        await settle(c1, 'succeeded');
        const c2 = await create(p2);
        await settle(c2, 'succeeded');
        await sql`
            update orchestration_wake set created_at = now() - interval '1 minute'
            where org_id = ${ORG} and parent_root_job_id = ${p1}
        `;
        const busy = await jobs.createFollowUp(p1, 'more', USER.id);
        if (typeof busy === 'string') throw new Error(busy);

        await wakes.deliver(1);
        const [first] = await wakeRows(p1);
        expect(first!.state).toBe('pending');
        expect(first!.tried_at).not.toBeNull();

        await wakes.deliver(1);
        expect((await wakeRows(p2))[0]!.state).toBe('delivered');
    });

    it('a parent whose root above is busy is marked tried, so it never holds the first place', async () => {
        const { top, mid, settledChild } = await belowTop();
        await settledChild();
        await sql`
            update orchestration_wake set created_at = now() - interval '1 minute'
            where org_id = ${ORG} and parent_root_job_id = ${mid}
        `;
        const other = await create();
        await settle(other, 'succeeded');
        const child = await create(other);
        await settle(child, 'succeeded');
        const stopping = await uncommittedStop(sql, ORG, top);

        await wakes.deliver(1);
        expect((await wakeRows(mid))[0]!.tried_at).not.toBeNull();

        await wakes.deliver(1);
        expect((await wakeRows(other))[0]!.state).toBe('delivered');
        await stopping.commit();
    });
});

describe('startOrchestrationWakes', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('starts the wake loop after ready and logs a failed org without throwing', async () => {
        vi.useFakeTimers();
        const captured = captureLogs();
        const deliver = vi.fn(async () => {
            throw new Error('boom');
        });
        const orgs = {
            list: vi.fn(async () => [{ id: ORG }]),
            for: vi.fn(async () => ({ orchestrationWakes: { deliver } })),
        };
        const spy = vi.fn((_name: string, fn: () => Promise<unknown>) => fn());
        startOrchestrationWakes({
            orgs: orgs as unknown as OrgRegistry,
            metrics: { timedPass: spy as unknown as ServerMetrics['timedPass'] },
            ready: Promise.resolve(),
            track: (start) => void start(),
        });
        await vi.advanceTimersByTimeAsync(10);

        expect(spy).toHaveBeenCalledWith('orchestration_wake', expect.any(Function));
        expect(deliver).toHaveBeenCalledWith(25);
        expect(captured.of('orchestration')).toContainEqual(['ERROR', 'orchestration wake pass failed']);
        captured.stop();
    });
});
