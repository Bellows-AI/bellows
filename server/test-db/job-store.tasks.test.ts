import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { useTestDb } from './harness.js';
import { testUser } from './fixtures-accounts.js';
import { craftJob, type CraftShape, mustCreate } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

const enabled = Boolean(process.env.DATABASE_URL);

let sql: Sql;
let store: JobSlices;
/** A second store on the same pool, bound to a different org — the isolation guard's other side. */
let otherOrgStore: JobSlices;

const ORG = randomUUID();
const OTHER_ORG = randomUUID();

/**
 * Two authors: the author filter and the root-author join need more than one account to mean
 * anything. Re-planted before every test — `created_by` is a uuid FK.
 */
const AUTHOR_USER = testUser('tasks-cat');
const OTHER_AUTHOR_USER = testUser('tasks-other');
const AUTHOR = AUTHOR_USER.id;
const OTHER_AUTHOR = OTHER_AUTHOR_USER.id;

const db = useTestDb({
    max: 8,
    // workflow_wait FKs to organization — the wait tests below need it planted.
    orgs: [ORG, OTHER_ORG],
    users: [AUTHOR_USER, OTHER_AUTHOR_USER],
});

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
    otherOrgStore = jobStoreOf({ sql, orgId: OTHER_ORG });
});

const MS_PER_MINUTE = 60_000;

/** How long ago an ISO stamp reads, in minutes — for asserting backdated times without sleeping. */
const minutesAgo = (iso: string): number => (Date.now() - Date.parse(iso)) / MS_PER_MINUTE;

/** Writes a job row in whatever state the case needs, authored by AUTHOR unless the shape says otherwise. */
const craft = (shape: CraftShape = {}) => craftJob({ sql, org: ORG, author: AUTHOR }, shape);

/** Writes a `workflow_wait` row for a root, straight SQL — the 036 wait store's own shape. */
const enterWait = async (
    root: string,
    shape: {
        reason?: string;
        activeMinutesAgo?: number;
        terminalReason?: string | null;
        completed?: boolean;
        cancelled?: boolean;
    } = {}
): Promise<void> => {
    await sql`
        insert into workflow_wait (org_id, root_job_id, reason, repo, pr_number, active_at, completed_at, cancelled_at, terminal_reason)
        values (
            ${ORG}, ${root}, ${shape.reason ?? 'review'}, 'acme/widgets', 1,
            now() - (${shape.activeMinutesAgo ?? 5} * interval '1 minute'),
            ${shape.completed ? sql`now()` : null},
            ${shape.cancelled ? sql`now()` : null},
            ${shape.terminalReason ?? null}
        )
    `;
};

describe.skipIf(!enabled)('listTasks', () => {
    it('folds a thread with follow-ups into one summary: root identity, head present tense', async () => {
        const root = await craft({
            command: 'the opening ask',
            createdMinutesAgo: 60,
            status: 'succeeded',
            finishedMinutesAgo: 55,
            summary: 'root words',
            author: OTHER_AUTHOR,
        });
        await craft({ parent: root, status: 'failed', createdMinutesAgo: 40, finishedMinutesAgo: 35 });
        const RUNNING_HEAD_STARTED_MINUTES_AGO = 19;
        await craft({
            parent: root,
            status: 'running',
            createdMinutesAgo: 20,
            startedMinutesAgo: RUNNING_HEAD_STARTED_MINUTES_AGO,
            runtime: {
                cpuPercent: 1,
                memUsedMb: 2,
                memPercent: 3,
                activity: 'the live line',
                sampledAt: '2026-09-10T11:59:00Z',
            },
        });

        const { page } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });
        expect(page.items).toHaveLength(1);
        const task = page.items[0]!;
        // Identity is the ROOT's: the id every link targets, the opening ask, the thread's author.
        expect(task.id).toBe(root);
        expect(task.command).toBe('the opening ask');
        expect(task.author?.login).toBe('tasks-other');
        expect(Math.abs(minutesAgo(task.createdAt) - 60)).toBeLessThan(2);
        // Present tense is the HEAD's: status, live activity, close-time summary, activity stamp.
        expect(task.status).toBe('running');
        expect(task.activity).toBe('the live line');
        expect(task.summary).toBeNull();
        expect(task.doneAt).toBeNull();
        expect(Math.abs(minutesAgo(task.activityAt) - RUNNING_HEAD_STARTED_MINUTES_AGO)).toBeLessThan(2);
    });

    it('buckets queued and running heads as running', async () => {
        const RUNNING_STATUSES = ['queued', 'running'] as const;
        for (const status of RUNNING_STATUSES) {
            await craft({ status, command: `task ${status}`, createdMinutesAgo: 30 });
        }
        const { navigation, page } = await store.listTasks({ state: 'running', sort: 'newest', limit: 30 });
        expect(navigation.counts).toEqual({ running: RUNNING_STATUSES.length, review: 0, past: 0, archived: 0 });
        expect(page.items).toHaveLength(RUNNING_STATUSES.length);
    });

    it('buckets a non-terminal head with an open wait as review, not running', async () => {
        const root = await craft({ status: 'queued', command: 'waiting task', createdMinutesAgo: 30 });
        await enterWait(root, { activeMinutesAgo: 10 });

        const { navigation } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });
        expect(navigation.counts).toEqual({ running: 0, review: 1, past: 0, archived: 0 });
        const review = await store.listTasks({ state: 'review', sort: 'newest', limit: 30 });
        expect(review.page.items).toHaveLength(1);
        expect(review.page.items[0]).toMatchObject({
            id: root,
            waitReason: 'review',
            waitTerminalReason: null,
        });
        expect(review.page.items[0]!.waitingSince).not.toBeNull();
    });

    it('a waiting task is listed as running', async () => {
        const root = await craft({ status: 'succeeded', command: 'waits for others', finishedMinutesAgo: 10 });
        const waitFor = () =>
            sql`
                insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
                values (${ORG}, ${root}, ${root}, ${root}, array[${randomUUID()}::uuid], 'all', now() + interval '1 hour')`;
        const counts = async () =>
            (await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 })).navigation.counts;
        expect(await counts()).toEqual({ running: 0, review: 1, past: 0, archived: 0 });

        await waitFor();
        // The head is finished, but the task has not finished: it is running, whatever its last run says.
        expect(await counts()).toEqual({ running: 1, review: 0, past: 0, archived: 0 });
        const running = await store.listTasks({ state: 'running', sort: 'newest', limit: 30 });
        expect(running.page.items[0]).toMatchObject({ id: root, status: 'succeeded', waitsForTasks: true });

        await sql`
            update task_wait set state = 'cancelled', cancel_reason = 'stopped', settled_at = now()
            where org_id = ${ORG} and parent_root_job_id = ${root}`;
        expect(await counts()).toEqual({ running: 0, review: 1, past: 0, archived: 0 });
        const ended = await store.listTasks({ state: 'review', sort: 'newest', limit: 30 });
        expect(ended.page.items[0]).toMatchObject({ id: root, waitsForTasks: false });
    });

    it('buckets an open wait as past once the task is done, never running', async () => {
        const root = await craft({ status: 'queued', createdMinutesAgo: 30, doneMinutesAgo: 5 });
        await enterWait(root, { activeMinutesAgo: 10 });

        const { navigation } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });
        expect(navigation.counts).toEqual({ running: 0, review: 0, past: 1, archived: 0 });
    });

    it('falls back to the ordinary bucket once the wait has gone terminal', async () => {
        const root = await craft({ status: 'queued', command: 'exhausted wait task', createdMinutesAgo: 30 });
        await enterWait(root, { activeMinutesAgo: 20, completed: true, terminalReason: 'exhausted' });

        const { navigation } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });
        // queued is not itself terminal, and the wait no longer overrides it — back to running.
        expect(navigation.counts).toEqual({ running: 1, review: 0, past: 0, archived: 0 });
        const running = await store.listTasks({ state: 'running', sort: 'newest', limit: 30 });
        expect(running.page.items[0]).toMatchObject({
            id: root,
            waitReason: 'review',
            waitTerminalReason: 'exhausted',
        });
    });

    it('buckets terminal heads by the head done stamp — review without it, past with it', async () => {
        const TERMINAL_STATUSES = ['succeeded', 'failed', 'dead', 'stopped'] as const;
        for (const status of TERMINAL_STATUSES) {
            await craft({ status, createdMinutesAgo: 40, finishedMinutesAgo: 35 });
            await craft({ status, createdMinutesAgo: 30, finishedMinutesAgo: 25, doneMinutesAgo: 20 });
        }
        const { navigation } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });
        expect(navigation.counts).toEqual({
            running: 0,
            review: TERMINAL_STATUSES.length,
            past: TERMINAL_STATUSES.length,
            archived: 0,
        });
        const review = await store.listTasks({ state: 'review', sort: 'newest', limit: 30 });
        expect(review.page.items).toHaveLength(TERMINAL_STATUSES.length);
        for (const task of review.page.items) expect(task.doneAt).toBeNull();
        const past = await store.listTasks({ state: 'past', sort: 'newest', limit: 30 });
        expect(past.page.items).toHaveLength(TERMINAL_STATUSES.length);
        for (const task of past.page.items) expect(task.doneAt).not.toBeNull();
    });

    it('resurrects a done task with a queued follow-up — running again, done gone', async () => {
        const root = await craft({
            status: 'succeeded',
            createdMinutesAgo: 60,
            finishedMinutesAgo: 50,
            doneMinutesAgo: 40,
        });
        await craft({ parent: root, status: 'queued', createdMinutesAgo: 10 });

        const { navigation, page } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({ id: root, status: 'queued', doneAt: null });
        expect(navigation.counts).toEqual({ running: 1, review: 0, past: 0, archived: 0 });
    });
});

describe.skipIf(!enabled)('listTasks: filters', () => {
    it('filters by repository, author and search at task level, not run level', async () => {
        // A task whose follow-up mentions the term but whose ROOT does not: the search reads the
        // root command only, so the task must not match. It sits in review — reachable by every
        // other filter — so only the search can exclude it.
        const wrongRoot = await craft({
            command: 'unrelated ask',
            status: 'succeeded',
            createdMinutesAgo: 50,
            finishedMinutesAgo: 45,
            repo: 'acme/other',
        });
        await craft({
            parent: wrongRoot,
            command: 'now fix the LOGIN page',
            status: 'succeeded',
            createdMinutesAgo: 10,
            finishedMinutesAgo: 5,
        });
        // A task whose root matches, carried by a follow-up that does not have to.
        const match = await craft({
            command: 'Fix the LOGIN flow',
            status: 'running',
            createdMinutesAgo: 40,
            startedMinutesAgo: 39,
            repo: 'acme/widgets',
        });
        await craft({ parent: match, command: 'carry on', status: 'running', createdMinutesAgo: 10 });
        // Another author's task, on another repository, matching the same term.
        const other = await craft({
            command: 'fix the login flow for tests',
            status: 'running',
            createdMinutesAgo: 30,
            startedMinutesAgo: 29,
            repo: 'acme/other',
            author: OTHER_AUTHOR,
        });

        // `match`'s head is its follow-up (`carry on`, the newest run), so its activity stamp is
        // the newest of the two — newest activity first.
        const bySearch = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30, q: 'login' });
        expect(bySearch.page.items.map((task) => task.id)).toEqual([match, other]);

        const byRepo = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30, repo: 'acme/widgets' });
        expect(byRepo.page.items.map((task) => task.id)).toEqual([match]);

        // The author filter is a login, compared case-insensitively.
        const byAuthor = await store.listTasks({
            state: 'attention',
            sort: 'newest',
            limit: 30,
            author: 'TASKS-OTHER',
        });
        expect(byAuthor.page.items.map((task) => task.id)).toEqual([other]);

        const combined = await store.listTasks({
            state: 'running',
            sort: 'newest',
            limit: 30,
            q: 'LOGIN',
            repo: 'acme/widgets',
            author: 'tasks-cat',
        });
        expect(combined.page.items.map((task) => task.id)).toEqual([match]);
    });
});

describe.skipIf(!enabled)('listTasks: ordering and pagination', () => {
    it('orders by head activity, the id descending on an exactly equal stamp', async () => {
        // Two roots whose heads carry the SAME absolute stamps: the id descending breaks the tie.
        // One literal shared by both crafts — two Date.now() calls could straddle a millisecond.
        const TIE_MINUTES_AGO = 30;
        const tieStamp = new Date(Date.now() - TIE_MINUTES_AGO * MS_PER_MINUTE).toISOString();
        const tieA = await craft({
            status: 'running',
            at: { created: tieStamp, started: tieStamp },
        });
        const tieB = await craft({
            status: 'running',
            at: { created: tieStamp, started: tieStamp },
        });
        const older = await craft({ status: 'running', createdMinutesAgo: 60, startedMinutesAgo: 59 });

        const { page } = await store.listTasks({ state: 'running', sort: 'newest', limit: 30 });
        const ids = page.items.map((task) => task.id);
        expect(ids.slice(0, 2)).toEqual([tieA, tieB].sort().reverse());
        expect(ids[2]).toBe(older);
    });

    it('splits an exactly-tied pair across a page boundary', async () => {
        // Three roots on one stamp, limit 2: the exclusive (activity_at, id) comparison must hand
        // the tied third over whole — neither duplicated nor skipped.
        const TIE_MINUTES_AGO = 45;
        const stamp = new Date(Date.now() - TIE_MINUTES_AGO * MS_PER_MINUTE).toISOString();
        const craftTie = (): Promise<string> => craft({ status: 'running', at: { created: stamp, started: stamp } });
        const tieA = await craftTie();
        const tieB = await craftTie();
        const tieC = await craftTie();
        const expected = [tieA, tieB, tieC].sort().reverse();

        const first = await store.listTasks({ state: 'running', sort: 'newest', limit: 2 });
        expect(first.page.items.map((task) => task.id)).toEqual(expected.slice(0, 2));
        const second = await store.listTasks({
            state: 'running',
            sort: 'newest',
            limit: 2,
            cursor: first.page.nextCursor!,
        });
        expect(second.page.items.map((task) => task.id)).toEqual(expected.slice(2));
        expect(second.page.nextCursor).toBeNull();
    });

    it('paginates forward on (activity_at, root id) without duplicates or omissions', async () => {
        const RUN_COUNT = 7;
        const BASE_CREATED_MINUTES_AGO = 100;
        const BASE_STARTED_MINUTES_AGO = 99;
        for (let i = 0; i < RUN_COUNT; i++) {
            await craft({
                status: 'running',
                createdMinutesAgo: BASE_CREATED_MINUTES_AGO - i,
                startedMinutesAgo: BASE_STARTED_MINUTES_AGO - i,
            });
        }
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let guard = 0; guard < 10; guard++) {
            const { page } = await store.listTasks({
                state: 'running',
                sort: 'newest',
                limit: 3,
                ...(cursor ? { cursor } : {}),
            });
            seen.push(...page.items.map((task) => task.id));
            if (page.nextCursor === null) break;
            cursor = page.nextCursor;
        }
        expect(seen).toHaveLength(RUN_COUNT);
        expect(new Set(seen).size).toBe(RUN_COUNT);
    });

    it('paginates oldest first under its own cursor direction', async () => {
        const RUN_COUNT = 5;
        const BASE_CREATED_MINUTES_AGO = 100;
        const BASE_STARTED_MINUTES_AGO = 99;
        for (let i = 0; i < RUN_COUNT; i++) {
            await craft({
                status: 'running',
                createdMinutesAgo: BASE_CREATED_MINUTES_AGO - i,
                startedMinutesAgo: BASE_STARTED_MINUTES_AGO - i,
            });
        }
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let guard = 0; guard < 10; guard++) {
            const { page } = await store.listTasks({
                state: 'running',
                sort: 'oldest',
                limit: 2,
                ...(cursor ? { cursor } : {}),
            });
            seen.push(...page.items.map((task) => task.id));
            if (page.nextCursor === null) break;
            cursor = page.nextCursor;
        }
        expect(seen).toHaveLength(RUN_COUNT);
        expect(new Set(seen).size).toBe(RUN_COUNT);
        // The first page really is the oldest end.
        const first = await store.listTasks({ state: 'running', sort: 'oldest', limit: 1 });
        expect(seen[0]).toBe(first.page.items[0]!.id);
    });
});

describe.skipIf(!enabled)('listTasks: reachability at scale', () => {
    it('reaches every root past fifty interleaved runs — the old web window is not the world', async () => {
        // 26 threads x 2 runs = 52 job rows. Ordered by recency the oldest ROOT lands outside the
        // newest-50 window GET /api/jobs serves — and every task must still be reachable here.
        const THREAD_COUNT = 26;
        const ROOT_CREATED_BASE_MINUTES_AGO = 200;
        const ROOT_FINISHED_BASE_MINUTES_AGO = 199;
        const ROOT_DONE_BASE_MINUTES_AGO = 198;
        const FOLLOW_UP_CREATED_BASE_MINUTES_AGO = 199;
        const FOLLOW_UP_FINISHED_BASE_MINUTES_AGO = 198;
        const FOLLOW_UP_DONE_BASE_MINUTES_AGO = 197;
        for (let thread = 0; thread < THREAD_COUNT; thread++) {
            const root = await craft({
                status: 'succeeded',
                createdMinutesAgo: ROOT_CREATED_BASE_MINUTES_AGO - thread * 2,
                finishedMinutesAgo: ROOT_FINISHED_BASE_MINUTES_AGO - thread * 2,
                doneMinutesAgo: ROOT_DONE_BASE_MINUTES_AGO - thread * 2,
            });
            await craft({
                parent: root,
                status: 'succeeded',
                createdMinutesAgo: FOLLOW_UP_CREATED_BASE_MINUTES_AGO - thread * 2,
                finishedMinutesAgo: FOLLOW_UP_FINISHED_BASE_MINUTES_AGO - thread * 2,
                doneMinutesAgo: FOLLOW_UP_DONE_BASE_MINUTES_AGO - thread * 2,
            });
        }
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let guard = 0; guard < 10; guard++) {
            const { page } = await store.listTasks({
                state: 'past',
                sort: 'newest',
                limit: 10,
                ...(cursor ? { cursor } : {}),
            });
            seen.push(...page.items.map((task) => task.id));
            if (page.nextCursor === null) break;
            cursor = page.nextCursor;
        }
        expect(seen).toHaveLength(THREAD_COUNT);
        expect(new Set(seen).size).toBe(THREAD_COUNT);
    });
});

describe.skipIf(!enabled)('listTasks: organization-wide summary', () => {
    it('names the newest run of the thread as headRunId, never the root or an older run', async () => {
        const root = await craft({ status: 'succeeded', createdMinutesAgo: 60, finishedMinutesAgo: 55 });
        await craft({ root, parent: root, status: 'failed', createdMinutesAgo: 40, finishedMinutesAgo: 35 });
        const head = await craft({ root, parent: root, status: 'running', createdMinutesAgo: 10 });

        const { page } = await store.listTasks({ state: 'running', sort: 'newest', limit: 30 });

        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({ id: root, headRunId: head, status: 'running' });
    });

    // A retry is a thread member with no parent: it folds into its task, never a second one.
    it('folds a parentless retry row into its thread', async () => {
        const root = await craft({ status: 'failed', createdMinutesAgo: 60, finishedMinutesAgo: 55 });
        const retry = await craft({ root, status: 'running', createdMinutesAgo: 10 });

        const { navigation, page } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });

        expect(navigation.counts).toEqual({ running: 1, review: 0, past: 0, archived: 0 });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({ id: root, headRunId: retry });
    });

    it('caps the running preview at three and the review preview at five, newest first', async () => {
        const RUNNING = 4;
        const REVIEW = 6;
        const running: string[] = [];
        for (let i = 0; i < RUNNING; i++) running.push(await craft({ status: 'running', createdMinutesAgo: 10 + i }));
        const review: string[] = [];
        for (let i = 0; i < REVIEW; i++) {
            review.push(await craft({ status: 'succeeded', createdMinutesAgo: 30 + i, finishedMinutesAgo: 30 + i }));
        }

        const { navigation } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });

        expect(navigation.counts).toEqual({ running: RUNNING, review: REVIEW, past: 0, archived: 0 });
        expect(navigation.running.map((task) => task.id)).toEqual(running.slice(0, 3));
        expect(navigation.review.map((task) => task.id)).toEqual(review.slice(0, 5));
    });

    it('keeps counts and previews organization-wide while the page obeys the filters', async () => {
        const RUNNING_STARTED_MINUTES_AGO = 59;
        await craft({
            status: 'running',
            createdMinutesAgo: 60,
            startedMinutesAgo: RUNNING_STARTED_MINUTES_AGO,
            repo: 'acme/one',
        });
        await craft({ status: 'succeeded', createdMinutesAgo: 50, finishedMinutesAgo: 45, repo: 'acme/two' });
        await craft({
            status: 'failed',
            createdMinutesAgo: 40,
            finishedMinutesAgo: 35,
            doneMinutesAgo: 30,
            repo: 'acme/three',
        });

        const { navigation, page } = await store.listTasks({
            state: 'review',
            sort: 'newest',
            limit: 30,
            repo: 'acme/two',
        });
        expect(navigation.counts).toEqual({ running: 1, review: 1, past: 1, archived: 0 });
        expect(navigation.running).toHaveLength(1);
        expect(navigation.review).toHaveLength(1);
        // Preview rows arrive through the json path, where stamps read back as offset strings —
        // the shape stampOf exists to normalize. A regression there would null these stamps.
        expect(navigation.running[0]).toMatchObject({ repo: 'acme/one' });
        expect(Math.abs(minutesAgo(navigation.running[0]!.createdAt) - 60)).toBeLessThan(2);
        expect(Math.abs(minutesAgo(navigation.running[0]!.activityAt) - RUNNING_STARTED_MINUTES_AGO)).toBeLessThan(2);
        expect(page.items.map((task) => task.repo)).toEqual(['acme/two']);
    });

    it('never mixes another organization into counts, previews, page or search', async () => {
        await craft({ status: 'running', createdMinutesAgo: 60, startedMinutesAgo: 59, command: 'mine running' });
        await craft({ status: 'succeeded', createdMinutesAgo: 50, finishedMinutesAgo: 45, command: 'mine review' });

        const LEASE_SECONDS = 300;
        const other = await mustCreate(otherOrgStore.create('theirs', null, { repo: null, executor: null }));
        const claim = await otherOrgStore.claim('w1', LEASE_SECONDS);
        await otherOrgStore.complete(other.id, claim!.leaseToken, { status: 'succeeded', exitCode: 0, output: null });

        const { navigation, page } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });
        expect(navigation.counts).toEqual({ running: 1, review: 1, past: 0, archived: 0 });
        expect(navigation.running.map((task) => task.command)).toEqual(['mine running']);
        expect(navigation.review.map((task) => task.command)).toEqual(['mine review']);
        // `mine review` finished 45 minutes ago; `mine running` last changed 59 minutes ago.
        expect(page.items.map((task) => task.command)).toEqual(['mine review', 'mine running']);

        const search = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30, q: 'theirs' });
        expect(search.page.items).toEqual([]);
    });

    it('carries no run detail: no output, no gates, no runtime object', async () => {
        const root = await craft({
            status: 'running',
            createdMinutesAgo: 30,
            startedMinutesAgo: 29,
            runtime: {
                cpuPercent: 1,
                memUsedMb: 2,
                memPercent: 3,
                activity: 'line',
                sampledAt: '2026-09-10T11:59:00Z',
            },
        });

        const { page } = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });
        expect(page.items[0]!.id).toBe(root);
        expect(Object.keys(page.items[0]!).sort()).toEqual([
            'activity',
            'activityAt',
            'archivedAt',
            'author',
            'cancelRequestedAt',
            'command',
            'createdAt',
            'doneAt',
            'executor',
            // The stamped scope beside the label (issue 391) — selection metadata, still bounded.
            'executorScope',
            // The thread's newest run, so a status is never read off the root.
            'headRunId',
            'id',
            // Whether any run of the thread holds an answerable agent question.
            'needsAnswer',
            'repo',
            'status',
            'summary',
            // The root's stored title (122); null while the fallback stands.
            'title',
            'titleOrigin',
            'titleRevision',
            // The PR-wait fields (036) ride the summary contract; this thread never waited, so all
            // three read null.
            'waitReason',
            'waitTerminalReason',
            'waitingSince',
            // A pending wait for other tasks (210): the thread waits, whatever its last run's status says.
            'waitsForTasks',
        ]);
        expect(JSON.stringify(page.items[0])).not.toContain('cpuPercent');
    });
});

describe.skipIf(!enabled)('listTaskTrees', () => {
    /** A task below `parent`: the link is set by SQL after `craft`, as a task caller's create would. */
    const below = async (parent: string, shape: CraftShape = {}): Promise<string> => {
        const id = await craft(shape);
        await sql`update job set orchestrator_root_job_id = ${parent} where org_id = ${ORG} and id = ${id}`;
        return id;
    };
    /** An open question of the task's running run, asked under its own lease. */
    const ask = async (id: string): Promise<void> => {
        const token = randomUUID();
        await sql`update job set status = 'running', lease_token = ${token} where org_id = ${ORG} and id = ${id}`;
        await sql`
            insert into job_question (org_id, job_id, question_id, attempt, claim_seq, lease_token, questions, state)
            values (${ORG}, ${id}, ${randomUUID()}, 1, 1, ${token}, ${sql.json([{ question: 'Which?' }])}, 'pending')`;
    };
    const closeQuestions = (id: string) =>
        sql`update job_question set state = 'answered', answered_at = now() where org_id = ${ORG} and job_id = ${id}`;
    const trees = (over: Partial<Parameters<JobSlices['listTaskTrees']>[0]> = {}) =>
        store.listTaskTrees({ state: 'attention', sort: 'newest', limit: 30, ...over });
    const lineIds = (row: { below: { lines: { id: string }[] } }) => row.below.lines.map((line) => line.id);
    const done = { status: 'succeeded', doneMinutesAgo: 1 } as const;

    it('a tree is one row: the top task as before, every task below at any depth, a parent before its child', async () => {
        const top = await craft({ status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 10, command: 'the top' });
        const mid = await below(top, { status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 9 });
        const leaf = await below(mid, { status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 8 });
        const side = await below(top, { status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 7 });
        const { page } = await trees();
        expect(page.items.map((row) => row.id)).toEqual([top]);
        const row = page.items[0]!;
        expect(row.command).toBe('the top');
        expect(row.below.total).toBe(3);
        expect(lineIds(row)).toEqual([mid, leaf, side]);
        expect(row.below.lines.map((line) => line.parentTaskId)).toEqual([top, mid, top]);
        expect(row.below.lines.every((line) => !('command' in line))).toBe(true);
    });

    it("without tasks below, state, order and counts equal the flat list's", async () => {
        const shapes: CraftShape[] = [
            { status: 'queued' },
            { status: 'running', startedMinutesAgo: 1 },
            { status: 'succeeded', finishedMinutesAgo: 1 },
            { status: 'failed', finishedMinutesAgo: 1 },
            { status: 'dead', finishedMinutesAgo: 1 },
            { status: 'stopped', finishedMinutesAgo: 1 },
            { status: 'succeeded', finishedMinutesAgo: 1, doneMinutesAgo: 1 },
        ];
        let minutes = 100;
        for (const shape of shapes) {
            minutes -= 10;
            await craft({ ...shape, createdMinutesAgo: minutes });
        }
        const archived = await craft({ status: 'succeeded', finishedMinutesAgo: 1, createdMinutesAgo: 5 });
        await sql`update job set archived_at = now() where org_id = ${ORG} and id = ${archived}`;
        const waiting = await craft({ status: 'succeeded', finishedMinutesAgo: 1, createdMinutesAgo: 4 });
        await enterWait(waiting);
        const waitsTasks = await craft({ status: 'succeeded', finishedMinutesAgo: 1, createdMinutesAgo: 3 });
        await sql`
            insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
            values (${ORG}, ${waitsTasks}, ${waitsTasks}, ${waitsTasks}, ${[randomUUID()]}::uuid[], 'all', now() + interval '1 hour')`;
        for (const state of ['attention', 'running', 'review', 'past', 'archived'] as const) {
            for (const sort of ['newest', 'oldest'] as const) {
                const flat = await store.listTasks({ state, sort, limit: 30 });
                const tree = await trees({ state, sort });
                expect(tree.page.items.map((row) => row.id)).toEqual(flat.page.items.map((item) => item.id));
                expect(tree.page.items.every((row) => row.below.total === 0)).toBe(true);
                expect(tree.navigation.counts).toEqual(flat.navigation.counts);
                expect(tree.navigation.running.map((row) => row.id)).toEqual(flat.navigation.running.map((i) => i.id));
                expect(tree.navigation.review.map((row) => row.id)).toEqual(flat.navigation.review.map((i) => i.id));
            }
        }
    });

    it('needs attention: the top not done, or a task below unfinished or failed; not a finished one that is not done', async () => {
        const cases: { name: string; top: CraftShape; kid: CraftShape; state: string }[] = [
            { name: 'top done, kid succeeded', top: done, kid: { status: 'succeeded' }, state: 'past' },
            { name: 'top done, kid failed', top: done, kid: { status: 'failed' }, state: 'review' },
            { name: 'top done, kid dead', top: done, kid: { status: 'dead' }, state: 'review' },
            {
                name: 'top done, kid failed and done',
                top: done,
                kid: { status: 'failed', doneMinutesAgo: 1 },
                state: 'past',
            },
            { name: 'top done, kid stopped', top: done, kid: { status: 'stopped' }, state: 'past' },
            { name: 'top done, kid queued', top: done, kid: { status: 'queued' }, state: 'running' },
            {
                name: 'top not done, kid succeeded',
                top: { status: 'succeeded' },
                kid: { status: 'succeeded' },
                state: 'review',
            },
        ];
        const ids = new Map<string, string>();
        for (const c of cases) {
            const top = await craft({ ...c.top, command: c.name, finishedMinutesAgo: 1 });
            await below(top, { ...c.kid, finishedMinutesAgo: 1 });
            ids.set(c.name, top);
        }
        const all = (
            await Promise.all((['running', 'review', 'past'] as const).map((state) => trees({ state })))
        ).flatMap((result, index) => result.page.items.map((row) => [row.command, row.state, index] as const));
        for (const c of cases)
            expect(all.filter(([command]) => command === c.name).map(([, s]) => s)).toEqual([c.state]);
        const attention = await trees();
        expect(attention.page.items.every((row) => row.state === 'running' || row.state === 'review')).toBe(true);
        expect(attention.navigation.counts.running + attention.navigation.counts.review).toBe(
            attention.page.items.length
        );
    });

    it('archived: only a wholly archived tree; one archived below is finished; one brought back puts the tree back', async () => {
        const top = await craft({ ...done, finishedMinutesAgo: 1 });
        const kid = await below(top, { status: 'succeeded', finishedMinutesAgo: 1 });
        const archive = (id: string, on: boolean) =>
            sql`update job set archived_at = ${on ? sql`now()` : null} where org_id = ${ORG} and id = ${id}`;
        await archive(kid, true);
        expect((await trees({ state: 'past' })).page.items.map((row) => row.id)).toEqual([top]);
        expect((await trees({ state: 'archived' })).page.items).toEqual([]);
        const past = (await trees({ state: 'past' })).page.items[0]!;
        expect(past.below.lines[0]).toMatchObject({ id: kid, finished: true });
        await archive(top, true);
        expect((await trees({ state: 'archived' })).page.items.map((row) => row.id)).toEqual([top]);
        await archive(kid, false);
        // Brought back by itself: the tree is not wholly archived, so it is in Past again, not in Archived.
        expect((await trees({ state: 'past' })).page.items.map((row) => row.id)).toEqual([top]);
        expect((await trees({ state: 'archived' })).page.items).toEqual([]);
        expect((await trees({ state: 'past' })).page.items[0]).toMatchObject({ archivedAt: expect.any(String) });
        expect(await trees({ state: 'attention' })).toMatchObject({ page: { items: [] } });
    });

    it('every task is in exactly one tree of one tab, and the counts equal what paging lists', async () => {
        const all: string[] = [];
        const kinds: CraftShape[] = [
            { status: 'running', startedMinutesAgo: 1 },
            { status: 'succeeded', finishedMinutesAgo: 1 },
            { status: 'succeeded', finishedMinutesAgo: 1, doneMinutesAgo: 1 },
            { status: 'failed', finishedMinutesAgo: 1 },
        ];
        for (let i = 0; i < 60; i++) {
            const top = await craft({ ...kinds[i % 4]!, createdMinutesAgo: 600 - i });
            all.push(top);
            for (let k = 0; k < i % 3; k++) {
                const kid = await below(top, { ...kinds[(i + k + 1) % 4]!, createdMinutesAgo: 590 - i + k });
                all.push(kid);
                if (i % 5 === 0) all.push(await below(kid, { ...kinds[(i + k + 2) % 4]!, createdMinutesAgo: 580 - i }));
            }
        }
        for (const sort of ['newest', 'oldest'] as const) {
            const seen: string[] = [];
            const counts = (await trees({ sort })).navigation.counts;
            for (const state of ['running', 'review', 'past', 'archived'] as const) {
                const listed: string[] = [];
                let cursor: string | undefined;
                do {
                    const result = await trees({ state, sort, limit: 3, cursor });
                    for (const row of result.page.items) listed.push(row.id, ...lineIds(row));
                    expect(result.page.items.length).toBeLessThanOrEqual(3);
                    cursor = result.page.nextCursor ?? undefined;
                } while (cursor !== undefined);
                const topsListed = listed.filter((id) => all.includes(id)).length;
                expect(topsListed).toBe(listed.length);
                seen.push(...listed);
                const tops = new Set((await trees({ state, sort, limit: 200 })).page.items.map((row) => row.id));
                expect(tops.size).toBe(counts[state]);
            }
            expect(seen.sort()).toEqual([...all].sort());
        }
    });

    it('the newest activity anywhere in the tree orders it, ties by id across a page', async () => {
        const old = await craft({ status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 100 });
        const quiet = await craft({ status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 50 });
        await below(old, { status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 1 });
        const first = await trees();
        expect(first.page.items.map((row) => row.id)).toEqual([old, quiet]);
        expect(first.page.items[0]!.treeActivityAt > first.page.items[0]!.activityAt).toBe(true);
        const stamp = new Date(Date.now() - 3_600_000).toISOString();
        const tied = [
            await craft({ status: 'running', at: { created: stamp, started: stamp } }),
            await craft({ status: 'running', at: { created: stamp, started: stamp } }),
            await craft({ status: 'running', at: { created: stamp, started: stamp } }),
        ]
            .sort()
            .reverse();
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
            const page = await trees({ limit: 1, cursor });
            ids.push(...page.page.items.map((row) => row.id));
            cursor = page.page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        expect(ids.filter((id) => tied.includes(id))).toEqual(tied);
        expect(new Set(ids).size).toBe(ids.length);
    });

    it('a question at any depth, on a tree of the last page, is in asking on the first page and still at its place in the pages', async () => {
        const top = await craft({ status: 'running', startedMinutesAgo: 500, createdMinutesAgo: 500 });
        const mid = await below(top, { status: 'running', startedMinutesAgo: 495, createdMinutesAgo: 495 });
        const leaf = await below(mid, { status: 'running', startedMinutesAgo: 490, createdMinutesAgo: 490 });
        await ask(leaf);
        for (let i = 0; i < 5; i++)
            await craft({ status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 400 - i });
        const first = await trees({ limit: 2 });
        expect(first.asking?.total).toBe(1);
        expect(first.asking?.items.map((row) => row.id)).toEqual([top]);
        expect(first.asking?.items[0]).toMatchObject({ asks: true, below: { asking: 1 } });
        expect(first.page.items.map((row) => row.id)).not.toContain(top);
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
            const page = await trees({ limit: 2, cursor });
            ids.push(...page.page.items.map((row) => row.id));
            cursor = page.page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        expect(ids).toContain(top);
        expect(ids).toHaveLength(6);
        const previews = await trees();
        expect(previews.navigation.running[0]!.id).toBe(top);
    });

    it('a question that opens or closes between two pages skips and repeats no tree', async () => {
        const tops: string[] = [];
        for (let i = 0; i < 6; i++)
            tops.push(await craft({ status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 300 - i * 10 }));
        const first = await trees({ limit: 2 });
        const seen = first.page.items.map((row) => row.id);
        await ask(tops[5]!);
        await ask(tops[0]!);
        const second = await trees({ limit: 2, cursor: first.page.nextCursor! });
        seen.push(...second.page.items.map((row) => row.id));
        await closeQuestions(tops[5]!);
        let cursor = second.page.nextCursor ?? undefined;
        while (cursor !== undefined) {
            const page = await trees({ limit: 2, cursor });
            seen.push(...page.page.items.map((row) => row.id));
            cursor = page.page.nextCursor ?? undefined;
        }
        expect(seen.sort()).toEqual([...tops].sort());
    });

    it('asking obeys tab and filters, is null on a cursor page, and past its maximum total still counts all', async () => {
        const askers: string[] = [];
        for (let i = 0; i < 52; i++) {
            const id = await craft({
                status: 'running',
                startedMinutesAgo: 1,
                createdMinutesAgo: 200 - i,
                repo: i === 0 ? 'acme/other' : 'acme/widgets',
            });
            await ask(id);
            askers.push(id);
        }
        const first = await trees({ limit: 3 });
        expect(first.asking?.total).toBe(52);
        expect(first.asking?.items).toHaveLength(50);
        expect(first.page.nextCursor).not.toBeNull();
        expect((await trees({ limit: 3, cursor: first.page.nextCursor! })).asking).toBeNull();
        expect((await trees({ state: 'past' })).asking).toEqual({ total: 0, items: [] });
        const repo = await trees({ repo: 'acme/other' });
        expect(repo.asking?.items.map((row) => row.id)).toEqual([askers[0]]);
    });

    it('search, repository and author find a task at any depth, all on the same task; the tree comes once', async () => {
        const top = await craft({ status: 'running', startedMinutesAgo: 1, command: 'plain top', repo: 'acme/top' });
        const kid = await below(top, {
            status: 'running',
            startedMinutesAgo: 1,
            command: 'needle one',
            repo: 'acme/kid',
            author: OTHER_AUTHOR,
        });
        const leaf = await below(kid, {
            status: 'running',
            startedMinutesAgo: 1,
            command: 'needle two',
            repo: 'acme/top',
        });
        await craft({ status: 'running', startedMinutesAgo: 1, command: 'unrelated' });
        const q = await trees({ q: 'NEEDLE' });
        expect(q.page.items.map((row) => row.id)).toEqual([top]);
        expect(lineIds(q.page.items[0]!)).toEqual(expect.arrayContaining([kid, leaf]));
        expect((await trees({ repo: 'acme/kid' })).page.items.map((row) => row.id)).toEqual([top]);
        expect((await trees({ author: 'tasks-other' })).page.items.map((row) => row.id)).toEqual([top]);
        expect((await trees({ q: 'needle', repo: 'acme/top' })).page.items.map((row) => row.id)).toEqual([top]);
        expect((await trees({ q: 'needle one', repo: 'acme/top' })).page.items).toEqual([]);
        expect((await trees({ repo: 'acme/kid', author: 'tasks-cat' })).page.items).toEqual([]);
        expect((await trees({ q: 'nothing' })).page.items).toEqual([]);
    });

    it('a match is a shown line though it is finished, with its parents; a repository the top task shares unfolds nothing', async () => {
        const top = await craft({ ...done, finishedMinutesAgo: 1, command: 'top', repo: 'acme/a' });
        const mid = await below(top, { status: 'succeeded', finishedMinutesAgo: 1, command: 'mid', repo: 'acme/a' });
        const hit = await below(mid, { status: 'succeeded', finishedMinutesAgo: 1, command: 'needle', repo: 'acme/a' });
        const other = await below(top, {
            status: 'succeeded',
            finishedMinutesAgo: 1,
            command: 'other',
            repo: 'acme/b',
        });
        const search = (await trees({ state: 'past', q: 'needle' })).page.items[0]!;
        const lines = Object.fromEntries(search.below.lines.map((line) => [line.id, line.finished]));
        expect(lines).toEqual({ [mid]: false, [hit]: false, [other]: true });
        const repoShared = (await trees({ state: 'past', repo: 'acme/a' })).page.items[0]!;
        expect(repoShared.below.lines.every((line) => line.finished)).toBe(true);
        const repoBelow = (await trees({ state: 'past', repo: 'acme/b' })).page.items[0]!;
        expect(Object.fromEntries(repoBelow.below.lines.map((line) => [line.id, line.finished]))).toEqual({
            [mid]: true,
            [hit]: true,
            [other]: false,
        });
    });

    it('of 120 tasks below 30 lines are sent: matches, questions and open branches first, parents always; the totals count all', async () => {
        const top = await craft({ status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 1000 });
        const chain: string[] = [top];
        const all: string[] = [];
        for (let i = 0; i < 119; i++) {
            const parent = i < 5 ? chain[chain.length - 1]! : chain[i % 5]!;
            const id = await below(parent, { ...done, finishedMinutesAgo: 1, createdMinutesAgo: 900 - i });
            if (i < 5) chain.push(id);
            all.push(id);
        }
        const deep = await below(all[10]!, { status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 1 });
        await ask(deep);
        const row = (await trees()).page.items[0]!;
        expect(row.below).toMatchObject({ total: 120, asking: 1 });
        expect(row.below.lines).toHaveLength(30);
        expect(row.below.finished).toBe(118);
        const listed = new Set([top, ...lineIds(row)]);
        expect(listed.has(deep)).toBe(true);
        for (const line of row.below.lines) expect(listed.has(line.parentTaskId)).toBe(true);
        const order = lineIds(row);
        for (const line of row.below.lines)
            expect(order.indexOf(line.parentTaskId) < order.indexOf(line.id) || line.parentTaskId === top).toBe(true);
    });

    it('a finished task with open work below it is not behind finished', async () => {
        const top = await craft({ status: 'running', startedMinutesAgo: 1 });
        const doneKid = await below(top, { status: 'succeeded', finishedMinutesAgo: 1 });
        const openLeaf = await below(doneKid, { status: 'running', startedMinutesAgo: 1 });
        const finishedKid = await below(top, { status: 'succeeded', finishedMinutesAgo: 1 });
        const row = (await trees()).page.items[0]!;
        const finished = Object.fromEntries(row.below.lines.map((line) => [line.id, line.finished]));
        expect(finished).toEqual({ [doneKid]: false, [openLeaf]: false, [finishedKid]: true });
        expect(row.below.finished).toBe(1);
    });

    it("previews put a tree that asks first; open names the tree and the nested task, also from a later run's id, null for an unknown one", async () => {
        const quiet = await craft({ status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 1 });
        const top = await craft({ status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 50 });
        const kid = await below(top, { status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 49 });
        await ask(kid);
        const follow = await craft({ parent: kid, status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 2 });
        const result = await trees({ open: kid });
        expect(result.navigation.running.map((row) => row.id)).toEqual([top, quiet]);
        expect(result.navigation.open?.tree.id).toBe(top);
        expect(result.navigation.open?.line?.id).toBe(kid);
        expect((await trees({ open: follow })).navigation.open?.line?.id).toBe(kid);
        const onTop = await trees({ open: top });
        expect(onTop.navigation.open).toMatchObject({ tree: { id: top }, line: null });
        expect((await trees({ open: randomUUID() })).navigation.open).toBeNull();
        expect((await trees()).navigation.open).toBeNull();
    });

    it("a caller's tree starts at its own thread and names nothing above or beside it", async () => {
        const above = await craft({ status: 'running', startedMinutesAgo: 1, command: 'above' });
        const own = await below(above, { status: 'running', startedMinutesAgo: 1, command: 'own' });
        const kid = await below(own, { status: 'running', startedMinutesAgo: 1, command: 'kid' });
        await below(above, { status: 'running', startedMinutesAgo: 1, command: 'beside' });
        const result = await trees({ within: own });
        expect(result.page.items.map((row) => row.id)).toEqual([own]);
        expect(lineIds(result.page.items[0]!)).toEqual([kid]);
        expect(result.navigation.counts.running).toBe(1);
        expect(JSON.stringify(result)).not.toContain('above');
    });

    it('a task whose parent is not listed stands as a row of its own', async () => {
        const parent = await craft({ status: 'running', startedMinutesAgo: 1 });
        const kid = await below(parent, { status: 'running', startedMinutesAgo: 1 });
        await sql`update job set is_replay = true where org_id = ${ORG} and id = ${parent}`;
        const { page } = await trees();
        expect(page.items.map((row) => row.id)).toEqual([kid]);
    });

    it("another organization's task never appears, also when searched", async () => {
        const foreign = await craftJob(
            { sql, org: OTHER_ORG, author: AUTHOR },
            { status: 'running', command: 'foreign needle' }
        );
        await craftJob({ sql, org: OTHER_ORG, author: AUTHOR }, { status: 'running', command: 'x', parent: foreign });
        await craft({ status: 'running', startedMinutesAgo: 1, command: 'mine' });
        const result = await trees({ q: 'needle' });
        expect(result.page.items).toEqual([]);
        expect(JSON.stringify(await trees())).not.toContain(foreign);
    });

    it('a failed second statement throws', async () => {
        const top = await craft({ status: 'running', startedMinutesAgo: 1 });
        await below(top, { status: 'running', startedMinutesAgo: 1 });
        const failing = jobStoreOf({
            sql: new Proxy(sql, {
                get(target, prop, receiver) {
                    if (prop !== 'begin') return Reflect.get(target, prop, receiver);
                    return (options: string, run: (tx: Sql) => unknown) =>
                        target.begin(options, (tx) => {
                            let calls = 0;
                            return run(
                                new Proxy(tx as never, {
                                    apply(fn, thisArg, args) {
                                        if (++calls === 3) throw new Error('boom');
                                        return Reflect.apply(fn, thisArg, args);
                                    },
                                })
                            );
                        });
                },
            }) as Sql,
            orgId: ORG,
        });
        await expect(failing.listTaskTrees({ state: 'attention', sort: 'newest', limit: 30 })).rejects.toThrow('boom');
    });

    it('a filter on a task without a repository or an author never makes a line null', async () => {
        const bare = await craft({
            finishedMinutesAgo: 1,
            ...done,
            repo: null,
            author: null,
            command: 'bare top',
        });
        const hit = await below(bare, { status: 'succeeded', finishedMinutesAgo: 1, repo: 'acme/x', command: 'hit' });
        const noRepo = await below(bare, { status: 'succeeded', finishedMinutesAgo: 1, repo: null, command: 'norepo' });
        const withTop = await craft({ ...done, finishedMinutesAgo: 1, repo: 'acme/x', command: 'top with repo' });
        const bareKid = await below(withTop, {
            status: 'succeeded',
            finishedMinutesAgo: 1,
            repo: null,
            author: null,
            command: 'bare kid',
        });
        const byRepo = await trees({ state: 'past', repo: 'acme/x' });
        const rows = Object.fromEntries(byRepo.page.items.map((row) => [row.id, row]));
        expect(Object.keys(rows).sort()).toEqual([bare, withTop].sort());
        const lines = (id: string) => rows[id]!.below.lines;
        expect(lines(bare).find((l) => l.id === hit)!.finished).toBe(false);
        expect(lines(bare).find((l) => l.id === noRepo)!.finished).toBe(true);
        expect(rows[bare]!.below.finished).toBe(1);
        expect(lines(withTop).find((l) => l.id === bareKid)!.finished).toBe(true);
        expect(rows[withTop]!.below.finished).toBe(1);
        const byAuthor = await trees({ state: 'past', author: 'tasks-cat' });
        for (const row of byAuthor.page.items) {
            expect(row.below.lines.every((l) => typeof l.finished === 'boolean')).toBe(true);
            expect(row.below.finished).toBe(row.below.lines.filter((l) => l.finished).length);
        }
        const none = await trees({ state: 'past', author: 'tasks-other' });
        expect(none.page.items).toEqual([]);
    });

    it('the 30-line cut holds when tasks have no repository or author', async () => {
        const top = await craft({ status: 'running', startedMinutesAgo: 1, repo: 'acme/x' });
        const ids: string[] = [];
        for (let i = 0; i < 40; i++)
            ids.push(
                await below(top, {
                    ...done,
                    finishedMinutesAgo: 1,
                    createdMinutesAgo: 100 - i,
                    repo: i % 2 ? null : 'acme/x',
                    author: i % 3 ? null : AUTHOR,
                })
            );
        const row = (await trees({ repo: 'acme/x' })).page.items[0]!;
        expect(row.below.total).toBe(40);
        expect(row.below.lines).toHaveLength(30);
        // the shown matches come first: every sent line of acme/x is open, the cut drops finished ones
        const first = row.below.lines.filter((l) => !l.finished).map((l) => l.id);
        expect(first.every((id) => ids.indexOf(id) % 2 === 0)).toBe(true);
        expect(row.below.finished + row.below.lines.filter((l) => !l.finished).length).toBe(40);
    });

    it('a circle of links ends the read, repeats no line and loses no top task', async () => {
        const a = await craft({ status: 'running', startedMinutesAgo: 1, command: 'circle a' });
        const b = await below(a, { status: 'running', startedMinutesAgo: 1, command: 'circle b' });
        await sql`update job set orchestrator_root_job_id = ${b} where org_id = ${ORG} and id = ${a}`;
        const lone = await craft({ status: 'running', startedMinutesAgo: 1, command: 'lone' });
        const { page } = await trees();
        const ids = page.items.map((row) => row.id);
        expect(ids).toContain(lone);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids.filter((id) => id === a || id === b).length).toBeGreaterThanOrEqual(1);
        for (const row of page.items) {
            const lineIds = row.below.lines.map((l) => l.id);
            expect(new Set(lineIds).size).toBe(lineIds.length);
        }
    });

    it('a tree deeper than the walk ends the read, repeats no line and loses no top task', async () => {
        const top = await craft({ status: 'running', startedMinutesAgo: 1, command: 'deep top' });
        let parent = top;
        const chain: string[] = [];
        for (let i = 0; i < 40; i++) {
            parent = await below(parent, { status: 'running', startedMinutesAgo: 1, createdMinutesAgo: 90 - i });
            chain.push(parent);
        }
        const lone = await craft({ status: 'running', startedMinutesAgo: 1, command: 'lone two' });
        const { page } = await trees();
        const ids = page.items.map((row) => row.id);
        expect(ids).toContain(top);
        expect(ids).toContain(lone);
        const row = page.items.find((r) => r.id === top)!;
        const lineIds = row.below.lines.map((l) => l.id);
        expect(new Set(lineIds).size).toBe(lineIds.length);
        expect(lineIds.length).toBeLessThanOrEqual(chain.length);
        // every task is somewhere: a top task of its own, or a line of one
        const seen = new Set([...ids, ...page.items.flatMap((r) => r.below.lines.map((l) => l.id))]);
        expect(seen.has(top)).toBe(true);
    });

    it('the flat list still has one row per task (guard)', async () => {
        const top = await craft({ status: 'running', startedMinutesAgo: 1 });
        const kid = await below(top, { status: 'running', startedMinutesAgo: 1 });
        const flat = await store.listTasks({ state: 'attention', sort: 'newest', limit: 30 });
        expect(flat.page.items.map((item) => item.id).sort()).toEqual([top, kid].sort());
    });
});
