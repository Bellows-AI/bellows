import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { PrFacts } from '@factory-ai/core/pr';
import type { PrReader } from '../src/pr-reader.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { createPrLifecycleStore, type PrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { GitHubReadError } from '../src/github/pr-read.js';
import { createPrFollower, type PrFollower } from '../src/pr-follower.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { newAgent } from './fixtures-agents.js';
import { mustCreate } from './fixtures-jobs.js';
import { facts as prFacts } from './pr-fixtures.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { mergeMethods } from '../src/db/jobs/job-store-merge.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, mergeMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * The PR follower against a real database (docs/pr-follower.md): the periodic
 * read that makes the webhook-only merge close converge without the webhook. GitHub is a fake
 * reader; every test here delivers NO webhook unless it says so. What the fake cannot prove is the
 * installation's real rate limit, only that the board stops reading once told to.
 */

const enabled = Boolean(process.env.DATABASE_URL);

const ORG = testOrg();
const OTHER = testOrg();
const ALICE = testUser('alice-follow');
const REPO = 'acme/widgets';
const WORKER = 'worker-1';
const LEASE_SECONDS = 300;
const MINUTE = 60_000;

const db = useTestDb({ orgs: [ORG, OTHER], users: [ALICE], max: 10 });

let sql: Sql;
let prs: PrLifecycleStore;
let jobs: JobSlices;
let follower: PrFollower;

/** What the fake GitHub answers per PR number, and which numbers were actually read. */
const github = { replies: new Map<number, PrFacts | Error>(), reads: [] as number[] };
const reader: PrReader = {
    async readPullRequest(_repo, number) {
        github.reads.push(number);
        const reply = github.replies.get(number);
        if (reply === undefined) throw new GitHubReadError('not found', 'not_found');
        if (reply instanceof Error) throw reply;
        return reply;
    },
};

const followerFor = (
    orgId: string,
    jobStore: JobSlices,
    options: { concurrency?: number; reader?: PrReader; now?: () => Date } = {}
) =>
    createPrFollower({
        sql,
        orgId,
        reader: options.reader ?? reader,
        recordMerge: (repo, number, deliveryId, mergedAt) => jobStore.closeMergedPr(repo, number, deliveryId, mergedAt),
        // The first poll of a new row is spread over the interval in production; a test wants it due.
        spreadMs: 0,
        ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
        ...(options.now === undefined ? {} : { now: options.now }),
    });

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    prs = createPrLifecycleStore({ sql, orgId: ORG });
    jobs = jobStoreOf({ sql, orgId: ORG, prs });
});

beforeEach(() => {
    github.replies.clear();
    github.reads.length = 0;
    // A follower holds the installation's rate-limit pause in memory; a pause one test earned must not outlive it.
    if (enabled) follower = followerFor(ORG, jobs);
});

let nextPr = 3000;

/** The PR as GitHub reports it: open. */
const openPr = (number: number): PrFacts => prFacts(number, { repo: REPO });

const mergedPr = (number: number): PrFacts =>
    prFacts(number, {
        repo: REPO,
        state: 'closed',
        merged: true,
        mergedAt: new Date().toISOString(),
        mergeCommitSha: `m${number}`,
    });

const closedPr = (number: number): PrFacts => prFacts(number, { repo: REPO, state: 'closed', merged: false });

/** Makes every followed PR due now, standing in for the interval passing. */
const makeDue = () => sql`update pr_follow set next_poll_at = now() - interval '1 second' where org_id = ${ORG}`;

/** A thread that finished and published `number`: the thread a merge closes. */
async function plainThread(): Promise<{ root: string; number: number }> {
    nextPr += 1;
    const number = nextPr;
    const { id: root } = await mustCreate(jobs.create('plain work', null, { repo: REPO, executor: null }));
    const claim = (await jobs.claim(WORKER, LEASE_SECONDS)) as Claim;
    await jobs.complete(claim.id, claim.leaseToken, {
        status: 'succeeded',
        exitCode: 0,
        output: 'published',
        publication: {
            repo: REPO,
            prNumber: number,
            prUrl: `https://github.com/${REPO}/pull/${number}`,
            headBranch: `factory/${root}`,
            baseBranch: 'main',
        },
    });
    return { root, number };
}

const doneAtOf = async (root: string): Promise<Date | null> =>
    (await sql<{ done_at: Date | null }[]>`select done_at from job where org_id = ${ORG} and id = ${root}`)[0]!.done_at;

const mergeRows = async (number: number) =>
    sql<{ delivery_id: string }[]>`select delivery_id from pr_merge where org_id = ${ORG} and pr_number = ${number}`;

const followRow = async (number: number) =>
    (
        await sql<{ failures: number; error_code: string | null; next_poll_at: Date }[]>`
        select failures, error_code, next_poll_at from pr_follow
        where org_id = ${ORG} and pr_number = ${number}`
    )[0];

describe.skipIf(!enabled)('PR follower — a lost webhook still converges', () => {
    it('closes a thread whose PR merged, with no webhook delivered', async () => {
        const { root, number } = await plainThread();
        github.replies.set(number, mergedPr(number));
        expect(await doneAtOf(root)).toBeNull();

        await follower.observeDue();

        expect(await doneAtOf(root)).not.toBeNull();
        expect((await mergeRows(number)).map((row) => row.delivery_id)).toEqual([`observed:m${number}`]);
    });

    it('does not close a thread whose PR was closed unmerged, and reads it less often', async () => {
        const { root, number } = await plainThread();
        github.replies.set(number, closedPr(number));

        await follower.observeDue();

        expect(await doneAtOf(root)).toBeNull();
        expect((await followRow(number))!.next_poll_at.getTime()).toBeGreaterThan(Date.now() + 30 * MINUTE);
        expect(await mergeRows(number)).toEqual([]);
    });
});

describe.skipIf(!enabled)('PR follower — idempotent beside the webhook', () => {
    it('does not read a PR whose merge the webhook already recorded', async () => {
        const { root, number } = await plainThread();
        await jobs.closeMergedPr(REPO, number, 'guid-merge');
        github.replies.set(number, mergedPr(number));
        const closedAt = await doneAtOf(root);

        await follower.observeDue();

        expect(github.reads).toEqual([]);
        expect(await doneAtOf(root)).toEqual(closedAt);
        expect((await mergeRows(number)).map((row) => row.delivery_id)).toEqual(['guid-merge']);
    });

    it('applies a merge once when two replicas read it', async () => {
        const { number } = await plainThread();
        github.replies.set(number, mergedPr(number));
        const second = followerFor(ORG, jobs);

        await Promise.all([follower.observeDue(), second.observeDue()]);

        expect(await mergeRows(number)).toHaveLength(1);
    });
});

describe.skipIf(!enabled)('PR follower — a failed read is never an answer', () => {
    it('leaves the thread alone, records the failure and retries on the backoff', async () => {
        const { root, number } = await plainThread();
        github.replies.set(number, new GitHubReadError('boom', 'transport'));

        await follower.observeDue();

        expect(await doneAtOf(root)).toBeNull();
        const failed = await followRow(number);
        expect(failed).toMatchObject({ failures: 1, error_code: 'transport' });
        expect(failed!.next_poll_at.getTime()).toBeGreaterThan(Date.now());

        // Not due yet: the backoff holds.
        await follower.observeDue();
        expect(github.reads).toEqual([number]);

        // Due again and GitHub answers: the pass converges and the failure count resets.
        github.replies.set(number, mergedPr(number));
        await makeDue();
        await follower.observeDue();
        expect(github.reads).toEqual([number, number]);
        expect(await doneAtOf(root)).not.toBeNull();
    });

    it.each(['not_found', 'forbidden'] as const)('never reads %s as a closed PR', async (kind) => {
        const { root, number } = await plainThread();
        github.replies.set(number, new GitHubReadError('unreadable', kind));

        await follower.observeDue();

        expect(await doneAtOf(root)).toBeNull();
        expect(await mergeRows(number)).toEqual([]);
        expect(await followRow(number)).toMatchObject({ failures: 1, error_code: kind });
    });

    it('stops the whole pass at a rate limit and reads nothing more until it lifts', async () => {
        const first = await plainThread();
        const second = await plainThread();
        const limited = new GitHubReadError('limited', 'rate_limited', MINUTE);
        github.replies.set(first.number, limited);
        github.replies.set(second.number, limited);
        const single = followerFor(ORG, jobs, { concurrency: 1 });

        await single.observeDue();

        expect(github.reads).toHaveLength(1);
        await makeDue();
        await single.observeDue();
        expect(github.reads).toHaveLength(1);
    });
});

describe.skipIf(!enabled)('PR follower — what it reads', () => {
    it('reads a PR at most once per interval', async () => {
        const { number } = await plainThread();
        github.replies.set(number, openPr(number));

        await follower.observeDue();
        await follower.observeDue();

        expect(github.reads).toEqual([number]);
        expect((await followRow(number))!.next_poll_at.getTime()).toBeGreaterThan(Date.now() + MINUTE);
    });

    it('does not read a thread that is already done', async () => {
        const { root } = await plainThread();
        await jobs.markDone(root, null);

        await follower.observeDue();

        expect(github.reads).toEqual([]);
    });

    it("never reads another organization's PR", async () => {
        const otherPrs = createPrLifecycleStore({ sql, orgId: OTHER });
        const otherJobs = jobStoreOf({ sql, orgId: OTHER, prs: otherPrs });
        const { id: root } = await mustCreate(otherJobs.create('other org work', null, { repo: REPO, executor: null }));
        const claim = (await otherJobs.claim('worker-other', LEASE_SECONDS)) as Claim;
        await otherJobs.complete(claim.id, claim.leaseToken, {
            status: 'succeeded',
            exitCode: 0,
            output: 'published',
            publication: {
                repo: REPO,
                prNumber: 9100,
                prUrl: `https://github.com/${REPO}/pull/9100`,
                headBranch: `factory/${root}`,
                baseBranch: 'main',
            },
        });
        github.replies.set(9100, mergedPr(9100));

        await follower.observeDue();
        expect(github.reads).toEqual([]);

        await followerFor(OTHER, otherJobs).observeDue();
        expect(github.reads).toEqual([9100]);
    });

    it('forgets a PR no thread follows any more', async () => {
        const { root, number } = await plainThread();
        github.replies.set(number, openPr(number));
        await follower.observeDue();
        expect(await followRow(number)).toBeDefined();

        await jobs.markDone(root, null);
        await makeDue();
        await follower.observeDue();

        expect(await followRow(number)).toBeUndefined();
        expect(github.reads).toEqual([number]);
    });

    /** An agent thread whose pull request link `number` is open (or closed) with no publication behind it. */
    async function linkOnly(closed = false): Promise<{ root: string; number: number }> {
        const { root } = await plainThread();
        nextPr += 1;
        const number = nextPr;
        const agent = await newAgent(sql, ORG);
        await sql`delete from job_pr where org_id = ${ORG} and root_job_id = ${root}`;
        await sql`
            insert into agent_thread_link (org_id, agent_id, kind, repo, number, root_job_id, closed_at)
            values (${ORG}, ${agent.id}, 'github_pr', ${REPO}, ${number}, ${root}, ${closed ? new Date() : null})
        `;
        return { root, number };
    }

    it('reads the pull request of an open agent link that no thread published', async () => {
        const open = await linkOnly();
        const closed = await linkOnly(true);
        github.replies.set(open.number, openPr(open.number));
        github.replies.set(closed.number, openPr(closed.number));

        await follower.observeDue();

        expect(github.reads).toContain(open.number);
        expect(github.reads).not.toContain(closed.number);
    });

    it('closes the link when the follower reads the merge and leaves it after a failed read', async () => {
        const { number } = await linkOnly();
        const closedAt = () =>
            sql<{ closed_at: Date | null }[]>`
                select closed_at from agent_thread_link where org_id = ${ORG} and number = ${number}
            `.then((rows) => rows[0]!.closed_at);
        github.replies.set(number, new GitHubReadError('boom', 'transport'));

        await follower.observeDue();

        expect(await closedAt()).toBeNull();
        expect(await followRow(number)).toMatchObject({ failures: 1, error_code: 'transport' });

        github.replies.set(number, mergedPr(number));
        await makeDue();
        await follower.observeDue();

        expect(await mergeRows(number)).toHaveLength(1);
        expect(await closedAt()).not.toBeNull();
    });
});

describe.skipIf(!enabled)('PR follower — effects belong to the current claim', () => {
    it('applies nothing for a read taken by an owner whose lease another replica has since replaced', async () => {
        const { root, number } = await plainThread();
        let release: (facts: PrFacts) => void = () => {};
        const stalled: PrReader = {
            readPullRequest: () => new Promise<PrFacts>((resolve) => (release = resolve)),
        };
        const stale = followerFor(ORG, jobs, { reader: stalled });
        const pending = stale.observeDue();
        while ((await sql`select 1 from pr_follow where claim_token is not null`).length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }

        // The stalled owner's lease lapses; another replica reads the PR still open and commits.
        await sql`update pr_follow set claimed_until = now() - interval '1 second'`;
        github.replies.set(number, openPr(number));
        await follower.observeDue();
        expect(github.reads).toEqual([number]);

        release(mergedPr(number));
        await pending;

        expect(await doneAtOf(root)).toBeNull();
        expect(await mergeRows(number)).toEqual([]);
    });
});

describe.skipIf(!enabled)('PR follower — it never stops following a live thread', () => {
    it('catches a merge after the PR sat closed unmerged for days', async () => {
        const { root, number } = await plainThread();
        github.replies.set(number, closedPr(number));
        await follower.observeDue();
        expect(await doneAtOf(root)).toBeNull();
        expect((await followRow(number))!.next_poll_at.getTime()).toBeGreaterThan(Date.now());

        // The PR is reopened and merged days later, both webhooks lost.
        github.replies.set(number, mergedPr(number));
        const later = () => new Date(Date.now() + 5 * 24 * 60 * MINUTE);
        await followerFor(ORG, jobs, { now: later }).observeDue();

        expect(await doneAtOf(root)).not.toBeNull();
    });
});
