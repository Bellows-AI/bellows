import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { createOrgOfReclaim } from '../src/db/jobs/job-store-org-resolvers.js';
import { useTestDb } from './harness.js';
import { account, randomGithubId, testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, expectMinutes, expireLease, lapseDeferral, type CraftShape } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { reclaimMethods } from '../src/db/jobs/job-store-reclaims.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, reclaimMethods, runControlMethods, threadActionMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

const enabled = Boolean(process.env.DATABASE_URL);

let sql: Sql;
let store: JobSlices;

const ORG = testOrg();

/**
 * The jobs' author — the workspace-path derivation reads it. Re-planted before every test,
 * because `created_by` is a uuid foreign key.
 */
const AUTHOR_USER = testUser('stop-remove-cat');
const AUTHOR = AUTHOR_USER.id;

/** A lease long enough that nothing in this suite outlives it by accident. */
const LEASE_SECONDS = 300;

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const reclaimedAt = async (root: string): Promise<Date | null> => {
    const [row] = await sql<{ worktree_reclaimed_at: Date | null }[]>`
        select worktree_reclaimed_at from job where org_id = ${ORG} and id = ${root}
    `;
    return row!.worktree_reclaimed_at;
};

const db = useTestDb({ max: 8, orgs: [ORG], users: [AUTHOR_USER] });

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
});

/** Writes a job row in whatever state the case needs. `created_by` defaults to an author, so the
 * workspace-path derivation has something to read. */
const craft = (shape: CraftShape = {}) => craftJob({ sql, org: ORG, author: AUTHOR }, shape);

describe.skipIf(!enabled)('stopping a task', () => {
    it('settles a queued job directly — the turn ends before it began', async () => {
        const id = await craft();

        expect(await store.stop(id, null)).toEqual({ result: 'stopped' });

        const job = await store.get(id);
        expect(job?.status).toBe('stopped');
        expect(job?.finishedAt).toBeTruthy();
        expect(job?.cancelRequestedAt).toBeNull();
    });

    it('stamps a running job as stop-requested and leaves it running until the worker settles it', async () => {
        const id = await craft({ status: 'running', lease: 'live' });

        const result = await store.stop(id, null);
        expect(result).toMatchObject({ result: 'requested', cancelRequestedAt: expect.any(String) });

        const job = await store.get(id);
        expect(job?.status).toBe('running');
        expect(Date.parse(job!.cancelRequestedAt!)).toBeGreaterThan(0);
    });

    it('answers the SAME instant on a second stop of a running job — idempotent, not rewriting', async () => {
        const id = await craft({ status: 'running', lease: 'live' });

        const first = await store.stop(id, null);
        const second = await store.stop(id, null);

        expect(second).toEqual(first);
    });

    it('refuses a task that already ended', async () => {
        for (const status of ['succeeded', 'failed', 'dead', 'stopped'] as const) {
            const id = await craft({ status });
            expect(await store.stop(id, null)).toEqual({ result: 'conflict', status });
        }
    });

    it('says missing for a job that is not here', async () => {
        expect(await store.stop(randomUUID(), null)).toBe('missing');
    });

    it('leaves a queued task out of the claim queue once stopped', async () => {
        const id = await craft();
        await store.stop(id, null);

        expect(await store.claim('w1', LEASE_SECONDS)).toBeNull();
    });

    it("is reported by the worker's heartbeat, and suspending settles the run stopped", async () => {
        const id = await craft();
        const token = (await store.claim('w1', LEASE_SECONDS))!.leaseToken;

        expect(await store.heartbeat(id, token, LEASE_SECONDS)).toMatchObject({
            result: 'ok',
            cancelRequested: false,
        });

        await store.stop(id, null);
        expect(await store.heartbeat(id, token, LEASE_SECONDS)).toMatchObject({
            result: 'ok',
            cancelRequested: true,
        });

        // The worker honours the request by parking (suspend), which IS the stop landing: the row
        // settles `stopped` — terminal, the turn over — and the flag is gone with it.
        expect(await store.suspend(id, token)).toEqual({ result: 'ok', status: 'stopped' });
        const job = await store.get(id);
        expect(job?.status).toBe('stopped');
        expect(job?.finishedAt).toBeTruthy();
        expect(job?.cancelRequestedAt).toBeNull();
    });

    // The whole point of ending the turn instead of parking: the session survives the stop, so
    // the follow-up composer is what the member sees next.
    it('keeps the session when the stop lands', async () => {
        const id = await craft();
        const token = (await store.claim('w1', LEASE_SECONDS))!.leaseToken;
        // The worker reports the session mid-run — after the claim, which clears a fresh
        // attempt's session (only a follow-up keeps a copied one). This is the lease-guarded
        // route a real run uses, not a direct row write the claim would erase.
        await store.session(id, token, randomUUID());

        await store.stop(id, null);
        await store.suspend(id, token);

        const job = await store.get(id);
        expect(job?.status).toBe('stopped');
        expect(job?.sessionId).not.toBeNull();
    });
});

describe.skipIf(!enabled)('removing a task', () => {
    it('deletes the whole thread and queues a worktree reclaim', async () => {
        const root = await craft();
        const followUp = await craft({ parent: root });

        const result = await store.removeThread(followUp, null);
        expect(result).toEqual({
            result: 'ok',
            rootJobId: root,
            repo: 'acme/widgets',
            workspacePath: `${ORG}/${AUTHOR}`,
        });

        expect(await store.get(root)).toBeNull();
        expect(await store.get(followUp)).toBeNull();
        expect(await store.thread(root)).toBeNull();

        // Exactly one reclaim row, addressed at the resolved root.
        const claim = await store.claimReclaim('w1', LEASE_SECONDS);
        expect(claim).toMatchObject({
            rootJobId: root,
            repo: 'acme/widgets',
            workspacePath: `${ORG}/${AUTHOR}`,
        });
    });

    it("marks the removed thread's executions in the same transaction, leaving provenance in place", async () => {
        const root = await craft({ status: 'succeeded' });
        await sql`
            insert into job_execution (org_id, job_id, claim_seq, root_job_id)
            values (${ORG}, ${root}, 1, ${root})`;

        await store.removeThread(root, null);

        const rows = await sql<{ removed_at: Date | null }[]>`
            select removed_at from job_execution where org_id = ${ORG} and job_id = ${root}`;
        expect(rows).toHaveLength(1);
        expect(rows[0]!.removed_at).not.toBeNull();
    });

    it('refuses while any member of the thread is running, deleting nothing', async () => {
        const root = await craft({ status: 'running', lease: 'live' });
        await craft({ parent: root, status: 'running', lease: 'live' });

        expect(await store.removeThread(root, null)).toBe('conflict');

        expect(await store.thread(root)).not.toBeNull();
        expect(await store.claimReclaim('w1', LEASE_SECONDS)).toBeNull();
    });

    it('refuses while a task it started stays, deleting nothing', async () => {
        const root = await craft({ status: 'succeeded' });
        const child = await craft({ status: 'succeeded' });
        await sql`update job set orchestrator_root_job_id = ${root} where org_id = ${ORG} and id = ${child}`;

        expect(await store.removeThread(root, null)).toBe('conflict');

        expect(await store.thread(root)).not.toBeNull();
        expect(await store.thread(child)).not.toBeNull();
    });

    it('also notices a running FOLLOW-UP when asked about the root', async () => {
        const root = await craft({ status: 'succeeded' });
        await craft({ parent: root, status: 'running', lease: 'live' });

        expect(await store.removeThread(root, null)).toBe('conflict');
    });

    it('says missing when the id is not here', async () => {
        expect(await store.removeThread(randomUUID(), null)).toBe('missing');
    });

    it('queues no reclaim for a deputy that never queued to a repo or an author', async () => {
        const root = await craft({ author: null, repo: null });

        const result = await store.removeThread(root, null);
        expect(result).toEqual({ result: 'ok', rootJobId: root, repo: null, workspacePath: null });

        const claim = await store.claimReclaim('w1', LEASE_SECONDS);
        expect(claim).toMatchObject({ rootJobId: root, repo: null, workspacePath: null });
    });
});

describe.skipIf(!enabled)('the reclaim queue', () => {
    it('answers null on an empty queue', async () => {
        expect(await store.claimReclaim('w1', LEASE_SECONDS)).toBeNull();
    });

    it('hands the oldest row, oldest first, one row per claim', async () => {
        const a = await craft();
        const b = await craft();
        await store.removeThread(a, null);
        await store.removeThread(b, null);

        const first = await store.claimReclaim('w1', LEASE_SECONDS);
        const second = await store.claimReclaim('w2', LEASE_SECONDS);

        expect(first).toMatchObject({ rootJobId: a });
        expect(second).toMatchObject({ rootJobId: b });
    });

    it("re-leases by the expiry GRANTED to the holder, never by the polling worker's requested lease", async () => {
        const a = await craft();
        await store.removeThread(a, null);

        const first = await store.claimReclaim('w1', LEASE_SECONDS);
        expect(first).not.toBeNull();

        // Twenty seconds into w1's 300-second lease — long past any 10-second lease, nowhere near
        // its expiry. Backdated rather than slept: what decides is the persisted expiry, not the
        // wall clock since claiming.
        await sql`update task_reclaim set lease_expires_at = now() + interval '280 seconds' where id = ${first!.id}`;

        // A poller asking for a 10-second lease must not inherit the row: the check reads the
        // granted expiry, never the polling worker's own leaseSeconds against claimed_at.
        expect(await store.claimReclaim('w2', 10)).toBeNull();

        // Once the granted expiry itself has passed, the row is claimable again — by the persisted
        // column, whatever the next poller asks for.
        await sql`update task_reclaim set lease_expires_at = now() - interval '1 second' where id = ${first!.id}`;
        expect((await store.claimReclaim('w2', 10))?.rootJobId).toBe(a);
    });

    it('re-leases a claim whose lease has expired, without touching a live one', async () => {
        const a = await craft();
        await store.removeThread(a, null);

        const first = await store.claimReclaim('w1', 2);
        expect(first).not.toBeNull();

        // Live lease: refused.
        expect(await store.claimReclaim('w2', LEASE_SECONDS)).toBeNull();

        // Expired lease: claimable by another worker.
        const PAST_SHORT_LEASE_MS = 2300;
        await new Promise((resolve) => setTimeout(resolve, PAST_SHORT_LEASE_MS));
        const second = await store.claimReclaim('w2', LEASE_SECONDS);
        expect(second?.rootJobId).toBe(a);
    });

    it('mints a fresh ownership token on every acquisition of the same row', async () => {
        const a = await craft();
        await store.removeThread(a, null);

        const first = await store.claimReclaim('w1', LEASE_SECONDS);
        await sql`update task_reclaim set lease_expires_at = now() - interval '1 second' where id = ${first!.id}`;
        const second = await store.claimReclaim('w1', LEASE_SECONDS);

        expect(second?.id).toBe(first?.id);
        expect(first?.token).toMatch(UUID_SHAPE);
        expect(second?.token).toMatch(UUID_SHAPE);
        expect(second?.token).not.toBe(first?.token);
    });

    it('refuses an ack under a superseded token, leaving the marker unset, and acks under the live one', async () => {
        const root = await craft({ status: 'succeeded' });
        await store.markDone(root, null);
        const first = await store.claimReclaim('w1', LEASE_SECONDS);
        await sql`update task_reclaim set lease_expires_at = now() - interval '1 second' where id = ${first!.id}`;
        const second = await store.claimReclaim('w2', LEASE_SECONDS);

        expect(await store.ackReclaim(first!.id, first!.token)).toBe('lost');
        expect(await reclaimedAt(root)).toBeNull();
        expect(await store.ackReclaim(second!.id, second!.token)).toBe('ok');
        expect(await reclaimedAt(root)).not.toBeNull();
    });

    it('answers an identical ack replay ok, a stale one lost, and an unknown row missing', async () => {
        const a = await craft();
        await store.removeThread(a, null);
        const first = await store.claimReclaim('w1', LEASE_SECONDS);
        await sql`update task_reclaim set lease_expires_at = now() - interval '1 second' where id = ${first!.id}`;
        const second = await store.claimReclaim('w2', LEASE_SECONDS);

        expect(await store.ackReclaim(second!.id, second!.token)).toBe('ok');
        expect(await store.ackReclaim(second!.id, second!.token)).toBe('ok');
        expect(await store.ackReclaim(first!.id, first!.token)).toBe('lost');
        expect(await store.ackReclaim(randomUUID(), second!.token)).toBe('missing');
    });

    it("still resolves an acked reclaim's org, so a replayed ack reaches its board", async () => {
        const a = await craft();
        await store.removeThread(a, null);
        const claim = await store.claimReclaim('w1', LEASE_SECONDS);
        const orgOf = createOrgOfReclaim({ sql });
        expect(await orgOf(claim!.id)).toBe(ORG);
        expect(await store.ackReclaim(claim!.id, claim!.token)).toBe('ok');
        expect(await orgOf(claim!.id)).toBe(ORG);
        expect(await orgOf(randomUUID())).toBeNull();
    });

    it('answers an identical ack replay ok whatever the case its token is spelled in', async () => {
        const a = await craft();
        await store.removeThread(a, null);
        const claim = await store.claimReclaim('w1', LEASE_SECONDS);
        const upper = claim!.token.toUpperCase();

        expect(await store.ackReclaim(claim!.id, upper)).toBe('ok');
        expect(await store.ackReclaim(claim!.id, upper)).toBe('ok');
        expect(await store.ackReclaim(claim!.id, randomUUID().toUpperCase())).toBe('lost');
    });

    it('says missing for a reclaim that never existed', async () => {
        expect(await store.ackReclaim(randomUUID(), randomUUID())).toBe('missing');
    });

    it('renews only under the live token, and a renewed row is missing once acked', async () => {
        const a = await craft();
        await store.removeThread(a, null);
        const first = await store.claimReclaim('w1', 60);

        const renewed = await store.renewReclaim(first!.id, first!.token, LEASE_SECONDS);
        expect(renewed).toMatchObject({ result: 'ok' });
        if (renewed.result !== 'ok') throw new Error(renewed.result);
        expect(Date.parse(renewed.leaseExpiresAt)).toBeGreaterThan(Date.parse(first!.leaseExpiresAt));

        await sql`update task_reclaim set lease_expires_at = now() - interval '1 second' where id = ${first!.id}`;
        const second = await store.claimReclaim('w2', LEASE_SECONDS);
        expect(await store.renewReclaim(first!.id, first!.token, LEASE_SECONDS)).toEqual({ result: 'lost' });
        expect(await store.renewReclaim(second!.id, second!.token, LEASE_SECONDS)).toMatchObject({ result: 'ok' });

        expect(await store.ackReclaim(second!.id, second!.token)).toBe('ok');
        expect(await store.renewReclaim(second!.id, second!.token, LEASE_SECONDS)).toEqual({ result: 'missing' });
        expect(await store.renewReclaim(randomUUID(), second!.token, LEASE_SECONDS)).toEqual({ result: 'missing' });
    });

    it('renews a still-owned row whose lease passed, and the renewed row is not offered to the next poller', async () => {
        const a = await craft();
        await store.removeThread(a, null);
        const claim = await store.claimReclaim('w1', LEASE_SECONDS);
        await sql`update task_reclaim set lease_expires_at = now() - interval '1 second' where id = ${claim!.id}`;

        const renewed = await store.renewReclaim(claim!.id, claim!.token, LEASE_SECONDS);
        expect(renewed).toMatchObject({ result: 'ok' });
        if (renewed.result !== 'ok') throw new Error(renewed.result);
        expect(Date.parse(renewed.leaseExpiresAt)).toBeGreaterThan(Date.now());

        expect(await store.claimReclaim('w2', LEASE_SECONDS)).toBeNull();
        expect(await store.ackReclaim(claim!.id, claim!.token)).toBe('ok');
    });
});

describe.skipIf(!enabled)('lifecycle actors', () => {
    // Stop and done are a person's verdict; 025 records which person. The actor comes off the
    // session at the route, rides beside the idempotence coalesces (first writer wins), and dies
    // with the member's account (`on delete set null`) — never with the record of the action.

    it('stamps the stopping caller, resolved to their account labels', async () => {
        const id = await craft();
        await store.stop(id, AUTHOR);

        const job = await store.get(id);
        expect(job?.stoppedBy).toMatchObject({ id: AUTHOR, login: 'stop-remove-cat' });
        expect(job?.doneBy).toBeNull();
    });

    it('keeps the FIRST stopper when a second caller asks again', async () => {
        const other = await account(sql, randomGithubId(), 'second-stopper');
        const id = await craft({ status: 'running', lease: 'live' });

        await store.stop(id, AUTHOR);
        await store.stop(id, other);

        expect((await store.get(id))?.stoppedBy?.id).toBe(AUTHOR);
        await sql`delete from app_user where id = ${other}`;
    });

    it('keeps the stopper through the suspend landing', async () => {
        const id = await craft();
        const token = (await store.claim('w1', LEASE_SECONDS))!.leaseToken;
        await store.stop(id, AUTHOR);
        await store.suspend(id, token);

        expect((await store.get(id))?.stoppedBy?.id).toBe(AUTHOR);
    });

    it('stamps the done caller once, beside the done_at coalesce', async () => {
        const other = await account(sql, randomGithubId(), 'second-doner');
        const id = await craft({ status: 'succeeded' });

        await store.markDone(id, AUTHOR);
        await store.markDone(id, other);

        const job = await store.get(id);
        expect(job?.doneBy?.id).toBe(AUTHOR);
        expect(job?.stoppedBy).toBeNull();
        await sql`delete from app_user where id = ${other}`;
    });

    it('rides the remover onto the task_reclaim row the thread leaves behind', async () => {
        const id = await craft();
        await store.removeThread(id, AUTHOR);

        const [row] = await sql<{ removed_by: string | null }[]>`
            select removed_by from task_reclaim where org_id = ${ORG}
        `;
        expect(row?.removed_by).toBe(AUTHOR);
    });

    it("nulls the actors when their account is deleted, keeping the stamps' columns", async () => {
        const ephemeral = await account(sql, randomGithubId(), 'ephemeral');
        const id = await craft({ author: ephemeral, status: 'succeeded' });
        await store.stop(id, ephemeral);
        await store.markDone(id, ephemeral);
        await sql`delete from app_user where id = ${ephemeral}`;

        const job = await store.get(id);
        expect(job?.author).toBeNull();
        expect(job?.stoppedBy).toBeNull();
        expect(job?.doneBy).toBeNull();
    });

    it('resolves the author onto every read, and honestly null for a pre-accounts row', async () => {
        const authored = await craft();
        const anonymous = await craft({ author: null });
        await store.stop(authored, AUTHOR);
        await store.markDone(authored, AUTHOR);

        const got = await store.get(authored);
        expect(got?.author).toMatchObject({ id: AUTHOR, login: 'stop-remove-cat' });
        expect(got?.stoppedBy?.login).toBe('stop-remove-cat');
        expect(got?.doneBy?.login).toBe('stop-remove-cat');
        expect((await store.get(anonymous))?.author).toBeNull();

        const listed = await store.list({ limit: 100 });
        expect(listed.find((j) => j.id === authored)?.author?.id).toBe(AUTHOR);
        expect(listed.find((j) => j.id === anonymous)?.author).toBeNull();

        const thread = await store.thread(authored);
        expect(thread?.map((j) => j.author?.id)).toEqual([AUTHOR]);
    });
});

describe.skipIf(!enabled)('stopping a task: zombie recovery', () => {
    /** How long the stuck run ran before its stop settled — backdated, never slept. */
    const RAN_MINUTES = 4;
    const backdateStart = (id: string) =>
        sql`update job set started_at = now() - (${RAN_MINUTES} * interval '1 minute') where id = ${id}`;

    // A stop nobody delivers — the driver died before its heartbeat could carry the kill order —
    // must not re-issue the run: the claim settles the stamped row `stopped` instead
    // of handing it to a new attempt, and the session the stopped run kept is what the follow-up
    // continues. Re-claiming would clear the session and spawn a container for a command the
    // member just cancelled.
    it('settles a stop-requested run stopped at the claim, instead of handing it out again', async () => {
        const id = await craft();
        const token = (await store.claim('w1', LEASE_SECONDS))!.leaseToken;
        const sid = randomUUID();
        await store.session(id, token, sid);
        await backdateStart(id);
        expect(await store.stop(id, null)).toMatchObject({ result: 'requested' });
        await expireLease(sql, id);

        expect(await store.claim('w2', LEASE_SECONDS)).toBeNull();

        const job = await store.get(id);
        expect(job?.status).toBe('stopped');
        expect(job?.finishedAt).toBeTruthy();
        expect(job?.cancelRequestedAt).toBeNull();
        expect(job?.sessionId).toBe(sid);
        // The park hands the attempt back, exactly as the delivered stop's suspend does — a stop
        // is a park, not a failed try.
        expect(job?.attempts).toBe(0);
        // The settle banks the segment the run really ran.
        expectMinutes(job?.wallClockMs ?? null, RAN_MINUTES);
    });

    // Exhausted attempts do not change the verdict: a stamped row is a park, not a failure, so
    // the dead-retirement sweep must never land it `dead` — the label is wrong and
    // the UI would read the task as over rather than stopped-and-continuable.
    it('lands a stamped exhausted run stopped, not dead, when the claim retires it', async () => {
        const id = await craft();
        const token = (await store.claim('w1', LEASE_SECONDS))!.leaseToken;
        const sid = randomUUID();
        await store.session(id, token, sid);
        await store.stop(id, null);
        await sql`update job set attempts = max_attempts, lease_expires_at = now() - interval '1 second'
                  where id = ${id}`;

        expect(await store.claim('w2', LEASE_SECONDS)).toBeNull();

        const job = await store.get(id);
        expect(job?.status).toBe('stopped');
        expect(job?.finishedAt).toBeTruthy();
        expect(job?.sessionId).toBe(sid);
    });

    // Nobody holds an expired lease, so the stop lands in place rather than waiting for a
    // heartbeat nobody will send. A previous holder that is still beating renews
    // its lease and gets today's stamp-and-202 path instead — and one that lost the row gets
    // the heartbeat's 'lost' kill order, exactly as a reclaim delivers it.
    it("settles the stop in place when the run's lease is already gone", async () => {
        const id = await craft();
        const token = (await store.claim('w1', LEASE_SECONDS))!.leaseToken;
        const sid = randomUUID();
        await store.session(id, token, sid);
        await backdateStart(id);
        await expireLease(sql, id);

        expect(await store.stop(id, AUTHOR)).toEqual({ result: 'stopped' });

        const job = await store.get(id);
        expect(job?.status).toBe('stopped');
        expect(job?.finishedAt).toBeTruthy();
        expect(job?.cancelRequestedAt).toBeNull();
        expect(job?.sessionId).toBe(sid);
        expect(job?.attempts).toBe(0);
        expectMinutes(job?.wallClockMs ?? null, RAN_MINUTES);
        // The stale worker's next beat is its kill order — the row no longer runs under this
        // lease.
        expect(await store.heartbeat(id, token, LEASE_SECONDS)).toMatchObject({ result: 'lost' });
    });

    // End to end: the stuck run's stop is delivered by the claim's settle, and the follow-up the
    // member then queues resumes the conversation — the whole continuable story of issue #152.
    it('unblocks the follow-up: the claim settles a stamped zombie parent and the child claims it', async () => {
        const id = await craft();
        const token = (await store.claim('w1', LEASE_SECONDS))!.leaseToken;
        const sid = randomUUID();
        await store.session(id, token, sid);
        await store.stop(id, null);
        await expireLease(sql, id);
        expect(await store.claim('w2', LEASE_SECONDS)).toBeNull();

        const followUp = await store.createFollowUp(id, 'pick up', AUTHOR);
        if (typeof followUp === 'string') throw new Error(`createFollowUp refused: ${followUp}`);

        expect(await store.claim('w3', LEASE_SECONDS)).toMatchObject({
            id: followUp.id,
            resumeSessionId: sid,
            followUp: true,
        });
    });

    // The settle is committed on its own, before the claim (review of PR #153): the claim's
    // PREPARATION — the plan read, the env resolution — awaits calls that throw, and a settle
    // that rode with them would be rolled back with them. Inside it, a board whose
    // preparation keeps failing would keep the stamped zombie `running` forever, and the
    // follow-up the member queued would keep answering not_finished — the exact stuck state this
    // issue exists to end.
    it("commits the settle even when the claim's preparation throws", async () => {
        const zombie = await craft();
        const token = (await store.claim('w1', LEASE_SECONDS))!.leaseToken;
        const sid = randomUUID();
        await store.session(zombie, token, sid);
        await store.stop(zombie, null);
        await expireLease(sql, zombie);

        // A healthy candidate behind it: the claim takes it, reaches preparation, and the
        // resolver throws — the failure the claim route answers 503 to and the driver retries.
        const fresh = await craft();
        const failing = jobStoreOf({
            sql,
            orgId: ORG,
            env: {
                resolveFor: async () => {
                    throw new Error('resolver down');
                },
            },
        });
        await expect(failing.claim('w2', LEASE_SECONDS)).rejects.toThrow('resolver down');

        // The settle survived the rollback: the zombie is stopped with its session, and the
        // follow-up it was blocking can be created.
        const job = await store.get(zombie);
        expect(job?.status).toBe('stopped');
        expect(job?.sessionId).toBe(sid);
        expect(job?.cancelRequestedAt).toBeNull();
        const followUp = await store.createFollowUp(zombie, 'pick up', AUTHOR);
        if (typeof followUp === 'string') throw new Error(`createFollowUp refused: ${followUp}`);

        // And the failed claim's own candidate is back to queued, attempt unburned — the
        // rollback still guards exactly the half-claim it always did — and deferred,
        // so the follow-up queued meanwhile goes first; once the deferral lapses it is claimed.
        expect(await store.get(fresh)).toMatchObject({ status: 'queued', attempts: 0 });
        expect((await store.claim('w3', LEASE_SECONDS))?.id).toBe(followUp.id);
        await lapseDeferral(sql, fresh);
        expect((await store.claim('w4', LEASE_SECONDS))?.id).toBe(fresh);
    });
});
