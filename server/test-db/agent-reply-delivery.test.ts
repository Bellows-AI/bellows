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
import { questionMethods } from '../src/db/jobs/job-store-questions.js';
import { followUpInTx, threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { waitMethods } from '../src/db/jobs/job-store-waits.js';
import { registerWaitInTx } from '../src/db/task-wait-store.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { startOrchestrationWakes } from '../src/orchestration/wake-loop.js';
import { createTaskWaitStore } from '../src/orchestration/wait-pass.js';
import { createRequestResultStore } from '../src/orchestration/result-pass.js';
import { readRequestResult } from '../src/db/request-result-store.js';
import { createStopCascadeStore } from '../src/orchestration/stop-cascade.js';
import { createQuestionPassStore } from '../src/orchestration/question-pass.js';
import { createOrchestrationWakeStore } from '../src/orchestration/wake-store.js';
import { createIssueCommentClient, type IssueCommentClient } from '../src/github/issue-comment.js';
import type { ServerMetrics } from '../src/metrics.js';
import { LEASE_MS } from '../src/notifications/delivery-loop.js';
import type { OrgRegistry } from '../src/orgs.js';
import { captureLogs } from '../test/helpers-log.js';
import { startFakeGitHub, type FakeGitHub } from '../test/fake-github-comments.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { insertAgent, insertInvocation } from './fixtures-agent-replies.js';
import { craftJob, expireLease, withoutTransitionGuard } from './fixtures-jobs.js';
import { archiveAct, linkBelow, stopFence, uncommittedStop } from './fixtures-stop.js';
import { jobSlices } from './job-slices.js';
import { useTestDb } from './harness.js';

// The real follow-up, except where a test makes it answer `missing` once (an empty read of a thread that exists).
vi.mock('../src/db/jobs/job-store-thread-actions.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/db/jobs/job-store-thread-actions.js')>();
    return { ...actual, followUpInTx: vi.fn(actual.followUpInTx) };
});

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        claimMethods,
        questionMethods,
        readMethods,
        runControlMethods,
        threadActionMethods,
        titleMethods,
        waitMethods,
        workerMethods
    );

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
        const migration = readFileSync(new URL('../migrations/209_subtask_no_wake.sql', import.meta.url), 'utf8');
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

describe.skipIf(!enabled)('durable waits — database', () => {
    /** A request the coordinator `p` asked of a new task: the board counts only these. */
    async function asked(p: string): Promise<string> {
        const c = await create(p);
        await sql`update job set request_parent_root_job_id = ${p} where org_id = ${ORG} and id = ${c}`;
        return c;
    }
    /** Claims queued rows until `id` is running: a run that may register a wait under the claim it holds. */
    async function running(id: string) {
        for (;;) {
            const claim = await jobs.claim(WORKER, 300);
            if (!claim) throw new Error(`${id} was not claimable`);
            if (claim.id === id) return claim;
        }
    }
    const resultOf = async (id: string) =>
        sql<{ job_id: string }[]>`select job_id from request_result where org_id = ${ORG} and request_job_id = ${id}`;
    const pendingOf = (root: string) =>
        sql<{ id: string; request_job_id: string }[]>`
            select id, request_job_id from task_wait
            where org_id = ${ORG} and parent_root_job_id = ${root} and state = 'pending' order by created_at`;
    const waitRows = (root: string) =>
        sql<
            {
                id: string;
                state: string;
                how: string | null;
                cancel_reason: string | null;
                continuation_job_id: string | null;
                tried_at: Date | null;
            }[]
        >`
            select id, state, how, cancel_reason, continuation_job_id, tried_at from task_wait
            where org_id = ${ORG} and parent_root_job_id = ${root} order by created_at, id`;
    const wakeStates = (root: string) =>
        sql<{ child_job_id: string; state: string; follow_up_job_id: string | null }[]>`
            select child_job_id, state, follow_up_job_id from orchestration_wake
            where org_id = ${ORG} and parent_root_job_id = ${root} order by created_at, child_job_id`;
    const followUps = async (root: string) => (await jobs.thread(root))!.filter((j) => j.id !== root);
    const commandOf = async (id: string) =>
        (await sql<{ command: string }[]>`select command from job where org_id = ${ORG} and id = ${id}`)[0]!.command;
    const requestOf = async (id: string) =>
        (
            await sql<{ r: string | null }[]>`select request_job_id as r from job where org_id = ${ORG} and id = ${id}`
        )[0]!.r;
    const taskWaits = () => createTaskWaitStore({ sql, orgId: ORG, githubApp: false });
    /** Ends a run, as a runner's verdict does: through running, so the transition guard and the triggers see it. */
    const finish = async (id: string, status: 'succeeded' | 'failed' = 'succeeded') => {
        await sql`update job set status = 'running' where org_id = ${ORG} and id = ${id} and status = 'queued'`;
        await sql`update job set status = ${status}, finished_at = now() where org_id = ${ORG} and id = ${id}`;
    };
    /** A coordinator whose run is live: it may register waits under the claim it holds. */
    async function coordinator() {
        const p = await create();
        // A request some task asked: the board writes the answer of those.
        await sql`update job set request_parent_root_job_id = ${randomUUID()} where org_id = ${ORG} and id = ${p}`;
        const claim = await running(p);
        return {
            p,
            claim: { jobId: p, claimSeq: Number(claim.claimSeq) },
            end: () => jobs.complete(p, claim.leaseToken, succeeded),
        };
    }
    const register = (
        co: { claim: { jobId: string; claimSeq: number } },
        requestIds: string[],
        mode: 'all' | 'any' = 'all'
    ) => jobs.registerWait({ claim: co.claim, requestIds, mode, timeoutSeconds: 3600 });
    /** A coordinator that registered a wait for two new requests and ended its run. */
    async function waiting(mode: 'all' | 'any' = 'all') {
        const co = await coordinator();
        const [c1, c2] = [await asked(co.p), await asked(co.p)];
        expect((await register(co, [c1, c2], mode)).result).toBe('waiting');
        await co.end();
        return { ...co, c1, c2 };
    }

    afterEach(async () => {
        // Each case stands alone: what it left pending does not reach the passes of the next one.
        await sql`
            update task_wait set state = 'cancelled', cancel_reason = 'closed', settled_at = now()
            where org_id = ${ORG} and state = 'pending'`;
    });

    it('a repository task that waits is continued once in its own thread, repository and request', async () => {
        const repo = 'acme/widgets';
        const made = await jobs.create('split the work', USER.id, { repo, executor: null });
        if (typeof made === 'string') throw new Error(made);
        const p = made.id;
        await sql`update job set request_parent_root_job_id = ${randomUUID()} where org_id = ${ORG} and id = ${p}`;
        const claim = await running(p);
        const children: string[] = [];
        for (let i = 0; i < 2; i++) {
            const child = await jobs.create('a part', USER.id, { repo, executor: null, orchestratorRootJobId: p });
            if (typeof child === 'string') throw new Error(child);
            await sql`update job set request_parent_root_job_id = ${p} where org_id = ${ORG} and id = ${child.id}`;
            children.push(child.id);
        }
        const wait = await register({ claim: { jobId: p, claimSeq: Number(claim.claimSeq) } }, children);
        expect(wait.result).toBe('waiting');
        await jobs.complete(p, claim.leaseToken, succeeded);
        for (const child of children) await finish(child);
        await taskWaits().resolve(25);
        await taskWaits().resolve(25);
        const continued = await followUps(p);
        expect(continued).toHaveLength(1);
        const [row] = await sql<{ repo: string | null; root: string; request: string | null }[]>`
            select repo, root_job_id as root, request_job_id as request from job
            where org_id = ${ORG} and id = ${continued[0]!.id}`;
        expect(row).toEqual({ repo, root: p, request: p });
    });

    it('a person’s follow-up that registers its own wait leaves the first request’s wait and answer intact', async () => {
        const p = await create();
        const first = await running(p);
        const c1 = await asked(p);
        const w1 = await jobs.registerWait({
            claim: { jobId: p, claimSeq: Number(first.claimSeq) },
            requestIds: [c1],
            mode: 'all',
            timeoutSeconds: 3600,
        });
        expect(w1.result).toBe('waiting');
        await jobs.complete(p, first.leaseToken, succeeded);
        // The run that only registered the wait is not the answer of its request.
        expect(await resultOf(p)).toEqual([]);

        const f = await jobs.createFollowUp(p, 'another thing', USER.id);
        if (typeof f === 'string') throw new Error(f);
        const second = await running(f.id);
        const c2 = await asked(p);
        const w2 = await jobs.registerWait({
            claim: { jobId: f.id, claimSeq: Number(second.claimSeq) },
            requestIds: [c2],
            mode: 'all',
            timeoutSeconds: 3600,
        });
        expect(w2.result).toBe('waiting');
        await jobs.complete(f.id, second.leaseToken, succeeded);

        expect(await pendingOf(p)).toEqual([
            expect.objectContaining({ request_job_id: p }),
            expect.objectContaining({ request_job_id: f.id }),
        ]);
        expect(await resultOf(p)).toEqual([]);
        expect(await resultOf(f.id)).toEqual([]);
    });

    it('resolves when the last answer is written, with one follow-up and no wake beside it', async () => {
        const { p, c1, c2 } = await waiting();
        await finish(c1);
        await taskWaits().resolve(25);
        await wakes.deliver(25);
        // One answer is not all: nothing started, and the answered request's wake is held.
        expect(await followUps(p)).toEqual([]);
        expect((await wakeStates(p)).map((w) => w.state)).toEqual(['pending']);

        await finish(c2, 'failed');
        await taskWaits().resolve(25);
        await wakes.deliver(25);
        const [follow] = await followUps(p);
        expect(await followUps(p)).toHaveLength(1);
        const command = await commandOf(follow!.id);
        expect(command).toContain(`Request ${c1}`);
        expect(command).toContain(`Request ${c2}`);
        expect(command).toContain('failed');
        expect(await requestOf(follow!.id)).toBe(p);
        const [row] = await waitRows(p);
        expect(row).toMatchObject({ state: 'resolved', how: 'complete', continuation_job_id: follow!.id });
        expect(await wakeStates(p)).toEqual([
            expect.objectContaining({ state: 'delivered', follow_up_job_id: follow!.id }),
            expect.objectContaining({ state: 'delivered', follow_up_job_id: follow!.id }),
        ]);
    });

    it('two replicas at once make one follow-up', async () => {
        const { p, c1, c2 } = await waiting();
        await finish(c1);
        await finish(c2);
        const tallies = await Promise.all([taskWaits().resolve(25), taskWaits().resolve(25), taskWaits().resolve(25)]);
        expect(tallies.reduce((n, t) => n + t.resolved, 0)).toBe(1);
        expect(await followUps(p)).toHaveLength(1);
    });

    it('two waits of one thread resolve one after the other', async () => {
        const co = await coordinator();
        const c1 = await asked(co.p);
        await register(co, [c1]);
        await co.end();
        // A person's follow-up is a request of its own, and registers its own wait.
        const f = await jobs.createFollowUp(co.p, 'another thing', USER.id);
        if (typeof f === 'string') throw new Error(f);
        const second = await running(f.id);
        const c2 = await asked(co.p);
        await register({ claim: { jobId: f.id, claimSeq: Number(second.claimSeq) } }, [c2]);
        await jobs.complete(f.id, second.leaseToken, succeeded);
        await finish(c1);
        await finish(c2);

        const first = await taskWaits().resolve(25);
        expect(first.resolved).toBe(1);
        const [one] = (await followUps(co.p)).filter((j) => j.id !== f.id);
        expect(one).toBeDefined();
        // The thread is busy with the first continuation: the second wait is tried again, not lost.
        expect((await pendingOf(co.p)).length).toBe(1);
        await finish(one!.id);
        expect((await taskWaits().resolve(25)).resolved).toBe(1);
        expect(await pendingOf(co.p)).toEqual([]);
        expect((await followUps(co.p)).filter((j) => j.id !== f.id)).toHaveLength(2);
    });

    it('any resolves with the first, and the second answer wakes as usual', async () => {
        const { p, c1, c2 } = await waiting('any');
        await finish(c1);
        await taskWaits().resolve(25);
        const [follow] = await followUps(p);
        expect(await commandOf(follow!.id)).toContain(`Request ${c2}: not answered yet`);
        await finish(follow!.id);
        await finish(c2);
        await taskWaits().resolve(25);
        await wakes.deliver(25);
        const states = await wakeStates(p);
        expect(states.find((w) => w.child_job_id === c1)).toMatchObject({ state: 'delivered' });
        expect(states.find((w) => w.child_job_id === c2)).toMatchObject({ state: 'delivered' });
        // The continuation of the wait, and the one wake the second answer made: exactly two.
        expect(await followUps(p)).toHaveLength(2);
    });

    it('at the deadline it carries what is there, and a late answer wakes as usual', async () => {
        const { p, c1, c2 } = await waiting();
        await finish(c1);
        await sql`update task_wait set deadline_at = clock_timestamp() - interval '1 second' where org_id = ${ORG} and parent_root_job_id = ${p}`;
        await taskWaits().resolve(25);
        const [follow] = await followUps(p);
        const command = await commandOf(follow!.id);
        expect(command).toContain('deadline');
        expect(command).toContain(`Request ${c2}: not answered yet`);
        expect((await waitRows(p))[0]).toMatchObject({ state: 'resolved', how: 'timeout' });
        await finish(follow!.id);
        await finish(c2);
        await wakes.deliver(25);
        const late = (await wakeStates(p)).find((w) => w.child_job_id === c2);
        expect(late).toMatchObject({ state: 'delivered' });
        expect(late!.follow_up_job_id).not.toBe(follow!.id);
    });

    it('after a timeout, a run in the middle of an open request is not announced as its answer', async () => {
        const { p, c2 } = await waiting();
        // The second request goes on after its first run ended: a later run of it is queued.
        const later = await craftJob({ sql, org: ORG, author: USER.id }, { root: c2, status: 'queued' });
        await sql`update job set request_job_id = ${c2} where org_id = ${ORG} and id = ${later}`;
        await sql`update task_wait set deadline_at = clock_timestamp() - interval '1 second' where org_id = ${ORG} and parent_root_job_id = ${p}`;
        await finish(c2);
        await taskWaits().resolve(25);
        const [follow] = await followUps(p);
        await finish(follow!.id);
        await wakes.deliver(25);
        const woken = (await followUps(p)).filter((j) => j.id !== follow!.id);
        expect(woken).toHaveLength(1);
        const command = await commandOf(woken[0]!.id);
        expect(command).toContain('its request is still open');
        expect(command).toContain('not its answer');
    });

    it('a request the wait does not name wakes the parent meanwhile, and the wait stays', async () => {
        const { p } = await waiting();
        const other = await asked(p);
        await finish(other);
        await wakes.deliver(25);
        const states = await wakeStates(p);
        expect(states.find((w) => w.child_job_id === other)).toMatchObject({ state: 'delivered' });
        expect(await pendingOf(p)).toHaveLength(1);
        expect((await followUps(p)).length).toBe(1);
    });

    it('a cancelled wait gives its wakes back', async () => {
        const { p, c1 } = await waiting();
        await finish(c1);
        await wakes.deliver(25);
        expect(await followUps(p)).toEqual([]);
        await sql`
            update task_wait set state = 'cancelled', cancel_reason = 'replaced', settled_at = now()
            where org_id = ${ORG} and parent_root_job_id = ${p}`;
        await wakes.deliver(25);
        expect((await wakeStates(p)).find((w) => w.child_job_id === c1)).toMatchObject({ state: 'delivered' });
        expect(await followUps(p)).toHaveLength(1);
    });

    it('a nested coordinator that waits does not wake its parent yet, and wakes it once when it is finished', async () => {
        const top = await create();
        await finish(top);
        // The nested coordinator, started by `top`, asks a request of its own, registers a wait and ends its run.
        const q = await create(top);
        await sql`update job set request_parent_root_job_id = ${top} where org_id = ${ORG} and id = ${q}`;
        const qClaim = await running(q);
        // An explicit cap, not the board default, so the test does not depend on the default.
        const deep = jobStoreOf({ sql, orgId: ORG, orchestration: { maxDepth: 5, maxChildren: 50 } });
        const made = await deep.create('do the work', USER.id, {
            repo: null,
            executor: null,
            orchestratorRootJobId: q,
        });
        if (typeof made === 'string') throw new Error(made);
        const g = made.id;
        await sql`update job set request_parent_root_job_id = ${q} where org_id = ${ORG} and id = ${g}`;
        expect((await register({ claim: { jobId: q, claimSeq: Number(qClaim.claimSeq) } }, [g])).result).toBe(
            'waiting'
        );
        await jobs.complete(q, qClaim.leaseToken, succeeded);
        // The run that only registered has not finished the task: no event for the person, no answer, no wake yet.
        await wakes.deliver(25);
        expect(await followUps(top)).toEqual([]);
        expect(await resultOf(q)).toEqual([]);

        await finish(g);
        await taskWaits().resolve(25);
        const [continued] = await followUps(q);
        expect(continued).toBeDefined();
        expect((await wakeStates(top)).map((w) => w.state)).toEqual(['dropped']);
        await wakes.deliver(25);
        expect(await followUps(top)).toEqual([]);

        await finish(continued!.id);
        await wakes.deliver(25);
        const woken = await followUps(top);
        expect(woken).toHaveLength(1);
        expect((await resultOf(q))[0]).toMatchObject({ job_id: continued!.id });
        expect((await wakeStates(top)).filter((w) => w.state === 'delivered')).toHaveLength(1);
    });

    it('stopped while waiting: its parent is woken once', async () => {
        const top = await create();
        await finish(top);
        const q = await create(top);
        await sql`update job set request_parent_root_job_id = ${top} where org_id = ${ORG} and id = ${q}`;
        const qClaim = await running(q);
        const deep = jobStoreOf({ sql, orgId: ORG, orchestration: { maxDepth: 5, maxChildren: 50 } });
        const made = await deep.create('do the work', USER.id, {
            repo: null,
            executor: null,
            orchestratorRootJobId: q,
        });
        if (typeof made === 'string') throw new Error(made);
        await sql`update job set request_parent_root_job_id = ${q} where org_id = ${ORG} and id = ${made.id}`;
        await register({ claim: { jobId: q, claimSeq: Number(qClaim.claimSeq) } }, [made.id]);
        await jobs.complete(q, qClaim.leaseToken, succeeded);
        await wakes.deliver(25);
        expect(await followUps(top)).toEqual([]);

        // No run changes its status: the held wake is ordinary again, and says what became of the task.
        expect(await jobs.stop(q, null)).toEqual({ result: 'stopped' });
        await wakes.deliver(25);
        await wakes.deliver(25);
        const woken = await followUps(top);
        expect(woken).toHaveLength(1);
        expect(await commandOf(woken[0]!.id)).toContain('stopped');
        expect((await waitRows(q))[0]).toMatchObject({ state: 'cancelled', cancel_reason: 'stopped' });
    });

    /** A nested coordinator M below `top`: its first run registered a wait for A and B and ended; its wake to `top` is held. */
    async function nested() {
        const top = await create();
        await finish(top);
        const m = await create(top);
        await sql`update job set request_parent_root_job_id = ${top} where org_id = ${ORG} and id = ${m}`;
        const claim = await running(m);
        const deep = jobStoreOf({ sql, orgId: ORG, orchestration: { maxDepth: 5, maxChildren: 50 } });
        const child = async () => {
            const made = await deep.create('do the work', USER.id, {
                repo: null,
                executor: null,
                orchestratorRootJobId: m,
            });
            if (typeof made === 'string') throw new Error(made);
            await sql`update job set request_parent_root_job_id = ${m} where org_id = ${ORG} and id = ${made.id}`;
            return made.id;
        };
        const [a, b, c] = [await child(), await child(), await child()];
        await register({ claim: { jobId: m, claimSeq: Number(claim.claimSeq) } }, [a, b]);
        await jobs.complete(m, claim.leaseToken, succeeded);
        // C is not named: it wakes M as run 2 of the same request, while the wait stays pending.
        await finish(c);
        await wakes.deliver(25);
        const [second] = await followUps(m);
        expect(second).toBeDefined();
        const run2 = await running(second!.id);
        return { top, m, a, b, second: second!.id, run2 };
    }

    it('a task above is told once when a nested coordinator’s second run replaces the wait', async () => {
        const { top, m, a, b, second, run2 } = await nested();
        await finish(a);
        await finish(b);
        // Run 1 only registered the wait: its wake no longer tells the task above anything.
        expect((await register({ claim: { jobId: second, claimSeq: Number(run2.claimSeq) } }, [a, b])).result).toBe(
            'satisfied'
        );
        await wakes.deliver(25);
        expect(await followUps(top)).toEqual([]);
        await jobs.complete(second, run2.leaseToken, succeeded);
        await wakes.deliver(25);
        expect(await followUps(top)).toHaveLength(1);
        expect(m).toBeDefined();
    });

    it('a task above is told once when a nested coordinator is stopped while its second run runs', async () => {
        const { top, second, run2 } = await nested();
        expect(await jobs.stop(second, null)).toMatchObject({ result: 'requested' });
        await wakes.deliver(25);
        expect(await followUps(top)).toEqual([]);
        await sql`update job set status = 'stopped', finished_at = now(), lease_token = null where org_id = ${ORG} and id = ${second}`;
        await wakes.deliver(25);
        await wakes.deliver(25);
        expect(await followUps(top)).toHaveLength(1);
        expect(run2).toBeDefined();
    });

    it('a stopped request reads stopped by every read, whichever run wrote its answer', async () => {
        const co = await coordinator();
        // c1 and c2 are requests of the coordinator that are not tasks below its thread, so nothing below holds the answer.
        const loose = async () => {
            const made = await jobs.create('do the work', USER.id, { repo: null, executor: null });
            if (typeof made === 'string') throw new Error(made);
            await sql`update job set request_parent_root_job_id = ${co.p} where org_id = ${ORG} and id = ${made.id}`;
            return made.id;
        };
        const [c1, c2, c3] = [await loose(), await loose(), await asked(co.p)];
        await register(co, [c1, c2]);
        await co.end();
        // Another request's answer wakes the coordinator: run Y of the same request, which ends without a new wait.
        await finish(c3);
        await wakes.deliver(25);
        const [y] = await followUps(co.p);
        await finish(y!.id);
        expect(await resultOf(co.p)).toEqual([]);

        expect(await jobs.stop(co.p, null)).toEqual({ result: 'stopped' });
        await createRequestResultStore({ sql, orgId: ORG }).finalizeLeftovers(25);
        expect((await resultOf(co.p))[0]).toMatchObject({ job_id: y!.id });
        const read = await readRequestResult(sql, ORG, co.p);
        expect(read).toMatchObject({ result: 'ok', answer: { status: 'stopped' } });
        const thread = (await jobs.thread(co.p))!;
        expect(thread.at(-1)).toMatchObject({ id: y!.id, status: 'stopped' });
        expect(await jobs.get(y!.id)).toMatchObject({ status: 'stopped' });
    });

    it('more than twenty-five waits that are not due do not hold back one that is', async () => {
        const co = await coordinator();
        const open = await asked(co.p);
        for (let i = 0; i < 26; i++) {
            await sql`
                insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
                values (${ORG}, ${co.p}, ${co.p}, ${randomUUID()}, array[${open}::uuid], 'all', now() + interval '1 day')`;
        }
        const due = await waiting();
        await finish(due.c1);
        await finish(due.c2);
        expect((await taskWaits().resolve(25)).resolved).toBe(1);
        expect(await followUps(due.p)).toHaveLength(1);
        // The ones that are not due were not even tried: nothing locked, nothing marked.
        expect(
            await sql`select 1 from task_wait where org_id = ${ORG} and parent_root_job_id = ${co.p} and tried_at is not null`
        ).toHaveLength(0);
    });

    it('the progress counts a removed child as answered, as the wait does', async () => {
        const { p, c1 } = await waiting();
        await finish(c1);
        const progress = async () => (await jobs.thread(p))![0]!.waitingFor.map((w) => [w.answered, w.expected]);
        expect(await progress()).toEqual([[1, 2]]);
        // Retention removes the answered child, and its result row with it: the request still counts as answered.
        await sql`delete from job where org_id = ${ORG} and id = ${c1}`;
        expect(await progress()).toEqual([[1, 2]]);
    });

    it('a failed read leaves it pending', async () => {
        const { p, c1, c2 } = await waiting();
        await finish(c1);
        await finish(c2);
        const failing = new Proxy(sql, {
            get: (target, key, receiver) =>
                key === 'begin'
                    ? (work: (tx: never) => Promise<unknown>) =>
                          target.begin((tx) =>
                              work(
                                  new Proxy(tx, {
                                      apply: (fn, self, args: unknown[]) => {
                                          const text = (args[0] as readonly string[] | undefined)?.join?.('?') ?? '';
                                          return text.includes('join request_result q')
                                              ? Promise.reject(new Error('the read failed'))
                                              : Reflect.apply(fn, self, args);
                                      },
                                  }) as never
                              )
                          )
                    : Reflect.get(target, key, receiver),
        }) as typeof sql;
        await expect(createTaskWaitStore({ sql: failing, orgId: ORG, githubApp: false }).resolve(25)).rejects.toThrow(
            'the read failed'
        );
        expect(await followUps(p)).toEqual([]);
        expect(await pendingOf(p)).toHaveLength(1);
        await taskWaits().resolve(25);
        expect(await followUps(p)).toHaveLength(1);
    });

    it('a parent that still runs, or is asked to stop, is tried again', async () => {
        const { p, c1, c2 } = await waiting();
        const f = await jobs.createFollowUp(p, 'meanwhile', USER.id);
        if (typeof f === 'string') throw new Error(f);
        const mine = await running(f.id);
        await finish(c1);
        await finish(c2);
        await taskWaits().resolve(25);
        expect(await pendingOf(p)).toHaveLength(1);
        expect((await followUps(p)).filter((j) => j.id !== f.id)).toEqual([]);

        // Asked to stop and not ended yet: it waits for the run to end, and is not covered by anything.
        await sql`update job set cancel_requested_at = now() where org_id = ${ORG} and id = ${f.id}`;
        await taskWaits().resolve(25);
        expect(await pendingOf(p)).toHaveLength(1);
        await jobs.complete(f.id, mine.leaseToken, succeeded);
        await taskWaits().resolve(25);
        expect(await pendingOf(p)).toEqual([]);
        expect((await followUps(p)).filter((j) => j.id !== f.id)).toHaveLength(1);
        expect((await waitRows(p))[0]!.tried_at).not.toBeNull();
    });

    it('a person’s follow-up while the thread waits: the continuation still answers the request that registered the wait', async () => {
        const { p, c1, c2 } = await waiting();
        const f = await jobs.createFollowUp(p, 'meanwhile', USER.id);
        if (typeof f === 'string') throw new Error(f);
        await finish(f.id);
        // The person's request is its own; nobody asked for an answer to it. The waiting request has none yet.
        expect(await resultOf(f.id)).toEqual([]);
        expect(await resultOf(p)).toEqual([]);

        await finish(c1);
        await finish(c2);
        await taskWaits().resolve(25);
        const [continued] = (await followUps(p)).filter((j) => j.id !== f.id);
        expect(await requestOf(continued!.id)).toBe(p);
        await finish(continued!.id);
        expect((await resultOf(p))[0]).toMatchObject({ job_id: continued!.id });
    });

    it('a crash before the commit leaves the wait pending and one follow-up in the end', async () => {
        const { p, c1, c2 } = await waiting();
        await finish(c1);
        await finish(c2);
        await sql.unsafe(`create or replace function wait_crash() returns trigger language plpgsql as $$
            begin raise exception 'crash' using errcode = 'XX000'; end; $$`);
        await sql.unsafe(
            `create trigger wait_crash before update on task_wait for each row when (new.state = 'resolved' and new.parent_root_job_id = '${p}'::uuid) execute function wait_crash()`
        );
        try {
            await expect(taskWaits().resolve(25)).rejects.toThrow('crash');
        } finally {
            await sql`drop trigger wait_crash on task_wait`;
        }
        // The follow-up was rolled back with the wait.
        expect(await followUps(p)).toEqual([]);
        expect(await pendingOf(p)).toHaveLength(1);
        await taskWaits().resolve(25);
        expect(await followUps(p)).toHaveLength(1);
    });

    it('an answer that commits while the wait is being registered resolves it', async () => {
        const co = await coordinator();
        const [c1, c2] = [await asked(co.p), await asked(co.p)];
        await finish(c1);
        // The registration has read its answers (c2 is open) and not committed when c2 is answered and commits.
        const registered = await sql.begin(async (tx) => {
            const result = await registerWaitInTx(tx, {
                orgId: ORG,
                claim: co.claim,
                requestIds: [c1, c2],
                mode: 'all',
                timeoutSeconds: 3600,
            });
            await finish(c2);
            return result;
        });
        expect(registered.result).toBe('waiting');
        await co.end();
        expect(await followUps(co.p)).toEqual([]);
        // The next pass reads the recorded results, whenever they were written, and resolves it once.
        await taskWaits().resolve(25);
        expect(await followUps(co.p)).toHaveLength(1);
        expect((await waitRows(co.p))[0]).toMatchObject({ state: 'resolved', how: 'complete' });
    });

    it('a finished thread’s wait is cancelled although nothing was answered', async () => {
        const { p } = await waiting();
        await sql`update job set done_at = now() where org_id = ${ORG} and root_job_id = ${p}`;
        await taskWaits().resolve(25);
        expect((await waitRows(p))[0]).toMatchObject({ state: 'cancelled', cancel_reason: 'closed' });
        expect(await followUps(p)).toEqual([]);
    });

    it('thirty waits that always throw do not hold back the next one', async () => {
        const bad: string[] = [];
        for (let i = 0; i < 30; i++) {
            const w = await waiting();
            await finish(w.c1);
            await finish(w.c2);
            bad.push(w.p);
        }
        // The newest wait: behind the thirty in every order but the least recently tried.
        const good = await waiting();
        await finish(good.c1);
        await finish(good.c2);
        await sql.unsafe(`create or replace function wait_poison() returns trigger language plpgsql as $$
            begin raise exception 'poison' using errcode = 'XX000'; end; $$`);
        await sql.unsafe(
            `create trigger wait_poison before insert on job for each row when (new.command like 'Factory: your wait%' and new.root_job_id <> '${good.p}'::uuid) execute function wait_poison()`
        );
        try {
            // The first pass spends its places on the waits that throw, and marks each one tried first.
            await expect(taskWaits().resolve(25)).rejects.toThrow('poison');
            await expect(taskWaits().resolve(25)).rejects.toThrow('poison');
            expect(await followUps(good.p)).toHaveLength(1);
        } finally {
            await sql`drop trigger wait_poison on job`;
        }
        expect(bad).toHaveLength(30);
    });

    describe('questions of the tasks below (962)', () => {
        let delegation = true;
        beforeEach(() => {
            delegation = true;
        });
        const pass = (over: { enabled?: () => Promise<unknown> } = {}) =>
            createQuestionPassStore({
                sql,
                orgId: ORG,
                githubApp: false,
                delegation: { enabled: (over.enabled ?? (async () => delegation)) as () => Promise<boolean> },
            });
        const PROMPT = [{ question: 'Which db?', header: 'Pick', multiSelect: false, options: [{ label: 'pg' }] }];
        /** A parent whose run ended. */
        const idle = async () => {
            const p = await create();
            await settle(p, 'succeeded');
            return p;
        };
        /** A task `p` asked for: running, with one question open. `by`: the run of `p` that asked for it. */
        async function askingChild(p: string, by: string | null = null, questionId = 'toolu_1') {
            const c = await asked(p);
            // The asker of a run is written once: a test that names one sets it as a fixture, outside the guard.
            if (by !== null) {
                await withoutTransitionGuard(
                    sql,
                    (tx) => tx`update job set asked_by_job_id = ${by} where org_id = ${ORG} and id = ${c}`
                );
            }
            const claim = await running(c);
            await jobs.askQuestion(c, claim.leaseToken, { questionId, questions: PROMPT });
            return { c, claim };
        }
        const toldAt = async (c: string) =>
            (
                await sql<{ told: Date | null }[]>`
                    select parent_told_at as told from job_question where org_id = ${ORG} and job_id = ${c}`
            )[0]!.told;
        const startedBy = async (p: string) => (await followUps(p)).filter((j) => j.id !== p);

        it('an idle parent is started once per question, however many passes and replicas', async () => {
            const p = await idle();
            const { c } = await askingChild(p);

            await Promise.all([pass().tell(25), pass().tell(25), pass().tell(25)]);
            await pass().tell(25);

            const started = await startedBy(p);
            expect(started).toHaveLength(1);
            expect(await commandOf(started[0]!.id)).toContain(c);
            expect(await commandOf(started[0]!.id)).toContain('toolu_1');
            expect(await commandOf(started[0]!.id)).not.toContain('Which db?');
            expect(await toldAt(c)).not.toBeNull();
        });

        it('two questions of two tasks make one follow-up', async () => {
            const p = await idle();
            const a = await askingChild(p);
            const b = await askingChild(p);

            await pass().tell(25);

            const started = await startedBy(p);
            expect(started).toHaveLength(1);
            const command = await commandOf(started[0]!.id);
            expect(command).toContain(a.c);
            expect(command).toContain(b.c);
            expect(await toldAt(a.c)).not.toBeNull();
            expect(await toldAt(b.c)).not.toBeNull();
        });

        it('answered, closed or stopped before the pass: nobody is started', async () => {
            const p = await idle();
            const answered = await askingChild(p);
            const closed = await askingChild(p);
            const stopped = await askingChild(p);
            expect(await jobs.answerQuestion(answered.c, 'toolu_1', { 'Which db?': 'pg' }, USER.id)).toMatchObject({
                result: 'ok',
            });
            await jobs.complete(closed.c, closed.claim.leaseToken, succeeded);
            await jobs.stop(stopped.c, null);

            await pass().tell(25);

            expect(await startedBy(p)).toEqual([]);
        });

        it('a parent that runs is told after its run ended, if the question is still open', async () => {
            const p = await create();
            const run = await running(p);
            const { c } = await askingChild(p);

            await pass().tell(25);
            expect(await startedBy(p)).toEqual([]);
            expect(await toldAt(c)).toBeNull();

            await jobs.complete(p, run.leaseToken, succeeded);
            await pass().tell(25);
            expect(await startedBy(p)).toHaveLength(1);
        });

        it('a waiting parent is started, its wait stays pending and resolves afterwards', async () => {
            const co = await coordinator();
            const c1 = await asked(co.p);
            expect((await register(co, [c1])).result).toBe('waiting');
            await co.end();
            const claim = await running(c1);
            await jobs.askQuestion(c1, claim.leaseToken, { questionId: 'toolu_1', questions: PROMPT });

            await pass().tell(25);

            const [started] = await startedBy(co.p);
            expect(started).toBeDefined();
            expect(await commandOf(started!.id)).toContain('wait');
            expect(await pendingOf(co.p)).toHaveLength(1);
            // The parent answers, ends its turn; the task finishes; the wait resolves with its own follow-up.
            await jobs.answerQuestion(c1, 'toolu_1', { 'Which db?': 'pg' }, USER.id);
            await finish(started!.id);
            await jobs.complete(c1, claim.leaseToken, succeeded);
            await taskWaits().resolve(25);
            expect(await waitRows(co.p)).toEqual([expect.objectContaining({ state: 'resolved' })]);
        });

        /** A nested coordinator M below `top`: run 1 registered a wait for A and B and ended; C, a third task of M, asks. */
        async function nestedAsking() {
            const top = await create();
            await finish(top);
            const m = await create(top);
            await sql`update job set request_parent_root_job_id = ${top} where org_id = ${ORG} and id = ${m}`;
            const claim = await running(m);
            const deep = jobStoreOf({ sql, orgId: ORG, orchestration: { maxDepth: 5, maxChildren: 50 } });
            const child = async () => {
                const made = await deep.create('do the work', USER.id, {
                    repo: null,
                    executor: null,
                    orchestratorRootJobId: m,
                });
                if (typeof made === 'string') throw new Error(made);
                await sql`update job set request_parent_root_job_id = ${m} where org_id = ${ORG} and id = ${made.id}`;
                return made.id;
            };
            const [a, b, c] = [await child(), await child(), await child()];
            await register({ claim: { jobId: m, claimSeq: Number(claim.claimSeq) } }, [a, b]);
            await jobs.complete(m, claim.leaseToken, succeeded);
            const asking = await running(c);
            await jobs.askQuestion(c, asking.leaseToken, { questionId: 'toolu_1', questions: PROMPT });
            await pass().tell(25);
            const [second] = await startedBy(m);
            expect(second).toBeDefined();
            const run2 = await running(second!.id);
            return { top, m, a, b, second: second!.id, run2 };
        }

        it('a task above is told once when the question pass starts a nested coordinator’s second run', async () => {
            const { top, a, b, second, run2 } = await nestedAsking();
            await finish(a);
            await finish(b);
            expect((await register({ claim: { jobId: second, claimSeq: Number(run2.claimSeq) } }, [a, b])).result).toBe(
                'satisfied'
            );
            // Run 1 only registered the wait: its wake no longer tells the task above anything.
            await wakes.deliver(25);
            expect(await followUps(top)).toEqual([]);
            await jobs.complete(second, run2.leaseToken, succeeded);
            await wakes.deliver(25);
            expect(await followUps(top)).toHaveLength(1);
        });

        it('a task above is told once when a nested coordinator the question pass started is stopped', async () => {
            const { top, second } = await nestedAsking();
            expect(await jobs.stop(second, null)).toMatchObject({ result: 'requested' });
            await wakes.deliver(25);
            expect(await followUps(top)).toEqual([]);
            await sql`update job set status = 'stopped', finished_at = now(), lease_token = null where org_id = ${ORG} and id = ${second}`;
            await wakes.deliver(25);
            await wakes.deliver(25);
            expect(await followUps(top)).toHaveLength(1);
        });

        it('with two requests of the parent, the follow-up continues the one that asked for the work', async () => {
            const p = await idle();
            const second = await jobs.createFollowUp(p, 'the other thing', USER.id);
            if (typeof second === 'string') throw new Error(second);
            await settle(second.id, 'succeeded');
            const a = await askingChild(p, p);
            const b = await askingChild(p, second.id);

            await pass().tell(25);
            const first = (await startedBy(p)).filter((j) => j.id !== second.id);
            expect(first).toHaveLength(1);
            expect(await requestOf(first[0]!.id)).toBe(p);
            expect(await toldAt(a.c)).not.toBeNull();
            expect(await toldAt(b.c)).toBeNull();

            // The other request takes its turn once the parent is idle again.
            await finish(first[0]!.id);
            await pass().tell(25);
            const both = (await startedBy(p)).filter((j) => j.id !== second.id && j.id !== first[0]!.id);
            expect(both).toHaveLength(1);
            expect(await requestOf(both[0]!.id)).toBe(second.id);
            expect(await toldAt(b.c)).not.toBeNull();
        });

        // A guard: nobody is told before the change either.
        it('a question in a person’s follow-up of a child starts nobody', async () => {
            const p = await idle();
            const { c, claim } = await askingChild(p);
            await jobs.complete(c, claim.leaseToken, succeeded);
            await pass().tell(25);
            const followed = await jobs.createFollowUp(c, 'again', USER.id);
            if (typeof followed === 'string') throw new Error(followed);
            const again = await running(followed.id);
            await jobs.askQuestion(followed.id, again.leaseToken, { questionId: 'toolu_2', questions: PROMPT });

            await pass().tell(25);

            expect((await startedBy(p)).map((j) => j.id)).not.toContain(followed.id);
            expect(await startedBy(p)).toEqual([]);
        });

        // A guard: nobody is told before the change either.
        it('a subtask’s question starts nobody', async () => {
            const p = await idle();
            const sub = randomUUID();
            const lease = randomUUID();
            await sql`
                insert into job (org_id, id, root_job_id, command, status, created_by, execution_user_id,
                                 orchestrator_root_job_id, source_root_job_id, asked_by_job_id,
                                 request_parent_root_job_id, lease_token, lease_expires_at)
                values (${ORG}, ${sub}, ${sub}, 'look', 'running', ${USER.id}, ${USER.id}, ${p}, ${p}, ${p}, ${p},
                        ${lease}, now() + interval '5 minutes')
            `;
            await jobs.askQuestion(sub, lease, { questionId: 'toolu_1', questions: PROMPT });

            await pass().tell(25);

            expect(await startedBy(p)).toEqual([]);
            expect(await toldAt(sub)).toBeNull();
        });

        it('a question that a takeover opens again is told again', async () => {
            const p = await idle();
            const { c, claim } = await askingChild(p);
            await pass().tell(25);
            const [first] = await startedBy(p);
            await finish(first!.id);

            await expireLease(sql, c);
            const second = (await jobs.claim('w-takeover', 300))!;
            expect(second.id).toBe(c);
            await jobs.askQuestion(c, second.leaseToken, { questionId: 'toolu_1', questions: PROMPT });
            expect(await toldAt(c)).toBeNull();
            expect(second.leaseToken).not.toBe(claim.leaseToken);

            await pass().tell(25);
            expect(await startedBy(p)).toHaveLength(2);
        });

        it('a stopped parent is not started', async () => {
            const p = await idle();
            const { c } = await askingChild(p);
            await stopFence(sql, ORG, p);

            await pass().tell(25);

            expect(await startedBy(p)).toEqual([]);
            expect(await toldAt(c)).toBeNull();
        });

        it('delegation off starts nobody, and turning it on tells the question that is still open', async () => {
            const p = await idle();
            const { c } = await askingChild(p);
            delegation = false;

            await pass().tell(25);
            expect(await startedBy(p)).toEqual([]);
            expect(await toldAt(c)).toBeNull();

            delegation = true;
            await pass().tell(25);
            expect(await startedBy(p)).toHaveLength(1);
        });

        it('a failure after the follow-up is created rolls back the follow-up and the mark, and the next pass tells once', async () => {
            const p = await idle();
            const { c } = await askingChild(p);
            await sql.unsafe(`create or replace function question_poison() returns trigger language plpgsql as $$
                begin raise exception 'poison' using errcode = 'XX000'; end; $$`);
            await sql.unsafe(
                `create trigger question_poison before update on job_question for each row when (old.parent_told_at is null and new.parent_told_at is not null) execute function question_poison()`
            );
            try {
                await expect(pass().tell(25)).rejects.toThrow('poison');
            } finally {
                await sql`drop trigger question_poison on job_question`;
            }
            expect(await startedBy(p)).toEqual([]);
            expect(await toldAt(c)).toBeNull();

            await pass().tell(25);
            await pass().tell(25);
            expect(await startedBy(p)).toHaveLength(1);
            expect(await toldAt(c)).not.toBeNull();
        });

        it('a parent that fails does not keep another parent from being told in the same pass', async () => {
            const bad = await idle();
            await askingChild(bad);
            const good = await idle();
            const { c } = await askingChild(good);
            await sql.unsafe(`create or replace function question_poison() returns trigger language plpgsql as $$
                begin raise exception 'poison' using errcode = 'XX000'; end; $$`);
            await sql.unsafe(
                `create trigger question_poison before insert on job for each row when (new.command like 'Factory: tasks you started%' and new.root_job_id = '${bad}'::uuid) execute function question_poison()`
            );
            try {
                await expect(pass().tell(25)).rejects.toThrow('poison');
            } finally {
                await sql`drop trigger question_poison on job`;
            }
            expect(await startedBy(bad)).toEqual([]);
            expect(await startedBy(good)).toHaveLength(1);
            expect(await toldAt(c)).not.toBeNull();
        });

        it('a failed read tells nobody and marks nothing as told', async () => {
            const p = await idle();
            const { c } = await askingChild(p);

            await expect(
                pass({
                    enabled: async () => {
                        throw new Error('connection lost');
                    },
                }).tell(25)
            ).rejects.toThrow('connection lost');
            await expect(pass({ enabled: async () => 'yes' }).tell(25)).rejects.toThrow();

            expect(await startedBy(p)).toEqual([]);
            expect(await toldAt(c)).toBeNull();
            const [row] = await sql<{ tried: Date | null }[]>`
                select parent_tried_at as tried from job_question where org_id = ${ORG} and job_id = ${c}`;
            expect(row!.tried).toBeNull();
        });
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
