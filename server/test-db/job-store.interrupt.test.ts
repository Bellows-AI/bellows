import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { useTestDb } from './harness.js';
import { testOrg } from './fixtures-accounts.js';
import { lapseDeferral, recordInterruptions, spendInterruptionBudget } from './fixtures-jobs.js';
import { createJobStoreContext } from '../src/db/jobs/job-store-context.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { LEASE_EXPIRED_REASON, runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import {
    INTERRUPTION_BUDGET,
    INTERRUPTION_WINDOW_MS,
    NODE_LOSS_BUDGET,
    NODE_LOSS_WINDOW_MS,
} from '../src/db/jobs/job-store-interruption-budget.js';

/** One store over one context, with only the slices this suite calls. */
const jobSlices = (deps: CreateJobStoreDeps) => {
    const ctx = createJobStoreContext(deps);
    return {
        ...claimMethods(ctx),
        ...readMethods(ctx),
        ...runControlMethods(ctx),
        ...threadActionMethods(ctx),
        ...titleMethods(ctx),
        ...workerMethods(ctx),
    };
};
type JobSlices = ReturnType<typeof jobSlices>;

/**
 * Issue #792: an attempt the infrastructure interrupted (a node drained under the driver, a runner
 * pod evicted) is handed back with its attempt refunded and its reason recorded, inside a budget of
 * its own — never spending a `max_attempts` slot the way a failed run does.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const WORKER = 'worker-1';
const db = useTestDb({ orgs: [ORG] });

let sql: Sql;
let store: JobSlices;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobSlices({ sql, orgId: ORG });
});

async function queue(): Promise<string> {
    const job = await store.create('do the thing', null, { repo: null, executor: null });
    if (typeof job === 'string') throw new Error(job);
    return job.id;
}

const claim = async (): Promise<Claim> => {
    const c = await store.claim(WORKER, 60);
    if (!c) throw new Error('nothing was claimable');
    return c;
};

/** Ages the row's lease into the past, as waiting it out would. */
const age = (id: string) => sql`update job set lease_expires_at = now() where id = ${id}`;

/** Backdates the running attempt's start, so the segment it banks is measurable. */
const ranFor = (id: string, seconds: number) =>
    sql`update job set started_at = now() - make_interval(secs => ${seconds}) where id = ${id}`;

describe.skipIf(!enabled)('interrupting an attempt the infrastructure took away — database', () => {
    it('refunds the attempt, frees the lease at once and records why', async () => {
        const id = await queue();
        const first = await claim();
        expect(first).toMatchObject({ id, attempts: 1, claimSeq: 1, continuesInterrupted: false });

        expect(
            await store.interrupt(id, first.leaseToken, { reason: 'the driver was drained', release: true })
        ).toEqual({ result: 'ok', status: 'queued' });

        const row = await store.get(id);
        expect(row).toMatchObject({ status: 'queued', attempts: 0 });
        expect(row!.interruptions).toEqual([
            { at: expect.any(String), reason: 'the driver was drained', claimSeq: 1, refunded: true },
        ]);
        // Claimable now — no lease to wait out.
        expect(await claim()).toMatchObject({ id, attempts: 1, claimSeq: 2 });
        // A released row is queued, not an expired lease: the claim records nothing of its own.
        expect((await store.get(id))!.interruptions).toHaveLength(1);
    });

    it('banks the interrupted segment on the wall clock, and the next claim never banks it twice', async () => {
        const id = await queue();
        const c = await claim();
        await ranFor(id, 40);
        await store.interrupt(id, c.leaseToken, { reason: 'evicted', release: true });
        const banked = (await store.get(id))!.wallClockMs!;
        expect(banked).toBeGreaterThanOrEqual(40_000);

        await claim();
        expect((await store.get(id))!.wallClockMs).toBe(banked);
    });

    it('never exhausts maxAttempts while the interruption budget lasts', async () => {
        const id = await queue();
        const { maxAttempts } = (await store.get(id))!;
        expect(INTERRUPTION_BUDGET).toBeGreaterThan(maxAttempts);
        for (let round = 0; round < INTERRUPTION_BUDGET; round += 1) {
            const c = await claim();
            expect(c.attempts).toBe(1);
            expect(await store.interrupt(id, c.leaseToken, { reason: `round ${round}`, release: true })).toEqual({
                result: 'ok',
                status: 'queued',
            });
        }
        expect((await store.get(id))!.interruptions).toHaveLength(INTERRUPTION_BUDGET);
    });

    it('answers exhausted once the budget is spent, and changes nothing', async () => {
        const id = await queue();
        for (let round = 0; round < INTERRUPTION_BUDGET; round += 1) {
            const c = await claim();
            await store.interrupt(id, c.leaseToken, { reason: 'evicted', release: true });
        }
        const last = await claim();
        expect(await store.interrupt(id, last.leaseToken, { reason: 'evicted', release: true })).toEqual({
            result: 'exhausted',
        });
        const [row] = await sql<{ status: string; lease_token: string; attempts: number }[]>`
            select status, lease_token, attempts from job where id = ${id}
        `;
        expect(row).toEqual({ status: 'running', lease_token: last.leaseToken, attempts: 1 });
    });

    // The lease expired under claim 1, so claim 2 recorded the interruption as it took the row
    // over; the adoption that follows names claim 1 and is the same disruption: no second refund.
    it('answers an adoption after a lease expiry with the interruption the claim already recorded', async () => {
        const id = await queue();
        const stale = await claim();
        await age(id);
        const adopter = await claim();
        expect(adopter).toMatchObject({ attempts: 1, claimSeq: 2 });

        expect(
            await store.interrupt(id, adopter.leaseToken, {
                reason: 'adopted the runner of claim 1',
                release: false,
                claimSeq: 1,
            })
        ).toEqual({ result: 'ok', status: 'running' });

        const row = await store.get(id);
        expect(row).toMatchObject({ status: 'running', attempts: 1 });
        expect(row!.interruptions).toEqual([
            { at: expect.any(String), reason: LEASE_EXPIRED_REASON, claimSeq: 1, leaseExpired: true, refunded: true },
        ]);
        expect(await store.interrupt(id, stale.leaseToken, { reason: 'late', release: true })).toEqual({
            result: 'lost',
        });
    });

    const launches = (id: string) =>
        sql<{ claim_seq: string; launch: string; adopts_claim_seq: string | null }[]>`
            select claim_seq, launch, adopts_claim_seq from job_execution where job_id = ${id} order by claim_seq`;

    // Issue #845: the interruption is the write point of a refused launch and of an adoption link.
    it('records a refused start on the claim it releases, and a replayed release changes nothing', async () => {
        const id = await queue();
        const c = await claim();
        const body = { reason: 'the runner reports the container never started', release: true, refused: true };
        expect(await store.interrupt(id, c.leaseToken, body)).toEqual({ result: 'ok', status: 'queued' });
        expect(await store.interrupt(id, c.leaseToken, body)).toEqual({ result: 'ok', status: 'queued' });

        expect(await launches(id)).toEqual([
            { claim_seq: String(c.claimSeq), launch: 'refused', adopts_claim_seq: null },
        ]);
        expect((await store.get(id))?.interruptions).toHaveLength(1);
    });

    it('links the adopter to the original claim through the adoption the expiry already recorded', async () => {
        const id = await queue();
        const original = await claim();
        await age(id);
        const adopter = await claim();
        await store.interrupt(id, adopter.leaseToken, {
            reason: 'adopted',
            release: false,
            claimSeq: original.claimSeq,
        });

        expect(await launches(id)).toEqual([
            { claim_seq: String(original.claimSeq), launch: 'unknown', adopts_claim_seq: null },
            { claim_seq: String(adopter.claimSeq), launch: 'adopted', adopts_claim_seq: String(original.claimSeq) },
        ]);
        // The adopter creates no execution beyond its own claim, and the budget is spent once.
        expect(await launches(id)).toHaveLength(2);
        expect((await store.get(id))?.interruptions).toHaveLength(1);
    });

    it('lets a Stop requested before the interruption win: the row settles stopped', async () => {
        const id = await queue();
        const c = await claim();
        expect(await store.stop(id, null)).toMatchObject({ result: 'requested' });

        expect(await store.interrupt(id, c.leaseToken, { reason: 'evicted', release: true })).toEqual({
            result: 'ok',
            status: 'stopped',
        });
        await age(id);
        expect(await store.claim(WORKER, 60)).toBeNull();
    });

    it('answers missing for a job that does not exist', async () => {
        expect(await store.interrupt(randomUUID(), randomUUID(), { reason: 'evicted', release: true })).toEqual({
            result: 'missing',
        });
    });

    // A drain hands claim 1 over (refunded, recorded); the runner then finishes and claim 2 adopts
    // it. One disruption: one refund, one entry, and the adopting attempt is the one it counts.
    it('records an attempt handed over and then adopted once, refunding it once', async () => {
        const id = await queue();
        const first = await claim();
        await store.interrupt(id, first.leaseToken, { reason: 'the driver was drained', release: true });
        const adopter = await claim();

        expect(
            await store.interrupt(id, adopter.leaseToken, { reason: 'adopted', release: false, claimSeq: 1 })
        ).toEqual({ result: 'ok', status: 'running' });

        const row = await store.get(id);
        expect(row).toMatchObject({ status: 'running', attempts: 1 });
        expect(row!.interruptions).toEqual([
            { at: expect.any(String), reason: 'the driver was drained', claimSeq: 1, refunded: true },
        ]);
    });

    // The command is what the first claim got, so the runner that claim launched stays adoptable
    // (its `COMMAND_MARK`); the driver frames the continuation into the prompt alone.
    it('resumes the session of an attempt the driver handed back, flagged as continuing it', async () => {
        const id = await queue();
        const first = await claim();
        const session = randomUUID();
        await store.session(id, first.leaseToken, session);
        await store.interrupt(id, first.leaseToken, { reason: 'the driver was drained', release: true });

        expect(await claim()).toMatchObject({
            id,
            resumeSessionId: session,
            followUp: false,
            ownSession: true,
            continuesInterrupted: true,
            command: 'do the thing',
        });
    });

    // Nothing to continue in: the claim starts the task as a first run does.
    it('delivers the task itself to a handover that reported no session', async () => {
        const id = await queue();
        const first = await claim();
        await store.interrupt(id, first.leaseToken, { reason: 'the driver was drained', release: true });

        expect(await claim()).toMatchObject({
            id,
            resumeSessionId: null,
            continuesInterrupted: false,
            command: 'do the thing',
        });
    });

    // A retry is a new row that resumes nothing: no interrupted attempt of its own to continue.
    it('never flags a retry of a task as continuing an interrupted attempt', async () => {
        const id = await queue();
        const first = await claim();
        await store.session(id, first.leaseToken, randomUUID());
        await store.complete(id, first.leaseToken, { status: 'failed', exitCode: 1, output: 'no' });
        const retry = await store.createRetry(id, null);
        if (typeof retry === 'string') throw new Error(`createRetry refused: ${retry}`);

        expect(await claim()).toMatchObject({
            id: retry.id,
            resumeSessionId: null,
            continuesInterrupted: false,
            command: 'do the thing',
        });
    });
});

/**
 * Issue #822: an expired lease is the infrastructure losing an attempt — its driver went silent —
 * so the claim that takes the row over records it as that attempt's interruption, inside the same
 * budget, rather than spending a `max_attempts` slot; and the session the lost attempt reported is
 * the one the takeover resumes.
 */
describe.skipIf(!enabled)('a lease expiry is an interruption the next claim records — database', () => {
    const lastAttempt = async (): Promise<string> => {
        const id = await queue();
        await sql`update job set max_attempts = 1 where id = ${id}`;
        return id;
    };

    it('records a lease expiry at the last allowed attempt as an interruption and hands the job out again', async () => {
        const id = await lastAttempt();
        expect(await claim()).toMatchObject({ id, attempts: 1, claimSeq: 1 });
        await age(id);

        expect(await claim()).toMatchObject({ id, attempts: 1, maxAttempts: 1, claimSeq: 2 });
        const row = await store.get(id);
        expect(row).toMatchObject({ status: 'running', attempts: 1 });
        expect(row!.interruptions).toEqual([
            { at: expect.any(String), reason: LEASE_EXPIRED_REASON, claimSeq: 1, leaseExpired: true, refunded: true },
        ]);
    });

    // The driver reports a failed verdict for an attempt it cannot run only when the board would not
    // recover its loss: at the last allowed attempt a lost driver is still an interruption.
    it('tells the claim it is the last attempt only once its attempts and the interruption budget are spent', async () => {
        const recoverable = await lastAttempt();
        expect(await claim()).toMatchObject({ id: recoverable, attempts: 1, maxAttempts: 1, lastAttempt: false });

        const spent = await lastAttempt();
        await spendInterruptionBudget(sql, spent);
        expect(await claim()).toMatchObject({ id: spent, attempts: 1, maxAttempts: 1, lastAttempt: true });
    });

    it('spends no attempt on lease expiries while the interruption budget lasts', async () => {
        const id = await queue();
        await claim();
        for (let round = 0; round < INTERRUPTION_BUDGET; round += 1) {
            await age(id);
            expect(await claim()).toMatchObject({ id, attempts: 1, claimSeq: round + 2 });
        }
        const row = await store.get(id);
        expect(row!.interruptions.map((i) => i.claimSeq)).toEqual(
            Array.from({ length: INTERRUPTION_BUDGET }, (_, n) => n + 1)
        );
    });

    // Sets the `at` of every recorded interruption to `ago` milliseconds back, from the process clock that wrote them.
    const backdate = (id: string, ago: number, malformed = false) =>
        sql`update job set interruptions = (
                select jsonb_agg(jsonb_set(e, '{at}', to_jsonb(${malformed ? 'garbage' : new Date(Date.now() - ago).toISOString()}::text)))
                from jsonb_array_elements(interruptions) as e
            ) where id = ${id}`;

    it('forgives interruptions older than the window: a long task under sparse churn is never retired', async () => {
        const id = await queue();
        await claim();
        await spendInterruptionBudget(sql, id);
        await backdate(id, INTERRUPTION_WINDOW_MS + 60_000);
        await age(id);

        expect(await claim()).toMatchObject({ id, attempts: 1, lastAttempt: false });
    });

    it('still exhausts a task whose budget of interruptions all fall inside the window', async () => {
        const id = await queue();
        await claim();
        await spendInterruptionBudget(sql, id);
        await backdate(id, INTERRUPTION_WINDOW_MS - 60_000);
        await age(id);

        expect(await claim()).toMatchObject({ id, attempts: 2 });
    });

    it('counts an interruption whose time is malformed as spent', async () => {
        const id = await queue();
        await claim();
        await spendInterruptionBudget(sql, id);
        await backdate(id, 0, true);
        await age(id);

        expect(await claim()).toMatchObject({ id, attempts: 2 });
    });

    it('spends an attempt on an expiry once the budget is spent', async () => {
        const id = await queue();
        await claim();
        await spendInterruptionBudget(sql, id);
        await age(id);

        expect(await claim()).toMatchObject({ id, attempts: 2, claimSeq: 2 });
        expect((await store.get(id))!.interruptions).toHaveLength(INTERRUPTION_BUDGET + 1);
    });

    // The session itself may be what kills the run — a transcript too large for the pod, a corrupt
    // one — so the attempt a reclaim spends starts a new conversation rather than resuming it.
    it('starts the attempt a reclaim spends in a new session, delivering the task itself', async () => {
        const id = await queue();
        const first = await claim();
        await store.session(id, first.leaseToken, randomUUID());
        await spendInterruptionBudget(sql, id);
        await age(id);

        expect(await claim()).toMatchObject({
            id,
            attempts: 2,
            resumeSessionId: null,
            followUp: false,
            ownSession: false,
            continuesInterrupted: false,
            command: 'do the thing',
        });
        expect((await store.get(id))!.sessionId).toBeNull();
    });

    // The takeover resumes the lost attempt's conversation, so handing it the task again would
    // have the agent repeat what it already committed, pushed or opened: the claim says it
    // continues, and the driver frames the prompt. The command stays the first claim's, the text
    // the lost runner is marked with, so a runner that finished meanwhile is adopted.
    it('flags a takeover as continuing the interrupted run, delivering the command the first claim got', async () => {
        const id = await queue();
        const first = await claim();
        const session = randomUUID();
        await store.session(id, first.leaseToken, session);
        await age(id);

        expect(await claim()).toMatchObject({
            id,
            resumeSessionId: session,
            followUp: false,
            ownSession: true,
            continuesInterrupted: true,
            command: first.command,
            rootCommand: 'do the thing',
        });
    });

    it('retires a job dead once its interruption budget and its attempts are both spent', async () => {
        const id = await lastAttempt();
        await claim();
        await spendInterruptionBudget(sql, id);
        await age(id);

        expect(await store.claim(WORKER, 60)).toBeNull();
        expect(await store.get(id)).toMatchObject({ status: 'dead', attempts: 1 });
    });

    // The bound ends the task, never its state: the session the lost attempts resumed stays on the
    // row a follow-up continues from, and the checkout stays on the workspaces volume.
    it('keeps the session of a job retired dead, and a follow-up continues it', async () => {
        const id = await lastAttempt();
        const first = await claim();
        const session = randomUUID();
        await store.session(id, first.leaseToken, session);
        for (let round = 0; round < 2; round += 1) {
            await age(id);
            expect(await claim()).toMatchObject({ id, attempts: 1, resumeSessionId: session });
        }
        await spendInterruptionBudget(sql, id);
        await age(id);
        expect(await store.claim(WORKER, 60)).toBeNull();
        expect(await store.get(id)).toMatchObject({ status: 'dead', sessionId: session });

        const followUp = await store.createFollowUp(id, 'carry on', null);
        if (typeof followUp === 'string') throw new Error(`createFollowUp refused: ${followUp}`);
        expect(await claim()).toMatchObject({
            id: followUp.id,
            resumeSessionId: session,
            followUp: true,
            ownSession: false,
        });
    });
});

/**
 * A hand-back the claim could not even start because a leftover of an earlier claim is still
 * terminating: it waits for the leftover, so it spends no budget, no attempt and never
 * retires the job, and the next claim is deferred rather than immediate.
 */
describe.skipIf(!enabled)('a blocked hand-back waits outside the interruption budget — database', () => {
    const blocked = (id: string, leaseToken: string) =>
        store.interrupt(id, leaseToken, {
            reason: 'a leftover is terminating',
            release: true,
            refused: true,
            blocked: true,
        });

    it('spends neither the budget nor an attempt, and never retires the job', async () => {
        const id = await queue();
        for (let round = 0; round < INTERRUPTION_BUDGET + 3; round += 1) {
            const c = await claim();
            expect(c.attempts).toBe(1);
            expect(await blocked(id, c.leaseToken)).toEqual({ result: 'ok', status: 'queued' });
            await sql`update job set claim_deferred_until = now() where id = ${id}`;
        }
        const row = (await store.get(id))!;
        expect(row.status).toBe('queued');
        expect(row.interruptions).toHaveLength(INTERRUPTION_BUDGET + 3);
        expect(row.interruptions.every((i) => i.blocked === true)).toBe(true);

        const c = await claim();
        expect(await store.interrupt(id, c.leaseToken, { reason: 'evicted', release: true })).toEqual({
            result: 'ok',
            status: 'queued',
        });
    });

    it('is accepted after the budget is spent', async () => {
        const id = await queue();
        await spendInterruptionBudget(sql, id);
        const c = await claim();
        expect(await blocked(id, c.leaseToken)).toEqual({ result: 'ok', status: 'queued' });
    });

    it('defers the next claim, then resumes the session', async () => {
        const id = await queue();
        const first = await claim();
        const session = randomUUID();
        await store.session(id, first.leaseToken, session);
        await blocked(id, first.leaseToken);

        expect(await store.claim(WORKER, 60)).toBeNull();
        const [row] = await sql<{ secs: number }[]>`
            select extract(epoch from claim_deferred_until - now())::float as secs from job where id = ${id}`;
        expect(row!.secs).toBeGreaterThan(50);
        expect(row!.secs).toBeLessThanOrEqual(60);

        await sql`update job set claim_deferred_until = now() where id = ${id}`;
        expect(await claim()).toMatchObject({ id, resumeSessionId: session, continuesInterrupted: true });
    });

    it('tells the claim it is the last attempt only by unblocked interruptions', async () => {
        const id = await queue();
        await sql`update job set max_attempts = 1 where id = ${id}`;
        for (let round = 0; round < INTERRUPTION_BUDGET; round += 1) {
            const c = await claim();
            await blocked(id, c.leaseToken);
            await sql`update job set claim_deferred_until = now() where id = ${id}`;
        }
        expect(await claim()).toMatchObject({ id, lastAttempt: false });
    });
});

/**
 * an attempt lost to the node (a drained driver, an evicted runner) is flagged `nodeLoss` by the
 * driver and never spends the poison budget; it has a far looser bound of its own. Lease expiries are written
 * by the server, unflagged, and keep counting.
 */
describe.skipIf(!enabled)('node loss spends its own bound, not the poison budget — database', () => {
    const lost = (id: string, leaseToken: string) =>
        store.interrupt(id, leaseToken, { reason: 'the driver was drained', release: true, nodeLoss: true });
    const gone = (id: string, leaseToken: string) =>
        store.interrupt(id, leaseToken, { reason: 'the process died', release: true });

    // A running row at its last attempt: queued rows at max_attempts are unclaimable, so it is set after the claim.
    const atMaxAttempts = (id: string) => sql`update job set max_attempts = 3, attempts = 3 where id = ${id}`;

    const backdate = (id: string, ago: number, malformed = false) =>
        sql`update job set interruptions = (
                select jsonb_agg(jsonb_set(e, '{at}', to_jsonb(${malformed ? 'garbage' : new Date(Date.now() - ago).toISOString()}::text)))
                from jsonb_array_elements(interruptions) as e
            ) where id = ${id}`;

    it('keeps a job claimable after INTERRUPTION_BUDGET node losses and an expired lease at its last attempt', async () => {
        const id = await queue();
        for (let round = 0; round < INTERRUPTION_BUDGET; round += 1) {
            const c = await claim();
            expect(await lost(id, c.leaseToken)).toEqual({ result: 'ok', status: 'queued' });
        }
        await claim();
        await atMaxAttempts(id);
        await age(id);

        expect(await claim()).toMatchObject({ id });
        const row = (await store.get(id))!;
        expect(row.status).not.toBe('dead');
        expect(row.interruptions.filter((i) => i.nodeLoss === true)).toHaveLength(INTERRUPTION_BUDGET);
        expect(row.interruptions.filter((i) => i.reason === LEASE_EXPIRED_REASON)).toHaveLength(1);
    });

    // Regression guard: passes before and after the fix.
    it('still retires a job whose INTERRUPTION_BUDGET interruptions were not node loss', async () => {
        const id = await queue();
        for (let round = 0; round < INTERRUPTION_BUDGET; round += 1) {
            const c = await claim();
            expect(await gone(id, c.leaseToken)).toEqual({ result: 'ok', status: 'queued' });
        }
        await claim();
        await atMaxAttempts(id);
        await age(id);

        expect(await store.claim(WORKER, 60)).toBeNull();
        expect(await store.get(id)).toMatchObject({ status: 'dead' });
    });

    it('accepts a node-loss release past a spent poison budget', async () => {
        const id = await queue();
        await spendInterruptionBudget(sql, id);
        const c = await claim();
        expect(await lost(id, c.leaseToken)).toEqual({ result: 'ok', status: 'queued' });
    });

    // Regression guard: passes before and after the fix.
    it('refuses an unflagged release past a spent poison budget', async () => {
        const id = await queue();
        await spendInterruptionBudget(sql, id);
        const c = await claim();
        expect(await gone(id, c.leaseToken)).toEqual({ result: 'exhausted' });
    });

    it('keeps a job claimable on 4 poison interruptions plus many node losses, retires it on 5 poison', async () => {
        const kept = await queue();
        await claim();
        await recordInterruptions(sql, kept, INTERRUPTION_BUDGET - 1);
        await recordInterruptions(sql, kept, 10, { nodeLoss: true });
        await atMaxAttempts(kept);
        await age(kept);
        expect(await claim()).toMatchObject({ id: kept });

        const retired = await queue();
        await claim();
        await recordInterruptions(sql, retired, INTERRUPTION_BUDGET);
        await recordInterruptions(sql, retired, 10, { nodeLoss: true });
        await atMaxAttempts(retired);
        await age(retired);
        expect(await store.claim(WORKER, 60)).toBeNull();
        expect(await store.get(retired)).toMatchObject({ status: 'dead' });
    });

    describe('the node-loss bound', () => {
        it('accepts a flagged release one below NODE_LOSS_BUDGET', async () => {
            const id = await queue();
            const c = await claim();
            await recordInterruptions(sql, id, NODE_LOSS_BUDGET - 1, { nodeLoss: true });
            expect(await lost(id, c.leaseToken)).toEqual({ result: 'ok', status: 'queued' });
        });

        it('refuses a flagged release once NODE_LOSS_BUDGET node losses are recorded', async () => {
            const id = await queue();
            const c = await claim();
            await recordInterruptions(sql, id, NODE_LOSS_BUDGET, { nodeLoss: true });
            expect(await lost(id, c.leaseToken)).toEqual({ result: 'exhausted' });
        });

        it('retires a job at its last attempt once NODE_LOSS_BUDGET node losses fall inside the window', async () => {
            const id = await queue();
            await claim();
            await recordInterruptions(sql, id, NODE_LOSS_BUDGET, { nodeLoss: true });
            await backdate(id, NODE_LOSS_WINDOW_MS - 60_000);
            await atMaxAttempts(id);
            await age(id);

            expect(await store.claim(WORKER, 60)).toBeNull();
            expect(await store.get(id)).toMatchObject({ status: 'dead' });
        });

        it('forgives node losses older than NODE_LOSS_WINDOW_MS', async () => {
            const id = await queue();
            await claim();
            await recordInterruptions(sql, id, NODE_LOSS_BUDGET, { nodeLoss: true });
            await backdate(id, NODE_LOSS_WINDOW_MS + 60_000);
            await atMaxAttempts(id);
            await age(id);

            expect(await claim()).toMatchObject({ id });
        });

        it('counts a node loss whose time is malformed as spent', async () => {
            const id = await queue();
            await claim();
            await recordInterruptions(sql, id, NODE_LOSS_BUDGET, { nodeLoss: true });
            await backdate(id, 0, true);
            await atMaxAttempts(id);
            await age(id);

            expect(await store.claim(WORKER, 60)).toBeNull();
            expect(await store.get(id)).toMatchObject({ status: 'dead' });
        });
    });
});

describe.skipIf(!enabled)('an attempt the infrastructure took is never spent — database', () => {
    const N = INTERRUPTION_BUDGET + 2;

    /** Claims, hands back and re-claims N times: a run lost to infrastructure each round, none of them failed. */
    const handBackRounds = async (flags: { reason: string; nodeLoss?: boolean; blocked?: boolean }) => {
        const id = await queue();
        for (let round = 0; round < N; round += 1) {
            const c = await claim();
            expect(c.attempts).toBe(1);
            expect(await store.interrupt(id, c.leaseToken, { release: true, ...flags })).toEqual({
                result: 'ok',
                status: 'queued',
            });
            expect(await store.get(id)).toMatchObject({ attempts: 0 });
            await lapseDeferral(sql, id);
        }
        const row = (await store.get(id))!;
        expect(row.interruptions).toHaveLength(N);
        expect(row.interruptions.every((i) => i.refunded === true)).toBe(true);
        expect(await claim()).toMatchObject({ id, attempts: 1 });
    };

    it('drained: attempts are unchanged and every interruption says it was refunded', async () => {
        await handBackRounds({ reason: 'the driver was drained', nodeLoss: true });
    });

    it('runner evicted: attempts are unchanged and every interruption says it was refunded', async () => {
        await handBackRounds({
            reason: 'infrastructure loss: the runner pod was deleted before it exited (Evicted)',
            nodeLoss: true,
        });
    });

    it('supervisor lost: attempts are unchanged and every interruption says it was refunded', async () => {
        await handBackRounds({
            reason: 'the task supervisor channel closed before its step was answered',
            nodeLoss: true,
        });
    });

    it('supervisor lost with its pod unreadable: attempts are unchanged and every interruption says it was refunded', async () => {
        await handBackRounds({
            reason: 'the task supervisor channel closed before its step was answered',
            blocked: true,
        });
    });

    it('lease expired: attempts are unchanged past the poison budget and every interruption says it was refunded', async () => {
        const id = await queue();
        const first = await claim();
        await store.session(id, first.leaseToken, randomUUID());
        for (let round = 0; round < N; round += 1) {
            await age(id);
            expect(await claim()).toMatchObject({ id, attempts: 1, claimSeq: round + 2, continuesInterrupted: true });
        }
        const row = (await store.get(id))!;
        expect(row.interruptions).toHaveLength(N);
        expect(row.interruptions).toEqual(
            Array.from({ length: N }, (_, n) => ({
                at: expect.any(String),
                reason: LEASE_EXPIRED_REASON,
                claimSeq: n + 1,
                leaseExpired: true,
                refunded: true,
            }))
        );
    });

    it('lease expired after four poison interruptions: still recovered, never retired', async () => {
        const id = await queue();
        await claim();
        await recordInterruptions(sql, id, INTERRUPTION_BUDGET - 1);
        for (let round = 0; round < N; round += 1) {
            await age(id);
            expect(await claim()).toMatchObject({ id, attempts: 1 });
        }
    });

    it('handed over, adopted, then evicted by the same node loss: refunded once, attempts unchanged', async () => {
        const id = await queue();
        for (let round = 0; round < N; round += 1) {
            const first = await claim();
            await store.interrupt(id, first.leaseToken, {
                reason: 'the driver was drained',
                release: true,
                nodeLoss: true,
            });
            const second = await claim();
            expect(
                await store.interrupt(id, second.leaseToken, {
                    reason: 'the driver was drained',
                    release: false,
                    claimSeq: first.claimSeq,
                    nodeLoss: true,
                })
            ).toMatchObject({ result: 'ok' });
            expect(await store.get(id)).toMatchObject({ attempts: 1 });
            await store.interrupt(id, second.leaseToken, { reason: 'evicted', release: true, nodeLoss: true });
            expect(await store.get(id)).toMatchObject({ attempts: 0 });
        }
    });

    it('says an interruption spent its attempt once the poison budget refused its release', async () => {
        const id = await queue();
        await claim();
        await spendInterruptionBudget(sql, id);
        await age(id);
        expect(await claim()).toMatchObject({ id, attempts: 2 });
        const entries = (await store.get(id))!.interruptions;
        expect(entries).toHaveLength(INTERRUPTION_BUDGET + 1);
        expect(entries.at(-1)).toMatchObject({ reason: LEASE_EXPIRED_REASON, claimSeq: 1, refunded: false });
    });

    it('counts lease expiries against the node-loss bound, past which an expiry spends its attempt', async () => {
        const id = await queue();
        await claim();
        await recordInterruptions(sql, id, NODE_LOSS_BUDGET - 1, { nodeLoss: true });
        await age(id);
        expect(await claim()).toMatchObject({ id, attempts: 1 });
        await age(id);
        expect(await claim()).toMatchObject({ id, attempts: 2 });
        expect((await store.get(id))!.interruptions.at(-1)).toMatchObject({ refunded: false, leaseExpired: true });
    });
});
