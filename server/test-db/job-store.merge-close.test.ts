import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { useTestDb } from './harness.js';
import { randomGithubId, testOrg } from './fixtures-accounts.js';
import { mustCreate, spendInterruptionBudget } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { mergeMethods } from '../src/db/jobs/job-store-merge.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { reclaimMethods } from '../src/db/jobs/job-store-reclaims.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        claimMethods,
        mergeMethods,
        readMethods,
        reclaimMethods,
        runControlMethods,
        threadActionMethods,
        titleMethods,
        workerMethods
    );
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * The merged-PR closure against a real database: a verified merge delivery closes
 * every thread published to that PR — done-stamped with no local actor, queued work stopped,
 * waits cancelled `pr merged`, the reclaim queued only when every member is terminal — while a
 * plain close, another org/repo/PR, a redelivery and a manual Reopen all leave exactly the
 * traces the issue demands.
 */

const enabled = Boolean(process.env.DATABASE_URL);

let sql: Sql;
let store: JobSlices;
let prs: ReturnType<typeof createPrLifecycleStore>;

const ORG = testOrg();
const OTHER_ORG = testOrg();
const WORKER = 'worker-1';
const REPO = 'acme/widgets';
const OTHER_REPO = 'acme/other';
const LEASE_SECONDS = 300;
const PULL = 7;
const SESSION = randomUUID();
const ALICE = { id: randomUUID(), githubUserId: randomGithubId(), login: 'alice-merge' };

const db = useTestDb({ orgs: [ORG, OTHER_ORG], users: [ALICE] });

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    prs = createPrLifecycleStore({ sql, orgId: ORG });
    store = jobStoreOf({ sql, orgId: ORG, prs });
});

/** A workflow-less thread taken to a terminal verdict, published to the suite's PR. */
const finishPublished = async (command: string, status: 'succeeded' | 'failed' = 'succeeded'): Promise<string> => {
    const { id } = await mustCreate(store.create(command, null, { repo: REPO, executor: null }));
    const claim = await store.claim(WORKER, LEASE_SECONDS);
    if (claim === null) throw new Error('claim refused');
    await store.session(id, claim.leaseToken, SESSION);
    await store.complete(id, claim.leaseToken, {
        status,
        exitCode: status === 'succeeded' ? 0 : 1,
        output: `${command} output`,
        publication: {
            repo: REPO,
            prNumber: PULL,
            prUrl: `https://github.com/${REPO}/pull/${PULL}`,
            headBranch: `factory/${id}`,
            baseBranch: 'main',
        },
    });
    return id;
};

const mustRetry = (id: string): Promise<{ id: string }> =>
    store.createRetry(id, null).then((ref) => {
        if (typeof ref === 'string') throw new Error(`createRetry refused: ${ref}`);
        return ref;
    });

const claimOf = async (id: string): Promise<Claim> => {
    const claim = await store.claim(WORKER, LEASE_SECONDS);
    if (claim === null || claim.id !== id) throw new Error(`claim refused for ${id}`);
    return claim;
};

const reclaimRowsOf = async (root: string): Promise<{ root_job_id: string }[]> =>
    sql`select root_job_id from task_reclaim where org_id = ${ORG} and root_job_id = ${root}`;

const reclaimedAtOf = async (root: string): Promise<Date | null> => {
    const [row] = await sql<{ worktree_reclaimed_at: Date | null }[]>`
        select worktree_reclaimed_at from job where org_id = ${ORG} and id = ${root}
    `;
    return row!.worktree_reclaimed_at;
};

const jobRowOf = async (id: string): Promise<{ status: string; done_at: Date | null; done_by: string | null }> => {
    const rows = await sql<{ status: string; done_at: Date | null; done_by: string | null }[]>`
        select status, done_at, done_by from job where org_id = ${ORG} and id = ${id}
    `;
    const row = rows[0];
    if (!row) throw new Error(`no job row ${id}`);
    return row;
};

/** A published thread with a queued follow-up member: the merge must not let the member run. */
const startThreadWithMember = async (command: string): Promise<{ root: string; memberId: string }> => {
    const root = await finishPublished(command);
    const ref = await store.createFollowUp(root, 'the next turn', null);
    if (typeof ref === 'string') throw new Error(`createFollowUp refused: ${ref}`);
    return { root, memberId: ref.id };
};

describe.skipIf(!enabled)('a merged PR closes its published threads (issue #390)', () => {
    it('closes every root published to the PR: done, no actor, audit preserved, reclaim queued', async () => {
        const okRoot = await finishPublished('the ok task');
        const failedRoot = await finishPublished('the failed task', 'failed');
        await prs.enterWait({ root: failedRoot, reason: 'review', repo: REPO, prNumber: PULL });

        const result = await store.closeMergedPr(REPO, PULL, 'guid-multi');
        expect(result).toEqual({ outcome: 'applied', closedRoots: 2 });

        for (const root of [okRoot, failedRoot]) {
            for (const member of (await store.thread(root)) ?? []) {
                const row = await jobRowOf(member.id);
                expect(row.done_at).not.toBeNull();
                expect(row.done_by).toBeNull();
            }
            // Statuses, outputs and the publication link survive the closure — this is a done
            // stamp, not a rewrite of the audit record.
            expect(await store.get(root)).toMatchObject({
                doneAt: expect.any(String),
                publication: expect.objectContaining({ prNumber: PULL }),
            });
            expect((await reclaimRowsOf(root)).length).toBe(1);
        }
        const failedRow = await jobRowOf(failedRoot);
        expect(failedRow.status).toBe('failed');
        const wait = await prs.waitOf(failedRoot);
        expect(wait?.terminalReason).toBe('pr merged');
        expect(wait?.cancelledAt).not.toBeNull();
    });

    it('an ordinary close cancels the wait but never stamps done', async () => {
        const root = await finishPublished('a merely closed task');
        await prs.cancelForRepoPr(REPO, PULL, 'pr closed');

        expect((await jobRowOf(root)).done_at).toBeNull();
        expect((await reclaimRowsOf(root)).length).toBe(0);
    });

    it('closes only what the delivery addresses: other repo, other PR, other org untouched', async () => {
        const root = await finishPublished('the addressed task');
        const elsewhere = await finishPublished('a task on another pr');
        await prs.recordPublication({
            root: elsewhere,
            repo: REPO,
            prNumber: 8,
            prUrl: `https://github.com/${REPO}/pull/8`,
            headBranch: `factory/${elsewhere}`,
            baseBranch: 'main',
        });
        const otherOrgPrs = createPrLifecycleStore({ sql, orgId: OTHER_ORG });
        await otherOrgPrs.recordPublication({
            root,
            repo: REPO,
            prNumber: PULL,
            prUrl: `https://github.com/${REPO}/pull/${PULL}`,
            headBranch: 'factory/other',
            baseBranch: 'main',
        });

        expect(await store.closeMergedPr(OTHER_REPO, PULL, 'guid-repo')).toEqual({
            outcome: 'applied',
            closedRoots: 0,
        });
        expect(await store.closeMergedPr(REPO, 999, 'guid-pr')).toEqual({ outcome: 'applied', closedRoots: 0 });

        await store.closeMergedPr(REPO, PULL, 'guid-org');
        expect((await jobRowOf(root)).done_at).not.toBeNull();
        // The other PR's thread and the other org's ledger were never this delivery's business.
        expect(await store.closeMergedPr(REPO, 8, 'guid-after')).toEqual({ outcome: 'applied', closedRoots: 1 });
        expect((await jobRowOf(elsewhere)).done_at).not.toBeNull();
        expect(await otherOrgPrs.publicationOf(root)).not.toBeNull();
    });

    it('a queued successor settles stopped: terminal, finished, never claimed', async () => {
        const { root, memberId: successorId } = await startThreadWithMember('a thread with a queued member');
        expect((await jobRowOf(successorId)).status).toBe('queued');

        await store.closeMergedPr(REPO, PULL, 'guid-queued');

        const row = await jobRowOf(successorId);
        expect(row.status).toBe('stopped');
        expect(row.done_at).not.toBeNull();
        expect(await store.claim(WORKER, LEASE_SECONDS)).toBeNull();
        expect((await reclaimRowsOf(root)).length).toBe(1);
    });

    it('a member running at merge time settles normally into the closed thread — and publishes nothing forward', async () => {
        // The entry completed and published; its SUCCESSOR is running when the merge lands:
        // the terminal entry takes the done stamp, the running successor is untouched, and
        // no reclaim is queued while a runner owns the worktree.
        const { root, memberId: successorId } = await startThreadWithMember('a thread with a member');
        const claim = await claimOf(successorId);
        await store.session(successorId, claim.leaseToken, SESSION);
        await store.closeMergedPr(REPO, PULL, 'guid-running');
        expect((await jobRowOf(successorId)).status).toBe('running');
        expect((await jobRowOf(successorId)).done_at).toBeNull();
        expect((await reclaimRowsOf(root)).length).toBe(0);

        // The run completes and reports its publication: the closure already applied at merge
        // time, the marker rests the verdict — nothing is inserted behind it.
        const done = await store.complete(successorId, claim.leaseToken, {
            status: 'succeeded',
            exitCode: 0,
            output: 'published late',
            publication: {
                repo: REPO,
                prNumber: PULL,
                prUrl: `https://github.com/${REPO}/pull/${PULL}`,
                headBranch: `factory/${successorId}`,
                baseBranch: 'main',
            },
        });
        expect(done).toEqual({ result: 'ok', threadDone: true, reclaimId: expect.any(String) });

        const members = await sql<{ n: number }[]>`
            select count(*)::int as n from job where org_id = ${ORG} and root_job_id = ${root}
        `;
        expect(members[0]!.n).toBe(2);
        // threadDone-true verdict: the reclaim is queued claimed by the completing worker, and the
        // marker waits for its ack.
        expect((await reclaimRowsOf(root)).length).toBe(1);
        expect(await reclaimedAtOf(root)).toBeNull();
        if (done.result !== 'ok' || !done.reclaimId) throw new Error('no reclaim was issued');
        expect(await store.ackReclaim(done.reclaimId, claim.leaseToken)).toBe('ok');
        expect(await reclaimedAtOf(root)).not.toBeNull();
        expect(await prs.publicationOf(root)).not.toBeNull();
    });

    it('a member running at merge time that publishes nothing still closes at its verdict', async () => {
        const { root, memberId: successorId } = await startThreadWithMember('a thread with a member');
        const lease = (await claimOf(successorId)).leaseToken;
        await store.closeMergedPr(REPO, PULL, 'guid-quiet');
        expect((await jobRowOf(successorId)).status).toBe('running');

        // No publication report — the closure still lands: the marker rests the transition and
        // the entry's merge-time stamp makes the thread done at this verdict.
        const done = await store.complete(successorId, lease, {
            status: 'succeeded',
            exitCode: 0,
            output: 'no publication',
        });
        expect(done).toEqual({ result: 'ok', threadDone: true, reclaimId: expect.any(String) });
        const members = await sql<{ n: number }[]>`
            select count(*)::int as n from job where org_id = ${ORG} and root_job_id = ${root}
        `;
        expect(members[0]!.n).toBe(2);
        expect(await reclaimedAtOf(root)).toBeNull();
        if (done.result !== 'ok' || !done.reclaimId) throw new Error('no reclaim was issued');
        expect(await store.ackReclaim(done.reclaimId, lease)).toBe('ok');
        expect(await reclaimedAtOf(root)).not.toBeNull();
    });

    it('a stop settling the last moving member reclaims the merge-marked thread', async () => {
        const { root, memberId: successorId } = await startThreadWithMember('a thread with a member');
        const claim = await claimOf(successorId);
        await store.session(successorId, claim.leaseToken, SESSION);
        await store.closeMergedPr(REPO, PULL, 'guid-stop');
        expect((await reclaimRowsOf(root)).length).toBe(0);

        // An expired lease makes the stop settle the row here instead of stamping a request.
        await sql`update job set lease_expires_at = now() - interval '1 second' where org_id = ${ORG} and id = ${successorId}`;
        expect(await store.stop(successorId, null)).toEqual({ result: 'stopped' });

        // The thread's done rode the merge (the terminal entry); the settle's work is the
        // reclaim, which the terminal aggregate — true only since this stop — now admits.
        expect((await jobRowOf(root)).done_at).not.toBeNull();
        expect((await reclaimRowsOf(root)).length).toBe(1);
    });

    it('a suspend settling the last moving member reclaims the merge-marked thread', async () => {
        const { root, memberId: successorId } = await startThreadWithMember('a thread with a member');
        const claim = await claimOf(successorId);
        await store.closeMergedPr(REPO, PULL, 'guid-suspend');
        expect((await reclaimRowsOf(root)).length).toBe(0);

        expect(await store.suspend(successorId, claim.leaseToken)).toEqual({ result: 'ok', status: 'stopped' });

        expect((await jobRowOf(root)).done_at).not.toBeNull();
        expect((await reclaimRowsOf(root)).length).toBe(1);
    });

    it('a stamped stop whose worker died before the park settles at the next claim — and reclaims', async () => {
        // The arm between stop and suspend: the stop only stamps `cancel_requested_at`
        // (the lease is live), the worker dies before it can park, the lease expires, and the
        // next claim lands the row `stopped`. A merge-marked thread closes through that settle —
        // the tree cannot wait for a verdict that is never coming.
        const { root, memberId: successorId } = await startThreadWithMember('a thread with a member');
        const claim = await claimOf(successorId);
        await store.session(successorId, claim.leaseToken, SESSION);
        await store.closeMergedPr(REPO, PULL, 'guid-stamped-stop');
        expect(await store.stop(successorId, null)).toEqual({
            result: 'requested',
            cancelRequestedAt: expect.any(String),
        });
        expect((await reclaimRowsOf(root)).length).toBe(0);

        // The worker died: the lease runs out with the stop stamp still on the row.
        await sql`update job set lease_expires_at = now() - interval '1 second' where org_id = ${ORG} and id = ${successorId}`;
        expect(await store.claim('worker-stamped', LEASE_SECONDS)).toBeNull();

        expect((await jobRowOf(successorId)).status).toBe('stopped');
        expect((await jobRowOf(root)).done_at).not.toBeNull();
        expect((await reclaimRowsOf(root)).length).toBe(1);
    });

    it('the dead retirement of the last moving member reclaims the merge-marked thread', async () => {
        const { root, memberId: successorId } = await startThreadWithMember('a thread with a member');
        await claimOf(successorId);
        await store.closeMergedPr(REPO, PULL, 'guid-dead');
        expect((await reclaimRowsOf(root)).length).toBe(0);

        // Burn the attempt and the interruption budget, expire the lease: the claim's dead sweep
        // retires the row.
        await spendInterruptionBudget(sql, successorId);
        await sql`update job set attempts = max_attempts, lease_expires_at = now() - interval '1 second'
                  where org_id = ${ORG} and id = ${successorId}`;
        expect(await store.claim('worker-dead', LEASE_SECONDS)).toBeNull();

        expect((await jobRowOf(successorId)).status).toBe('dead');
        expect((await jobRowOf(root)).done_at).not.toBeNull();
        expect((await reclaimRowsOf(root)).length).toBe(1);
    });

    it('a redelivery — same or different GUID — answers duplicate and repeats nothing', async () => {
        const root = await finishPublished('the deduped task');
        const first = await store.closeMergedPr(REPO, PULL, 'guid-first');
        expect(first).toEqual({ outcome: 'applied', closedRoots: 1 });
        const stampedAt = (await jobRowOf(root)).done_at;

        expect(await store.closeMergedPr(REPO, PULL, 'guid-first')).toEqual({ outcome: 'duplicate', closedRoots: 0 });
        expect(await store.closeMergedPr(REPO, PULL, 'guid-second')).toEqual({ outcome: 'duplicate', closedRoots: 0 });

        expect((await jobRowOf(root)).done_at).toEqual(stampedAt);
        expect((await reclaimRowsOf(root)).length).toBe(1);
    });

    it('an earlier manual Done survives the merge: actor and instant are the first writer’s', async () => {
        const root = await finishPublished('the manually done task');
        await store.markDone(root, ALICE.id);
        const manual = await jobRowOf(root);

        await store.closeMergedPr(REPO, PULL, 'guid-manual');

        const after = await jobRowOf(root);
        expect(after.done_at).toEqual(manual.done_at);
        expect(after.done_by).toBe(ALICE.id);
    });

    it('a merge delivery before any publication waits in the ledger and applies when the association lands', async () => {
        // The delivery names a PR nothing has published to yet: applied honestly with zero roots,
        // the fact kept durably.
        const before = await store.closeMergedPr(REPO, PULL, 'guid-early');
        expect(before).toEqual({ outcome: 'applied', closedRoots: 0 });

        const root = await finishPublished('the early-merged task');
        // The publishing completion applied the closure inline: no park, no successor, thread done.
        expect(await store.claim(WORKER, LEASE_SECONDS)).toBeNull();
        const wait = await prs.waitOf(root);
        expect(wait).toBeNull();
        expect((await jobRowOf(root)).done_at).not.toBeNull();
        // The closure's inline settle queued a reclaim row moments before the threadDone stamp;
        // the verdict took it over, claimed by its worker — one tree, one work order — and the
        // marker waits for the ack.
        expect(await sql`select claimed_by from task_reclaim where org_id = ${ORG} and root_job_id = ${root}`).toEqual([
            { claimed_by: WORKER },
        ]);
        expect(await reclaimedAtOf(root)).toBeNull();
        // A redelivery of the early GUID is a duplicate — the closure ran exactly once.
        expect(await store.closeMergedPr(REPO, PULL, 'guid-early')).toEqual({ outcome: 'duplicate', closedRoots: 0 });
    });

    it('follow-up and retry refuse a merge-closed thread with task_done — until Reopen', async () => {
        const root = await finishPublished('the reopened task');
        await store.closeMergedPr(REPO, PULL, 'guid-reopen');
        expect(await store.createFollowUp(root, 'after merge', null)).toBe('task_done');
        expect(await store.createRetry(root, null)).toBe('task_done');

        expect(await store.reopen(root)).toEqual({ result: 'ok' });
        expect((await jobRowOf(root)).done_at).toBeNull();
        const marker = await sql<{ n: number }[]>`
            select count(*)::int as n from job_merge_close where org_id = ${ORG} and root_job_id = ${root}
        `;
        expect(marker[0]!.n).toBe(0);
        // The retry lands; the follow-up behind it now names the queued retry, not task_done —
        // both read the thread, and a queued member owns the turn.
        await mustRetry(root);
        expect(await store.createFollowUp(root, 'after reopen', null)).toBe('not_finished');

        // The ledger row survives reopen: the redelivered merge cannot re-close the thread.
        expect(await store.closeMergedPr(REPO, PULL, 'guid-reopen-again')).toEqual({
            outcome: 'duplicate',
            closedRoots: 0,
        });
        expect((await jobRowOf(root)).done_at).toBeNull();
    });

    it('reopen refuses once the worktree is gone (reclaim acked)', async () => {
        const root = await finishPublished('the reclaimed task');
        await store.closeMergedPr(REPO, PULL, 'guid-ack');
        const claimed = await store.claimReclaim('reaper-1', LEASE_SECONDS);
        expect(claimed?.rootJobId).toBe(root);
        expect(await store.ackReclaim(claimed!.id, claimed!.token)).toBe('ok');

        expect(await store.reopen(root)).toBe('reclaimed');
    });

    it('two concurrent merge deliveries apply exactly once', async () => {
        const root = await finishPublished('the raced task');
        const outcomes = await Promise.all([
            store.closeMergedPr(REPO, PULL, 'guid-race-a'),
            store.closeMergedPr(REPO, PULL, 'guid-race-b'),
        ]);
        const applied = outcomes.filter((o) => o.outcome === 'applied');
        expect(applied.length).toBe(1);
        expect(outcomes.map((o) => o.outcome).sort()).toEqual(['applied', 'duplicate']);
        expect(applied[0]!.closedRoots).toBe(1);
        expect((await jobRowOf(root)).done_at).not.toBeNull();
        expect((await reclaimRowsOf(root)).length).toBe(1);
    });
});
