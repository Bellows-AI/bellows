import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createAttemptOfGatewayToken } from '../src/db/attempt-of-gateway-token.js';
import {
    type AttemptOfLease,
    createAttemptOfLease,
    createPairMatches,
    type PairMatches,
} from '../src/db/attempt-of-lease.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, expireLease, withoutTransitionGuard } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, claimMethods, runControlMethods, titleMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * The attempt checks a runner's calls rest on (docs/connections.md), on a real database: the per-call check's
 * refusals and whose membership decides, and the gateway token's resolution of an attempt and its thread root.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER_ORG = testOrg();
const LEASE_SECONDS = 300;
const AUTHOR = testUser('gh-author');
const OTHER_AUTHOR = testUser('gh-other-author');
const REPO = 'acme/widgets';
/** A pair that is no attempt of a running task: the terminal answer. */
const REFUSED = { ok: false, pending: false };
/** A pair the task held but that a lapse or a takeover moved off: retry with the current one. */
const PENDING = { ok: false, pending: true };

const db = useTestDb({ orgs: [ORG, OTHER_ORG], users: [AUTHOR, OTHER_AUTHOR] });

let sql: Sql;
let jobs: JobSlices;
let otherJobs: JobSlices;
let check: AttemptOfLease;
let pairMatches: PairMatches;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    jobs = jobStoreOf({ sql, orgId: ORG });
    otherJobs = jobStoreOf({ sql, orgId: OTHER_ORG });
    check = createAttemptOfLease({ sql });
    pairMatches = createPairMatches({ sql });
});

const join = (org: string) =>
    sql`insert into org_membership (org_id, github_login, user_id) values (${org}, ${AUTHOR.login}, ${AUTHOR.id})
        on conflict do nothing`;

/** A running task of AUTHOR's in `org`, under a live lease. */
async function running(store: JobSlices = jobs, org: string = ORG): Promise<{ id: string; claim: Claim }> {
    await join(org);
    const ref = await store.create('push the fix', AUTHOR.id, { repo: REPO, executor: null });
    if (typeof ref === 'string') throw new Error(`create refused: ${ref}`);
    const claim = (await store.claim('w1', LEASE_SECONDS)) as Claim;
    expect(claim.id).toBe(ref.id);
    return { id: ref.id, claim };
}

/** A drained driver hands the attempt back: the row is queued again and its lease token cleared. */
async function handBack(id: string, leaseToken: string, store: JobSlices = jobs): Promise<void> {
    expect(
        await store.interrupt(id, leaseToken, { reason: 'the driver was drained', release: true, nodeLoss: true })
    ).toMatchObject({ result: 'ok', status: 'queued' });
}

/** The next claim of `id`, which must be the row it picks. */
async function reclaim(id: string, worker: string, store: JobSlices = jobs): Promise<Claim> {
    const claim = (await store.claim(worker, LEASE_SECONDS)) as Claim;
    expect(claim.id).toBe(id);
    return claim;
}

describe.skipIf(!enabled)('github credential of lease — the per-call check', () => {
    it("resolves a live attempt to its org and the task's repo", async () => {
        const { id, claim } = await running();
        expect(await check(id, claim.leaseToken)).toEqual({
            ok: true,
            orgId: ORG,
            jobId: id,
            rootJobId: id,
            repo: REPO,
            rootRepo: REPO,
            executionUserId: AUTHOR.id,
            claimSeq: 1,
        });
    });

    it("resolves another org's attempt to that org, never the caller's", async () => {
        const mine = await running();
        const theirs = await running(otherJobs, OTHER_ORG);
        expect(await check(theirs.id, theirs.claim.leaseToken)).toMatchObject({
            ok: true,
            orgId: OTHER_ORG,
            repo: REPO,
        });
        // A pair is the attempt's own: crossing the halves resolves nothing.
        expect(await check(theirs.id, mine.claim.leaseToken)).toEqual(REFUSED);
        expect(await check(mine.id, theirs.claim.leaseToken)).toEqual(REFUSED);
    });

    it('refuses a wrong token and an unknown job', async () => {
        const { id, claim } = await running();
        expect(await check(id, crypto.randomUUID())).toEqual(REFUSED);
        expect(await check(crypto.randomUUID(), claim.leaseToken)).toEqual(REFUSED);
    });

    it('answers pending for the current pair while its lease has lapsed and the task still runs', async () => {
        const attempt = await running();
        await expireLease(sql, attempt.id);
        expect(await check(attempt.id, attempt.claim.leaseToken)).toEqual(PENDING);
    });

    it('answers pending for the pair one claim back after a reclaim, and live for the new one', async () => {
        const first = await running();
        await expireLease(sql, first.id);
        const second = (await jobs.claim('w2', LEASE_SECONDS)) as Claim;
        expect(second.id).toBe(first.id);
        expect(await check(first.id, first.claim.leaseToken)).toEqual(PENDING);
        expect((await check(second.id, second.leaseToken)).ok).toBe(true);
    });

    // RED before the fix: the release-interrupt forgot the token it cleared, and the queued row failed `standing`.
    it('answers pending for the pair a drained driver handed back, before the next claim', async () => {
        const attempt = await running();
        await handBack(attempt.id, attempt.claim.leaseToken);
        expect(await check(attempt.id, attempt.claim.leaseToken)).toEqual(PENDING);
    });

    // RED before the fix: a claim of the queued row read a null lease, so the handed-back pair matched nothing.
    it('answers pending for the handed-back pair once the queued row is re-claimed, and live for the new pair', async () => {
        const attempt = await running();
        await handBack(attempt.id, attempt.claim.leaseToken);
        const next = await reclaim(attempt.id, 'w2');
        expect(await check(attempt.id, attempt.claim.leaseToken)).toEqual(PENDING);
        expect((await check(attempt.id, next.leaseToken)).ok).toBe(true);
    });

    // RED before the fix for the first pair: only one claim back was kept.
    it('answers pending for every pair the task held across two takeovers', async () => {
        const first = await running();
        await expireLease(sql, first.id);
        const second = await reclaim(first.id, 'w2');
        await expireLease(sql, first.id);
        const third = await reclaim(first.id, 'w3');
        expect(await check(first.id, first.claim.leaseToken)).toEqual(PENDING);
        expect(await check(first.id, second.leaseToken)).toEqual(PENDING);
        expect((await check(first.id, third.leaseToken)).ok).toBe(true);
    });

    // Pin, green before the fix: a stopped task, handed back or re-claimed, refuses every pair it held.
    it('refuses a held pair once the handed-back task is stopped', async () => {
        const queued = await running();
        await handBack(queued.id, queued.claim.leaseToken);
        await sql`update job set status = 'stopped', finished_at = now() where id = ${queued.id}`;
        expect(await check(queued.id, queued.claim.leaseToken)).toEqual(REFUSED);

        const again = await running();
        await handBack(again.id, again.claim.leaseToken);
        const next = await reclaim(again.id, 'w2');
        await sql`update job set cancel_requested_at = now() where id = ${again.id}`;
        expect(await check(again.id, again.claim.leaseToken)).toEqual(REFUSED);
        expect(await check(again.id, next.leaseToken)).toEqual(REFUSED);
    });

    // Pin, green before the fix: a held token is matched on its own row only.
    it('never answers pending to a pair another task held', async () => {
        const mine = await running();
        const theirs = await running();
        await handBack(mine.id, mine.claim.leaseToken);
        expect(await check(theirs.id, mine.claim.leaseToken)).toEqual(REFUSED);
        await handBack(theirs.id, theirs.claim.leaseToken);
        expect(await check(mine.id, theirs.claim.leaseToken)).toEqual(REFUSED);
    });

    // Pin, green before the fix: the no-leak rule, a token the task never held is never pending.
    it('never answers pending to a token the task never held, handed back or not', async () => {
        const attempt = await running();
        await handBack(attempt.id, attempt.claim.leaseToken);
        expect(await check(attempt.id, crypto.randomUUID())).toEqual(REFUSED);
        await reclaim(attempt.id, 'w2');
        expect(await check(attempt.id, crypto.randomUUID())).toEqual(REFUSED);
        await expireLease(sql, attempt.id);
        expect(await check(attempt.id, crypto.randomUUID())).toEqual(REFUSED);
    });

    // Pin, green before the fix: a settled task is over, so no pair it held is a takeover window.
    it('refuses a held pair once the task settles', async () => {
        const attempt = await running();
        await handBack(attempt.id, attempt.claim.leaseToken);
        const next = await reclaim(attempt.id, 'w2');
        await sql`update job set status = 'succeeded', finished_at = now() where id = ${attempt.id}`;
        expect(await check(attempt.id, attempt.claim.leaseToken)).toEqual(REFUSED);
        expect(await check(attempt.id, next.leaseToken)).toEqual(REFUSED);
    });

    it('pairMatches: a handed-back pair and a pair two claims back are pending, another task’s is refused', async () => {
        const handed = await running();
        await handBack(handed.id, handed.claim.leaseToken);
        // RED before the fix: the hand-back forgot the token.
        expect(await pairMatches(handed.id, handed.claim.leaseToken)).toEqual(PENDING);
        const next = await reclaim(handed.id, 'w2');
        expect(await pairMatches(handed.id, handed.claim.leaseToken)).toEqual(PENDING);
        expect(await pairMatches(handed.id, next.leaseToken)).toEqual({ ok: true, orgId: ORG });

        const first = await running();
        await expireLease(sql, first.id);
        await reclaim(first.id, 'w3');
        await expireLease(sql, first.id);
        await reclaim(first.id, 'w4');
        // RED before the fix: only one claim back was kept.
        expect(await pairMatches(first.id, first.claim.leaseToken)).toEqual(PENDING);
        // Pin: a token another task held matches nothing here.
        expect(await pairMatches(first.id, handed.claim.leaseToken)).toEqual(REFUSED);
    });

    it.each<{ name: string; settle: (id: string) => Promise<unknown> }>([
        {
            name: 'refuses an attempt that was asked to stop',
            settle: (id) => sql`update job set cancel_requested_at = now() where id = ${id}`,
        },
        {
            name: 'refuses a finished attempt, with no tail grace',
            settle: (id) => sql`update job set status = 'succeeded', finished_at = now() where id = ${id}`,
        },
        {
            name: 'refuses an attempt whose task author is no longer a member',
            settle: () => sql`delete from org_membership where org_id = ${ORG} and user_id = ${AUTHOR.id}`,
        },
        {
            name: 'refuses a reviewer row, which never gets a GitHub token',
            settle: (id) => sql`
                update job set review_of = ${crypto.randomUUID()}, review_key = 'k', review_profile = 'security',
                               review_spec = ${sql.json({ name: 'security' })}, review_revision = 'abc',
                               review_ref = 'refs/factory/review/x'
                where id = ${id}`,
        },
    ])('$name', async ({ settle }) => {
        const attempt = await running();
        expect((await check(attempt.id, attempt.claim.leaseToken)).ok).toBe(true);
        await settle(attempt.id);
        expect(await check(attempt.id, attempt.claim.leaseToken)).toEqual(REFUSED);
        // A lapsed lease on a task that is over (or stopped, or unauthorized) is no takeover window.
        await expireLease(sql, attempt.id);
        expect(await check(attempt.id, attempt.claim.leaseToken)).toEqual(REFUSED);
    });

    // A1: a stop path clears the lease token, so the comparisons read null; the verdict stays the terminal one.
    it('keeps the terminal verdict for a stopped attempt whose lease was cleared', async () => {
        const attempt = await running();
        await sql`update job set cancel_requested_at = now(), lease_token = null where id = ${attempt.id}`;
        await expireLease(sql, attempt.id);
        expect(await check(attempt.id, attempt.claim.leaseToken)).toEqual(REFUSED);
    });
});

describe.skipIf(!enabled)('attempt of lease — whose membership decides', () => {
    // The stable execution principal (094) is the thread's identity, not `created_by`, which a later
    // writer could differ from.
    it('authorizes against the execution user, not created_by', async () => {
        const attempt = await running();
        await join(ORG);
        await sql`update job set created_by = ${OTHER_AUTHOR.id} where id = ${attempt.id}`;
        // created_by (OTHER_AUTHOR) is no member; the execution user (AUTHOR) is.
        expect((await check(attempt.id, attempt.claim.leaseToken)).ok).toBe(true);

        await sql`insert into org_membership (org_id, github_login, user_id) values (${ORG}, ${OTHER_AUTHOR.login}, ${OTHER_AUTHOR.id}) on conflict do nothing`;
        await sql`delete from org_membership where org_id = ${ORG} and user_id = ${AUTHOR.id}`;
        // Now created_by is a member and the execution user is not: the execution user decides.
        expect(await check(attempt.id, attempt.claim.leaseToken)).toEqual(REFUSED);
        await sql`delete from org_membership where org_id = ${ORG} and user_id = ${OTHER_AUTHOR.id}`;
    });

    it('refuses a thread root with no execution user', async () => {
        const attempt = await running();
        // Only deleting the account nulls the column (its foreign key); the trigger refuses a direct null, so the
        // setup writes the state that leaves without firing it.
        await withoutTransitionGuard(sql, (tx) => tx`update job set execution_user_id = null where id = ${attempt.id}`);
        expect(await check(attempt.id, attempt.claim.leaseToken)).toEqual(REFUSED);
    });
});

describe.skipIf(!enabled)('the gateway token and its thread root — on a real attempt', () => {
    it('resolves a follow-up working another repository than its thread root with both repositories', async () => {
        const attempt = await running();
        const root = await craftJob({ sql, org: ORG, author: AUTHOR.id }, { repo: 'acme/elsewhere' });
        // The gateway resolves the root from two rows: the job's (its repository) and the token's own, written at claim.
        await sql`update job set root_job_id = ${root} where id = ${attempt.id}`;
        await sql`update gateway_token set root_job_id = ${root} where org_id = ${ORG} and job_id = ${attempt.id}`;
        const resolved = await createAttemptOfGatewayToken({ sql })(attempt.claim.gatewayToken);
        if (!resolved.ok) throw new Error('the attempt did not resolve');
        expect(resolved.jobId).toBe(attempt.id);
        expect(resolved.rootJobId).toBe(root);
        expect(resolved.rootRepo).toBe('acme/elsewhere');
        expect(resolved.repo).not.toBe('acme/elsewhere');
    });
});
