import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql, TransactionSql } from 'postgres';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { useTestDb } from './harness.js';
import { randomGithubId, testOrg } from './fixtures-accounts.js';
import { expireLease, finishedChildOfLiveCoordinator, mustCreate, spendInterruptionBudget } from './fixtures-jobs.js';
import { expectStillLocked, holdLock } from './fixtures-locks.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { reclaimMethods } from '../src/db/jobs/job-store-reclaims.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { createFollowUpRow, threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        claimMethods,
        readMethods,
        reclaimMethods,
        runControlMethods,
        threadActionMethods,
        titleMethods,
        workerMethods
    );
type JobSlices = ReturnType<typeof jobStoreOf>;

const enabled = Boolean(process.env.DATABASE_URL);

let sql: Sql;
let store: JobSlices;
/** A second store on the same pool, bound to a different org. Only the org guard uses it. */
let otherOrgStore: JobSlices;

const ORG = testOrg();
const OTHER_ORG = testOrg();
/** A well-formed uuid, only ever used where the job or the lease is expected not to exist. */
const ABSENT = randomUUID();
const SESSION = randomUUID();
/** A second session, for proving a follow-up chains the NEWEST session and not the root's. */
const CHAIN = randomUUID();
/** Shaped like a real one: opaque, prefixed, and not a uuid. */
/** A lease long enough that nothing in this suite outlives it by accident. */
const LEASE_SECONDS = 300;

/**
 * The env-forwarding cases write env_var rows, whose org is foreign-keyed — hence the seeded org.
 * `max: 8` is higher than the app pool's 4: the claim exclusivity test needs real parallelism,
 * and a pool of two would serialise it into a test that passes for the wrong reason.
 */
const db = useTestDb({ max: 8, orgs: [ORG] });

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
    otherOrgStore = jobStoreOf({ sql, orgId: OTHER_ORG });
});

/**
 * Queues an unattributed job — the state every job written before accounts existed is in.
 *
 * `created_by` is a required parameter rather than an optional one, so that the route has to name
 * the authenticated caller rather than defaulting quietly; these cases are about leases, not
 * attribution, so they pass null explicitly. The attribution cases below pass a real account.
 */
const queue = async (command: string) => {
    const ref = await store.create(command, null, { repo: null, executor: null });
    if (typeof ref === 'string') throw new Error(`create refused: ${ref}`);
    return ref;
};

/**
 * Chains a follow-up that MUST be created. The refusal branches get their own dedicated cases
 * below; everywhere else a refusal is a failure of the setup, so it throws instead of hiding in
 * the union the store honestly returns.
 */
const mustFollowUp = (root: string, command: string, userId: string | null): Promise<{ id: string }> =>
    store.createFollowUp(root, command, userId).then((ref) => {
        if (typeof ref === 'string') throw new Error(`createFollowUp refused: ${ref}`);
        return ref;
    });

/** Reads the stamped moment off a markDone answer, refusing the refusal strings. */
const doneAt = (result: Awaited<ReturnType<JobSlices['markDone']>>): string => {
    if (typeof result === 'string') throw new Error(`markDone refused: ${result}`);
    return result.doneAt;
};

/** Ages a lease into the past. Deterministic where sleeping for a one-second lease is not. */
const row = (id: string) =>
    sql<{ status: string; attempts: number; claimed_by: string | null; started_at: Date | null }[]>`
        select status, attempts, claimed_by, started_at from job where id = ${id}
        `;

/** The thread's queued worktree reclaims, addressed by the root — done/remove queue them, reopen withdraws them. */
const reclaimRows = (rootJobId: string) =>
    sql<{ root_job_id: string; repo: string | null; workspace_path: string | null }[]>`
        select root_job_id, repo, workspace_path from task_reclaim
        where org_id = ${ORG} and root_job_id = ${rootJobId}
    `;
describe.skipIf(!enabled)('follow-ups and done', () => {
    /**
     * Takes a job the whole way to a finished run, reporting a session on the way — the state a
     * task is in when its executor has stopped talking and a human is looking at the output. The
     * follow-up mechanic and the done button both start from exactly here.
     */
    const finishWithSession = async (
        command: string,
        target: { repo: string | null; executor: string | null } = { repo: null, executor: null }
    ): Promise<string> => {
        const { id } = await mustCreate(store.create(command, null, target));
        const claim = await store.claim('w1', LEASE_SECONDS);
        await store.session(id, claim!.leaseToken, SESSION);
        await store.complete(id, claim!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        return id;
    };

    // The follow-up must arrive at the worker as a continuation of the conversation so far: the
    // parent's session is what makes "ask for an adjustment" mean anything to the agent.
    it('creates a follow-up that continues the parent session and links to it', async () => {
        const parent = await finishWithSession('drive me');

        const followUp = await mustFollowUp(parent, 'now adjust the tone', null);

        expect(await store.get(followUp.id)).toMatchObject({
            command: 'now adjust the tone',
            status: 'queued',
            followUpTo: parent,
            sessionId: SESSION,
            doneAt: null,
        });
    });

    describe('a request that requires a result (205)', () => {
        const REQUIRED = 'result/v1';
        const requiring = async (parent: string) => {
            const ref = await store.createFollowUp(
                parent,
                'review it',
                null,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                REQUIRED
            );
            if (typeof ref === 'string') throw new Error(`createFollowUp refused: ${ref}`);
            return ref.id;
        };
        const expectedOf = async (id: string) =>
            (await sql<{ expected_result: string | null }[]>`select expected_result from job where id = ${id}`)[0]!
                .expected_result;

        it('is stored on the request’s first run and told to the run in its turn context', async () => {
            const parent = await finishWithSession('drive me');
            const other = await finishWithSession('another thread');
            const required = await requiring(parent);
            const plain = await mustFollowUp(other, 'and another', null);
            expect(await expectedOf(required)).toBe(REQUIRED);
            expect(await expectedOf(plain.id)).toBeNull();

            const claim = await store.claim('w1', LEASE_SECONDS);
            expect(claim).toMatchObject({ id: required });
            expect(claim!.turnContext).toContain('requires a typed result (result/v1)');
        });

        it('stays with the request through a continuation the board queues, which carries none of its own', async () => {
            const parent = await finishWithSession('drive me');
            const required = await requiring(parent);
            const first = await store.claim('w1', LEASE_SECONDS);
            await store.complete(required, first!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });

            const continued = await createFollowUpRow(sql, {
                orgId: ORG,
                parentId: required,
                command: 'woken',
                createdBy: null,
                continuation: true,
            });
            if (typeof continued === 'string') throw new Error(`continuation refused: ${continued}`);

            expect(await expectedOf(continued.id)).toBeNull();
            const claim = await store.claim('w1', LEASE_SECONDS);
            expect(claim).toMatchObject({ id: continued.id });
            expect(claim!.turnContext).toContain('requires a typed result (result/v1)');
        });

        it('is carried by a retry, which is a request of its own', async () => {
            const parent = await finishWithSession('drive me');
            const required = await requiring(parent);
            const claim = await store.claim('w1', LEASE_SECONDS);
            await store.complete(required, claim!.leaseToken, { status: 'failed', exitCode: 1, output: 'no' });

            const retried = await store.createRetry(required, null);
            if (typeof retried === 'string') throw new Error(`createRetry refused: ${retried}`);

            expect(await expectedOf(retried.id)).toBe(REQUIRED);
            const [row] = await sql<
                { request_job_id: string | null }[]
            >`select request_job_id from job where id = ${retried.id}`;
            expect(row!.request_job_id).toBeNull();
        });
    });

    describe('a submitted result goes on with the conversation (205)', () => {
        const PAYLOAD = { summary: 'kept' };
        const OK = { status: 'succeeded', exitCode: 0, output: 'ok' } as const;
        /** A required-result task, claimed, that submitted under its claim (and reported a session when asked). */
        const submitted = async (withSession: boolean) => {
            const { id } = await mustCreate(
                store.create('check it', null, { repo: null, executor: null, expectedResult: 'result/v1' })
            );
            const first = await store.claim('w1', LEASE_SECONDS);
            if (withSession) await store.session(id, first!.leaseToken, randomUUID());
            await sql`
                insert into result_submission (org_id, job_id, claim_seq, schema, payload, size_bytes)
                values (${ORG}, ${id}, ${first!.claimSeq}, 'result/v1', ${sql.json(PAYLOAD)}, 20)`;
            return { id, first: first! };
        };
        const finalOf = async (id: string) =>
            (
                await sql<{ state: string; claim_seq: string; payload: { summary: string } | null }[]>`
                select state, claim_seq::text, payload from request_result where request_job_id = ${id}`
            )[0];
        const submissionClaims = async (id: string) =>
            (
                await sql<
                    { claim_seq: string }[]
                >`select claim_seq::text from result_submission where job_id = ${id} order by claim_seq`
            ).map((r) => r.claim_seq);

        it.each([
            ['a takeover that resumes the reported session', true],
            ['an adopted run that never reported a session', false],
        ])('is carried through %s, and a late write by the old claim stays refused', async (_name, withSession) => {
            const { id, first } = await submitted(withSession);
            await expireLease(sql, id);
            const second = await store.claim('w2', LEASE_SECONDS);
            expect(second!.claimSeq).toBeGreaterThan(first.claimSeq);
            expect(await submissionClaims(id)).toEqual([String(first.claimSeq), String(second!.claimSeq)]);

            await store.complete(id, second!.leaseToken, OK);
            expect(await finalOf(id)).toMatchObject({ state: 'submitted', payload: { summary: 'kept' } });
            expect((await finalOf(id))!.claim_seq).toBe(String(second!.claimSeq));
        });

        it('is carried through a hand-back that resumes the session, and a later submission still replaces it', async () => {
            const { id, first } = await submitted(true);
            await store.interrupt(id, first.leaseToken, { reason: 'stop', release: true });
            const second = await store.claim('w2', LEASE_SECONDS);
            expect(second).toMatchObject({ id, resumeSessionId: expect.any(String) });
            await sql`
                update result_submission set payload = '{"summary":"newer"}'::jsonb
                where job_id = ${id} and claim_seq = ${second!.claimSeq}`;
            await store.complete(id, second!.leaseToken, OK);
            expect(await finalOf(id)).toMatchObject({ state: 'submitted', payload: { summary: 'newer' } });
        });

        it('is not inherited by a claim that starts a new conversation', async () => {
            const { id } = await submitted(true);
            await spendInterruptionBudget(sql, id);
            await expireLease(sql, id);
            const second = await store.claim('w2', LEASE_SECONDS);
            expect(second).toMatchObject({ id, resumeSessionId: null });
            expect(await submissionClaims(id)).toHaveLength(1);

            await store.complete(id, second!.leaseToken, OK);
            expect(await finalOf(id)).toMatchObject({ state: 'contract_error', payload: null });
        });
    });

    // A stopped parent is a finished turn, not a dead end: the stop kept the session, so the
    // conversation continues from exactly where the user ended it.
    it('creates a follow-up on a task the user stopped', async () => {
        const { id } = await mustCreate(store.create('drive me', null, { repo: null, executor: null }));
        const claim = await store.claim('w1', LEASE_SECONDS);
        await store.session(id, claim!.leaseToken, SESSION);
        await store.stop(id, null);
        expect(await store.suspend(id, claim!.leaseToken)).toEqual({ result: 'ok', status: 'stopped' });
        expect((await store.get(id))?.status).toBe('stopped');

        const followUp = await mustFollowUp(id, 'pick up where I left you', null);

        expect(await store.get(followUp.id)).toMatchObject({ followUpTo: id, sessionId: SESSION });
    });

    // The thread keeps its tab AND its runner: the follow-up renders in the parent's repository
    // view and is bound to the executor that ran the task — the board copies it at insert, and
    // no body can retarget it (a conversation switching executors mid-thread is exactly the
    // cross-CLI resume nothing can do).
    it('inherits the parent repo and the parent executor', async () => {
        const parent = await finishWithSession('drive me', { repo: 'acme/web', executor: 'main' });

        const followUp = await mustFollowUp(parent, 'again, tighter', null);

        expect(await store.get(followUp.id)).toMatchObject({ repo: 'acme/web', executor: 'main' });
    });

    /*
     * The per-task worktree is keyed by the thread's ROOT job id, so every attempt
     * and every follow-up of one task lands in the same tree. The claim is where the board
     * tells the driver which thread it is handing out.
     */
    it('claims with the job itself as the thread root when it is not a follow-up', async () => {
        const { id } = await queue('echo hi');

        const claim = await store.claim('w1', LEASE_SECONDS);

        expect(claim?.rootJobId).toBe(id);
    });

    it('claims a follow-up — and a follow-up of a follow-up — with the thread root as the root', async () => {
        const root = await finishWithSession('drive me', { repo: 'acme/web', executor: null });
        const child = await mustFollowUp(root, 'adjust the tone', null);

        // Finish the child so the grandchild can attach to it.
        const childClaim = await store.claim('w1', LEASE_SECONDS);
        expect(childClaim?.id).toBe(child.id);
        await store.complete(child.id, childClaim!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        const grand = await mustFollowUp(child.id, 'again, tighter', null);

        // The child is finished too, so the grandchild is the only claimable row.
        const grandClaim = await store.claim('w2', LEASE_SECONDS);
        expect(grandClaim?.id).toBe(grand.id);
        // NOT the child's id and NOT the grandchild's own: the thread's root.
        expect(grandClaim?.rootJobId).toBe(root);
    });

    /*
     * The publisher closes the issue the TASK names, and the task is named by its first command:
     * a follow-up that publishes ("both OK") must still close the root's `/fix 122`.
     */
    it("claims with the thread root's command, the job's own when it is the root", async () => {
        const root = await finishWithSession('/fix 122', { repo: 'acme/web', executor: null });
        const child = await mustFollowUp(root, 'both OK', null);

        const claim = await store.claim('w1', LEASE_SECONDS);

        expect(claim?.id).toBe(child.id);
        expect(claim?.command).toBe('both OK');
        expect(claim?.rootCommand).toBe('/fix 122');

        const { id } = await queue('echo hi');
        await store.complete(child.id, claim!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        const own = await store.claim('w2', LEASE_SECONDS);
        expect(own?.id).toBe(id);
        expect(own?.rootCommand).toBe('echo hi');
    });

    // Only done or removed closes a task. Without a session on the parent — an opencode run, or a
    // claude-code run that died before its driver could report — the follow-up starts a fresh
    // session, and its claim carries a recap of the earlier turns ahead of the new command.
    it('accepts a follow-up on a run the board never saw a session for, delivering a recap', async () => {
        const { id } = await queue('fix the login bug');
        const claim = await store.claim('w1', LEASE_SECONDS);
        await store.complete(id, claim!.leaseToken, {
            status: 'failed',
            exitCode: 1,
            output: 'tail',
            summary: 'Found the bug in auth.ts',
        });

        const followUp = await mustFollowUp(id, 'try again', null);
        expect(await store.get(followUp.id)).toMatchObject({ command: 'try again', sessionId: null });

        const next = await store.claim('w1', LEASE_SECONDS);
        expect(next).toMatchObject({ id: followUp.id, resumeSessionId: null, followUp: true });
        expect(next!.command).toContain('fix the login bug');
        expect(next!.command).toContain('Found the bug in auth.ts');
        expect(next!.command.endsWith('try again')).toBe(true);
    });

    // A refused start reported its minted session before the spawn, then took it back: the agent
    // never ran, so there is no conversation to resume — the follow-up starts fresh.
    it('accepts a follow-up on a run whose reported session was cleared', async () => {
        const { id } = await queue('echo hi');
        const claim = await store.claim('w1', LEASE_SECONDS);
        await store.session(id, claim!.leaseToken, SESSION);
        await store.session(id, claim!.leaseToken, null);
        await store.complete(id, claim!.leaseToken, { status: 'failed', exitCode: null, output: 'refused' });

        const followUp = await mustFollowUp(id, 'again', null);
        expect(await store.get(followUp.id)).toMatchObject({ sessionId: null, followUpTo: id });
    });

    /**
     * The chain IS the conversation: the thread read returns the root and every adjustment,
     * oldest first, whichever member's id was asked — the UI keeps one task per conversation, so
     * a member deep in the thread must resolve to the same view.
     */
    it('reads the whole follow-up chain from any member of it', async () => {
        const parent = await finishWithSession('drive me');
        const first = await mustFollowUp(parent, 'first adjustment', null);
        const claim = await store.claim('w1', LEASE_SECONDS);
        await store.session(first.id, claim!.leaseToken, SESSION);
        await store.complete(first.id, claim!.leaseToken, { status: 'succeeded', exitCode: 0, output: null });
        const second = await mustFollowUp(first.id, 'second adjustment', null);

        for (const member of [parent, first.id, second.id]) {
            const chain = await store.thread(member);
            expect(chain?.map((task) => task.command)).toEqual(['drive me', 'first adjustment', 'second adjustment']);
        }

        // And the org guard holds: another org's store reads nothing of this conversation.
        expect(await otherOrgStore.thread(parent)).toBeNull();
        expect(await store.thread(ABSENT)).toBeNull();
    });

    /**
     * The thread's PR-review wait (036) is a property of the ROOT, and every member of the
     * conversation must read the same one — the task view renders whichever member it is looking
     * at. Open first, then terminal, exactly as the read model's own contract states.
     */
    it("carries the thread's PR-review wait on every member — open, then terminal, then none", async () => {
        const parent = await finishWithSession('drive me');
        const first = await mustFollowUp(parent, 'first adjustment', null);
        const prLifecycle = createPrLifecycleStore({ sql, orgId: ORG });

        for (const member of [parent, first.id]) {
            const chain = await store.thread(member);
            for (const job of chain!) {
                expect(job.waitReason).toBeNull();
                expect(job.waitingSince).toBeNull();
                expect(job.waitTerminalReason).toBeNull();
            }
        }

        await prLifecycle.enterWait({ root: parent, reason: 'review', repo: 'acme/widgets', prNumber: 7 });
        for (const member of [parent, first.id]) {
            const chain = await store.thread(member);
            for (const job of chain!) {
                expect(job.waitReason).toBe('review');
                expect(job.waitingSince).not.toBeNull();
                expect(job.waitTerminalReason).toBeNull();
            }
        }

        await prLifecycle.finishWait(parent, 'review', 'exhausted');
        for (const member of [parent, first.id]) {
            const chain = await store.thread(member);
            for (const job of chain!) {
                expect(job.waitReason).toBe('review');
                expect(job.waitTerminalReason).toBe('exhausted');
            }
        }
    });

    // The whole point: the worker gets the parent session back AND the new command to deliver
    // into it — restore and continue, not just restore.
    it('hands a follow-up claim the parent session and the command to deliver', async () => {
        const parent = await finishWithSession('drive me');
        const { id } = await mustFollowUp(parent, 'again', null);

        const claim = await store.claim('w1', LEASE_SECONDS);

        // Resuming carries the conversation itself, so the command goes out verbatim — no recap.
        expect(claim).toMatchObject({
            id,
            resumeSessionId: SESSION,
            followUp: true,
            ownSession: false,
            continuesInterrupted: false,
            command: 'again',
        });
    });

    // A STOPPED parent's follow-up claim carries the same pair: the stop kept the
    // session, and the follow-up is the restart-with-a-new-prompt — the claim resumes exactly
    // the conversation the user ended.
    it('hands a follow-up claim of a stopped task the parent session and the command to deliver', async () => {
        const { id: parent } = await mustCreate(store.create('drive me', null, { repo: null, executor: null }));
        const parked = await store.claim('w1', LEASE_SECONDS);
        await store.session(parent, parked!.leaseToken, SESSION);
        await store.stop(parent, null);
        expect(await store.suspend(parent, parked!.leaseToken)).toEqual({ result: 'ok', status: 'stopped' });

        const { id } = await mustFollowUp(parent, 'again', null);

        expect(await store.claim('w2', LEASE_SECONDS)).toMatchObject({ id, resumeSessionId: SESSION, followUp: true });
    });

    // A crashed follow-up attempt re-claims with the session kept and the command re-delivered:
    // the conversation survives the crash, and the adjustment still reaches the agent, behind the
    // note the driver frames because the claim says its run was interrupted.
    it('re-delivers the command when a follow-up attempt is reclaimed', async () => {
        const parent = await finishWithSession('drive me');
        const { id } = await mustFollowUp(parent, 'again', null);
        await store.claim('w1', LEASE_SECONDS);
        await expireLease(sql, id);

        const second = await store.claim('w2', LEASE_SECONDS);

        // The parent's session, inherited: its first attempt was delivered the bare command.
        expect(second).toMatchObject({
            id,
            attempts: 1,
            claimSeq: 2,
            resumeSessionId: SESSION,
            followUp: true,
            ownSession: false,
            continuesInterrupted: true,
            command: 'again',
        });
    });

    // A follow-up of a sessionless parent minted its own session, which a driver lost before the
    // CLI's first write leaves unwritten (`ownSession`); its first attempt was delivered the recap,
    // so the takeover is delivered that same text, never the bare command — exactly, so the runner
    // the first attempt launched keeps its mark (`COMMAND_MARK`) and is adopted.
    it('continues a sessionless follow-up in the session it minted, with the recap it was delivered', async () => {
        const { id: parent } = await queue('fix the login bug');
        const ran = await store.claim('w1', LEASE_SECONDS);
        await store.complete(parent, ran!.leaseToken, {
            status: 'failed',
            exitCode: 1,
            output: 'tail',
            summary: 'Found the bug in auth.ts',
        });
        const { id } = await mustFollowUp(parent, 'try again', null);
        const first = await store.claim('w1', LEASE_SECONDS);
        expect(first).toMatchObject({ id, resumeSessionId: null, followUp: true, ownSession: false });
        const minted = randomUUID();
        await store.session(id, first!.leaseToken, minted);
        await expireLease(sql, id);

        const takeover = await store.claim('w2', LEASE_SECONDS);

        expect(takeover).toMatchObject({
            id,
            attempts: 1,
            resumeSessionId: minted,
            followUp: true,
            ownSession: true,
            continuesInterrupted: true,
            command: first!.command,
        });
        expect(takeover!.command).toContain('Found the bug in auth.ts');
        expect(takeover!.command.endsWith('New instruction:\n\ntry again')).toBe(true);
    });

    // Past its interruption budget a follow-up's reclaim spends an attempt in a new session, and the
    // parent's conversation goes with it: the claim recaps the earlier turns ahead of the command.
    it('recaps the thread for a follow-up whose reclaim spent an attempt', async () => {
        const parent = await finishWithSession('drive me');
        const { id } = await mustFollowUp(parent, 'again', null);
        await store.claim('w1', LEASE_SECONDS);
        await spendInterruptionBudget(sql, id);
        await expireLease(sql, id);

        const second = await store.claim('w2', LEASE_SECONDS);

        expect(second).toMatchObject({
            id,
            attempts: 2,
            resumeSessionId: null,
            followUp: true,
            continuesInterrupted: false,
        });
        expect(second!.command).toContain('Turn 1 (succeeded): drive me\nResult: done');
        expect(second!.command.endsWith('New instruction:\n\nagain')).toBe(true);
    });

    // A root whose lease expired is recovered in its own session, and the follow-up
    // after it continues that same conversation.
    it('continues the session a recovered root resumed', async () => {
        const { id } = await mustCreate(store.create('drive me', null, { repo: null, executor: null }));
        const lost = await store.claim('w1', LEASE_SECONDS);
        await store.session(id, lost!.leaseToken, SESSION);
        await expireLease(sql, id);
        const recovered = await store.claim('w2', LEASE_SECONDS);
        expect(recovered).toMatchObject({ id, resumeSessionId: SESSION, followUp: false });
        await store.complete(id, recovered!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });

        const followUp = await mustFollowUp(id, 'again', null);
        expect(await store.get(followUp.id)).toMatchObject({ sessionId: SESSION });
        expect(await store.claim('w1', LEASE_SECONDS)).toMatchObject({
            id: followUp.id,
            resumeSessionId: SESSION,
            followUp: true,
        });
    });

    // The task is done when the user says so — a verdict no run can make and nobody can take back
    // by saying it twice.
    // The repeat half of "rinse and repeat": a follow-up is itself a finished task with a session
    // once its run ends, so the conversation chains — and it chains through the follow-up's OWN
    // session (whatever its run reported), never by reaching back to the root's.
    it('follows up on a follow-up, chaining the newest session', async () => {
        const parent = await finishWithSession('drive me');
        const first = await mustFollowUp(parent, 'first adjustment', null);
        const claim = await store.claim('w1', LEASE_SECONDS);
        await store.session(first.id, claim!.leaseToken, CHAIN);
        await store.complete(first.id, claim!.leaseToken, { status: 'succeeded', exitCode: 0, output: null });

        const second = await mustFollowUp(first.id, 'second adjustment', null);

        expect(await store.get(second.id)).toMatchObject({
            followUpTo: first.id,
            sessionId: CHAIN,
            status: 'queued',
        });
        // The served root: the grandchild wears the ROOT's id, not its immediate parent's, so any
        // member resolves to the whole conversation without a walk (022).
        expect((await store.get(second.id))?.rootJobId).toBe(parent);
        expect((await store.get(first.id))?.rootJobId).toBe(parent);
        expect((await store.get(parent))?.rootJobId).toBe(parent);
    });

    it('marks a finished task done and answers the same moment twice', async () => {
        const parent = await finishWithSession('echo hi');

        // Same moment twice: the second call finds the task already done and answers the stored
        // timestamp again, so the timestamps here are read off the same shape both times.
        const first = doneAt(await store.markDone(parent, null));
        const second = doneAt(await store.markDone(parent, null));

        expect(second).toBe(first);
        expect((await store.get(parent))?.doneAt).toBe(first);
    });

    it('refuses to mark a moving task done, and to mark an absent one', async () => {
        const { id: queued } = await queue('echo hi');

        expect(await store.markDone(queued, null)).toBe('conflict');
        expect(await store.markDone(ABSENT, null)).toBe('missing');
    });

    /**
     * Done is what frees the tree (revised): a thread that failed or finished keeps
     * its worktree until the user closes it. The done queues the reclaim itself when the thread
     * is already terminal; a thread still moving waits for its last completing verdict, which
     * finds the done in place (the case pinned in the done-ness describe below).
     */
    describe('done queues the worktree reclaim', () => {
        it('queues a reclaim for an already-terminal thread, addressed by the root', async () => {
            const root = await finishWithSession('drive me', { repo: 'acme/web', executor: null });
            const followUp = await mustFollowUp(root, 'first adjustment', null);
            const claim = await store.claim('w1', LEASE_SECONDS);
            expect(claim?.id).toBe(followUp.id);
            await store.complete(followUp.id, claim!.leaseToken, { status: 'succeeded', exitCode: 0, output: null });

            await store.markDone(followUp.id, null);

            const rows = await reclaimRows(root);
            expect(rows).toHaveLength(1);
            // The root row carries the labels the driver removes the tree by — the same fields
            // removeThread queues. No author here, so no workspace path.
            expect(rows[0]).toMatchObject({ repo: 'acme/web', workspace_path: null });
        });

        it('keeps the tree for a failed thread nobody closed', async () => {
            const { id } = await queue('drive me');
            const claim = await store.claim('w1', LEASE_SECONDS);
            await store.complete(id, claim!.leaseToken, { status: 'failed', exitCode: 1, output: 'boom' });

            expect(await reclaimRows(id)).toHaveLength(0);
        });

        // A stopped member is terminal for exactly the same machinery: done closes the thread and
        // frees the tree, with no special case for the user's own verdict.
        it('queues a reclaim for a thread whose member the user stopped', async () => {
            const root = await finishWithSession('drive me', { repo: 'acme/web', executor: null });
            const followUp = await mustFollowUp(root, 'first adjustment', null);
            const claim = await store.claim('w1', LEASE_SECONDS);
            expect(claim?.id).toBe(followUp.id);
            await store.session(followUp.id, claim!.leaseToken, SESSION);
            await store.stop(followUp.id, null);
            expect(await store.suspend(followUp.id, claim!.leaseToken)).toEqual({ result: 'ok', status: 'stopped' });

            await store.markDone(followUp.id, null);

            const rows = await reclaimRows(root);
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ repo: 'acme/web' });
        });

        it('keeps the tree when a follow-up is still queued, and the verdict reclaims it later', async () => {
            const root = await finishWithSession('drive me');
            await mustFollowUp(root, 'first adjustment', null);

            await store.markDone(root, null);

            // Not all terminal — the done queues nothing. The follow-up's completing attempt
            // finds the done and the terminality together (the done-ness describe pins that
            // answer), and the driver's verdict-time reclaim takes the tree there.
            expect(await reclaimRows(root)).toHaveLength(0);
        });

        it('does not queue a second reclaim when the thread is marked done again', async () => {
            const root = await finishWithSession('echo hi');

            await store.markDone(root, null);
            await store.markDone(root, null);

            expect(await reclaimRows(root)).toHaveLength(1);
        });
    });

    /**
     * Reopen is done's inverse: it clears the stamp every member carries and
     * withdraws a reclaim that has not run yet, so a task closed by mistake can be followed up
     * again. Once the tree is gone there is nothing for a follow-up to resume in, and the
     * `worktree_reclaimed_at` marker on the root is what says so — the queue row alone could not,
     * because ack DELETES the row and the verdict-time reclaim never queues one.
     */
    describe('reopen', () => {
        const reclaimedAt = (rootJobId: string) =>
            sql<{ worktree_reclaimed_at: Date | null }[]>`
                select worktree_reclaimed_at from job where org_id = ${ORG} and id = ${rootJobId}
            `;

        it('clears done_at and done_by on every member, and a second reopen answers not_done', async () => {
            const [closer] = await sql<{ id: string }[]>`
                insert into app_user (github_user_id, github_login) values (${randomGithubId()}, 'closer') returning id
            `;
            const root = await finishWithSession('drive me');
            const followUp = await mustFollowUp(root, 'first adjustment', null);
            const claim = await store.claim('w1', LEASE_SECONDS);
            expect(claim?.id).toBe(followUp.id);
            await store.complete(followUp.id, claim!.leaseToken, { status: 'succeeded', exitCode: 0, output: null });
            await store.markDone(followUp.id, closer!.id);

            expect(await store.reopen(root)).toEqual({ result: 'ok' });

            expect(await store.get(root)).toMatchObject({ doneAt: null, doneBy: null });
            expect(await store.get(followUp.id)).toMatchObject({ doneAt: null, doneBy: null });
            // Reopen is deliberately NOT idempotent: the second call names the state the first left.
            expect(await store.reopen(root)).toBe('not_done');
        });

        it('withdraws the queued reclaim row before the driver ever sees it', async () => {
            const root = await finishWithSession('drive me');
            await store.markDone(root, null);
            expect(await reclaimRows(root)).toHaveLength(1);

            expect(await store.reopen(root)).toEqual({ result: 'ok' });

            expect(await reclaimRows(root)).toHaveLength(0);
            expect(await store.claimReclaim('w1', LEASE_SECONDS)).toBeNull();
        });

        it('keeps the tree for a done thread that is still moving, and the follow-up works again', async () => {
            const root = await finishWithSession('drive me');
            await mustFollowUp(root, 'first adjustment', null);
            // Done on a moving thread queued nothing (the describe above pins that).
            await store.markDone(root, null);
            expect(await reclaimRows(root)).toHaveLength(0);

            expect(await store.reopen(root)).toEqual({ result: 'ok' });

            // The TASK_DONE refusal is gone: once the moving member settles, the conversation can
            // be followed up again.
            const moving = await store.claim('w1', LEASE_SECONDS);
            await store.complete(moving!.id, moving!.leaseToken, { status: 'succeeded', exitCode: 0, output: null });
            await mustFollowUp(root, 'second adjustment', null);
        });

        // The documented recovery (docs/jobs.md): a moving thread's early done cleared, the
        // member's verdict then finds no done anywhere — threadDone false, the tree stays for
        // the follow-up instead of being reclaimed by the verdict.
        it('lets the verdict keep the tree once a moving thread is reopened', async () => {
            const root = await finishWithSession('drive me');
            const followUp = await mustFollowUp(root, 'first adjustment', null);
            await store.markDone(root, null);

            expect(await store.reopen(root)).toEqual({ result: 'ok' });

            const claim = await store.claim('w1', LEASE_SECONDS);
            expect(claim?.id).toBe(followUp.id);
            expect(
                await store.complete(followUp.id, claim!.leaseToken, {
                    status: 'succeeded',
                    exitCode: 0,
                    output: null,
                })
            ).toEqual({ result: 'ok', threadDone: false, reclaimId: null });
        });

        it('refuses not_done for a thread nobody closed, and missing for an absent id', async () => {
            const id = await finishWithSession('echo hi');

            expect(await store.reopen(id)).toBe('not_done');
            expect(await store.reopen(ABSENT)).toBe('missing');
        });

        // An acquired reclaim may be mid-removal whether or not its lease is live — a kubernetes
        // reclaim group outlives its driver — so reopening over it would answer 200 for a tree
        // that may be coming down. Only the ack ends the refusal (marker set → reclaimed).
        it('refuses while any acquisition holds the row, live or expired, until the ack', async () => {
            const root = await finishWithSession('drive me');
            await store.markDone(root, null);
            const claim = await store.claimReclaim('w1', LEASE_SECONDS);
            expect(claim).not.toBeNull();

            expect(await store.reopen(root)).toBe('reclaiming');
            expect(await reclaimRows(root)).toHaveLength(1);
            expect((await store.get(root))?.doneAt).not.toBeNull();

            await sql`update task_reclaim set lease_expires_at = now() - interval '1 second'
                where org_id = ${ORG} and root_job_id = ${root}`;
            expect(await store.reopen(root)).toBe('reclaiming');
            expect(await reclaimRows(root)).toHaveLength(1);
            expect((await store.get(root))?.doneAt).not.toBeNull();

            expect(await store.ackReclaim(claim!.id, claim!.token)).toBe('ok');
            expect(await store.reopen(root)).toBe('reclaimed');
        });

        // Ack and reopen take the same per-root lock: whichever commits second sees the first.
        it.each([
            ['the ack first: reopen then answers reclaimed', 'ack'],
            ['the reopen first: it answers reclaiming and the ack waits it out', 'reopen'],
        ] as const)('serializes an ack and a reopen racing on one row — %s', async (_label, first) => {
            const root = await finishWithSession('drive me');
            await store.markDone(root, null);
            const claim = await store.claimReclaim('w1', LEASE_SECONDS);
            const holding = await sql.reserve();
            try {
                await holding`begin`;
                await holding`select pg_advisory_xact_lock(hashtextextended(${root}::text, 0))`;
                const settled: string[] = [];
                const track = <T>(name: string, p: Promise<T>) =>
                    p.then((value) => {
                        settled.push(name);
                        return value;
                    });
                const ack = first === 'ack' ? track('ack', store.ackReclaim(claim!.id, claim!.token)) : null;
                await new Promise((resolve) => setTimeout(resolve, 200));
                const reopen = track('reopen', store.reopen(root));
                await new Promise((resolve) => setTimeout(resolve, 200));
                const lateAck = first === 'reopen' ? track('ack', store.ackReclaim(claim!.id, claim!.token)) : null;
                await new Promise((resolve) => setTimeout(resolve, 200));
                expect(settled).toEqual([]);
                await holding`commit`;
                if (first === 'ack') {
                    expect(await ack).toBe('ok');
                    expect(await reopen).toBe('reclaimed');
                } else {
                    expect(await reopen).toBe('reclaiming');
                    expect(await lateAck).toBe('ok');
                    expect(settled).toEqual(['reopen', 'ack']);
                    expect(await store.reopen(root)).toBe('reclaimed');
                }
            } finally {
                holding.release();
            }
        });

        it('refuses reclaimed once the ack landed, and the marker sits on the root', async () => {
            const root = await finishWithSession('drive me');
            await store.markDone(root, null);
            const claim = await store.claimReclaim('w1', LEASE_SECONDS);
            expect(await store.ackReclaim(claim!.id, claim!.token)).toBe('ok');

            expect((await reclaimedAt(root))[0]?.worktree_reclaimed_at).not.toBeNull();
            expect(await store.reopen(root)).toBe('reclaimed');
        });

        it('refuses reclaiming during the verdict-time reclaim, and reclaimed once it is acked', async () => {
            const root = await finishWithSession('drive me');
            const followUp = await mustFollowUp(root, 'first adjustment', null);
            expect(await store.markDone(root, null)).toMatchObject({ status: 'succeeded' });

            // The thread's last completing verdict answers threadDone with a reclaim row claimed
            // by its worker; the marker follows the ack, not the verdict.
            const claim = await store.claim('w1', LEASE_SECONDS);
            expect(claim?.id).toBe(followUp.id);
            const verdict = await store.complete(followUp.id, claim!.leaseToken, {
                status: 'succeeded',
                exitCode: 0,
                output: null,
            });
            expect(verdict).toEqual({ result: 'ok', threadDone: true, reclaimId: expect.any(String) });

            expect(await store.reopen(root)).toBe('reclaiming');
            if (verdict.result !== 'ok' || !verdict.reclaimId) throw new Error('no reclaim was issued');
            expect(await store.ackReclaim(verdict.reclaimId, claim!.leaseToken)).toBe('ok');
            expect(await store.reopen(root)).toBe('reclaimed');
        });
    });

    /**
     * The verdict's answer to the driver's worktree reclaim (revised): whether the
     * thread is DONE — every member terminal AND the user's done on one of them — computed in
     * the same transaction as the verdict itself. A thread that merely finished keeps its tree;
     * this is the credential fix too — the driver used to read the answer off
     * `GET /api/jobs/:id/thread`, a route a worker token has no business on (docs/auth.md).
     */
    describe('the verdict carries the thread done-ness', () => {
        it('answers false for a terminal thread nobody closed', async () => {
            const { id } = await queue('echo hi');
            const claim = await store.claim('w1', LEASE_SECONDS);

            const result = await store.complete(id, claim!.leaseToken, {
                status: 'succeeded',
                exitCode: 0,
                output: null,
            });

            expect(result).toEqual({ result: 'ok', threadDone: false, reclaimId: null });
        });

        it('answers false while a follow-up is still queued, even with no done', async () => {
            const root = await finishWithSession('drive me');
            // Two adjustments on one parent: the shape the thread walk already contemplates.
            // No write path queues it — a follow-up refuses a busy thread — so the second
            // is crafted.
            const first = await mustFollowUp(root, 'first adjustment', null);
            const [second] = await sql<{ id: string }[]>`
                insert into job (org_id, command, parent_job_id, root_job_id)
                values (${ORG}, 'second adjustment', ${root}, ${root})
                returning id
            `;

            const firstClaim = await store.claim('w1', LEASE_SECONDS);
            expect(firstClaim?.id).toBe(first.id);
            const whileQueued = await store.complete(first.id, firstClaim!.leaseToken, {
                status: 'succeeded',
                exitCode: 0,
                output: null,
            });
            expect(whileQueued).toEqual({ result: 'ok', threadDone: false, reclaimId: null });

            const secondClaim = await store.claim('w2', LEASE_SECONDS);
            expect(secondClaim?.id).toBe(second!.id);
            const afterBoth = await store.complete(second!.id, secondClaim!.leaseToken, {
                status: 'succeeded',
                exitCode: 0,
                output: null,
            });
            // All terminal now, but nobody has closed the thread — the tree stays.
            expect(afterBoth).toEqual({ result: 'ok', threadDone: false, reclaimId: null });
        });

        it('answers true for a verdict that completes a thread the user already closed', async () => {
            // The done landed while a follow-up still moved — done on the root, thread not
            // terminal yet, so the queue insert at done skipped it and the completing attempt
            // is the one that finds done AND terminal together.
            const root = await finishWithSession('drive me');
            const followUp = await mustFollowUp(root, 'first adjustment', null);
            expect(await store.markDone(root, null)).toMatchObject({ status: 'succeeded' });

            const followUpClaim = await store.claim('w1', LEASE_SECONDS);
            expect(followUpClaim?.id).toBe(followUp.id);
            const result = await store.complete(followUp.id, followUpClaim!.leaseToken, {
                status: 'succeeded',
                exitCode: 0,
                output: null,
            });

            expect(result).toEqual({ result: 'ok', threadDone: true, reclaimId: expect.any(String) });
        });

        it('counts a dead member as terminal', async () => {
            const { id } = await queue('drive me');
            await sql`update job set max_attempts = 1 where id = ${id}`;
            const claim = await store.claim('w1', LEASE_SECONDS);
            // Reported before the job dies, or the follow-up would have nothing to continue.
            await store.session(id, claim!.leaseToken, SESSION);
            await spendInterruptionBudget(sql, id);
            await expireLease(sql, id);
            expect(await store.claim('w2', LEASE_SECONDS)).toBeNull();
            expect((await row(id))[0]?.status).toBe('dead');

            const followUp = await mustFollowUp(id, 'again', null);
            const followUpClaim = await store.claim('w3', LEASE_SECONDS);
            expect(followUpClaim?.id).toBe(followUp.id);
            const result = await store.complete(followUp.id, followUpClaim!.leaseToken, {
                status: 'succeeded',
                exitCode: 0,
                output: null,
            });

            // `dead` is the board giving up, not work continuing — but nobody closed the thread,
            // so the tree still waits for a done.
            expect(result).toEqual({ result: 'ok', threadDone: false, reclaimId: null });
        });
    });

    /*
     * One serialization contract, every writer that decides against the thread or the row: held
     * up while another transaction holds the lock, landing once it frees, deciding against the
     * newest committed version. The per-thread advisory lock is the one claim, remove, reopen
     * and done take — a follow-up's or retry's eligibility check and insert must be atomic with a
     * racing done on ANY member, and done itself must not land inside another member's decision
     * window. The row lock is what a racing markDone (on the parent) or claim (on a queued row
     * an edit targets) holds.
     */
    describe('blocks while another transaction holds the lock', () => {
        const finishSessionless = async (command: string): Promise<string> => {
            const { id } = await queue(command);
            const claim = await store.claim('w1', LEASE_SECONDS);
            await store.complete(id, claim!.leaseToken, { status: 'failed', exitCode: null, output: 'died' });
            return id;
        };

        it.each<{
            name: string;
            lock: 'thread' | 'row';
            arrange: () => Promise<string>;
            act: (id: string) => Promise<unknown>;
            /** A racing write committed in the lock holder's own transaction. */
            beforeCommit?: (tx: TransactionSql, id: string) => Promise<unknown>;
            landed: (result: unknown, id: string) => Promise<void>;
        }>([
            {
                name: 'a follow-up, on the parent row',
                lock: 'row',
                arrange: () => finishWithSession('drive me'),
                act: (id) => store.createFollowUp(id, 'again', null),
                // The held-up insert lands, and a done after it still works — the sequential
                // follow-up-then-done outcome the lock makes the only possible ordering.
                landed: async (result, id) => {
                    expect(result).toMatchObject({ id: expect.any(String) });
                    expect(await store.markDone(id, null)).toMatchObject({ status: 'succeeded' });
                },
            },
            {
                name: 'a follow-up, on the thread lock',
                lock: 'thread',
                arrange: () => finishWithSession('drive me'),
                act: (id) => store.createFollowUp(id, 'again', null),
                landed: async (result) => {
                    expect(result).toMatchObject({ id: expect.any(String) });
                },
            },
            {
                name: 'a retry, on the thread lock',
                lock: 'thread',
                arrange: () => finishSessionless('retry me'),
                act: (id) => store.createRetry(id, null),
                landed: async (result) => {
                    expect(result).toMatchObject({ id: expect.any(String) });
                },
            },
            {
                name: 'markDone, on the thread lock',
                lock: 'thread',
                arrange: () => finishWithSession('drive me'),
                act: (id) => store.markDone(id, null),
                landed: async (result) => {
                    expect(result).toMatchObject({ status: 'succeeded' });
                },
            },
            {
                name: 'reopen, on the thread lock, like remove — no check-then-clear window',
                lock: 'thread',
                arrange: async () => {
                    const root = await finishWithSession('drive me');
                    await store.markDone(root, null);
                    return root;
                },
                act: (id) => store.reopen(id),
                landed: async (result) => {
                    expect(result).toEqual({ result: 'ok' });
                },
            },
            {
                name: 'editCommand, on the row lock, landing when the row is unchanged',
                lock: 'row',
                arrange: async () => (await queue('echo hi')).id,
                act: (id) => store.editCommand(id, 'echo changed', null),
                landed: async (result) => {
                    expect(result).toEqual({ result: 'ok', command: 'echo changed' });
                },
            },
            {
                // The claim's shape, committed in the SAME transaction that held the lock the
                // edit waited on: running, with a live lease. The edit's UPDATE re-checks
                // `status = 'queued'` against this committed version — never a stale snapshot.
                name: 'editCommand, on the row lock, refusing not_queued when a claim commits first',
                lock: 'row',
                arrange: async () => (await queue('echo hi')).id,
                beforeCommit: (tx, id) => tx`update job set status = 'running', claimed_by = 'w1',
                    started_at = now(), lease_token = gen_random_uuid(),
                    lease_expires_at = now() + interval '5 minutes' where id = ${id}`,
                act: (id) => store.editCommand(id, 'echo changed', null),
                landed: async (result, id) => {
                    expect(result).toEqual({ result: 'not_queued', status: 'running' });
                    expect((await store.get(id))?.command).toBe('echo hi');
                },
            },
        ])('$name', async ({ lock, arrange, act, beforeCommit, landed }) => {
            const id = await arrange();
            const held = await holdLock(sql, lock, id, beforeCommit && ((tx) => beforeCommit(tx, id)));

            const pending = act(id);
            await expectStillLocked(pending);

            await held.release();
            await landed(await pending, id);
        });
    });
});

describe.skipIf(!enabled)('a tree at its spend limit — follow-ups', () => {
    const LIMIT = 1000;
    const limited = () =>
        jobStoreOf({ sql, orgId: ORG, orchestration: { maxDepth: 2, maxChildren: 10, maxTreeTokens: LIMIT } });
    const followUp = (
        s: JobSlices,
        child: string,
        claim: { jobId: string; claimSeq: number } | undefined,
        key?: string
    ) =>
        s.createFollowUp(
            child,
            'more',
            null,
            key ? { operation: 'follow-up', key, fingerprint: 'f' } : undefined,
            undefined,
            false,
            undefined,
            null,
            claim
        );

    it("a task's follow-up over the limit is refused, a person's is not", async () => {
        const s = limited();
        const { child, claim } = await finishedChildOfLiveCoordinator(sql, ORG, s, LIMIT);
        await expect(followUp(s, child, claim)).rejects.toMatchObject({
            name: 'OrchestrationLimitError',
            limit: 'tokens',
            max: LIMIT,
        });
        expect(await followUp(s, child, undefined)).toMatchObject({ id: expect.any(String) });
    });

    it('a follow-up under the limit goes through', async () => {
        const s = limited();
        const { child, claim } = await finishedChildOfLiveCoordinator(sql, ORG, s, LIMIT - 1);
        expect(await followUp(s, child, claim)).toMatchObject({ id: expect.any(String) });
    });

    it('a repeat answers the first run', async () => {
        const s = limited();
        const { child, claim } = await finishedChildOfLiveCoordinator(sql, ORG, s, LIMIT - 1);
        const first = (await followUp(s, child, claim, 'follow-key-1')) as { id: string };
        await sql`update task_token_usage set tokens = ${LIMIT} where org_id = ${ORG}`;
        expect(await followUp(s, child, claim, 'follow-key-1')).toMatchObject({ id: first.id, replayed: true });
    });
});

describe.skipIf(!enabled)('the run that asked (204)', () => {
    /** A finished task, and a running one that acts on it as a task caller. */
    async function scene() {
        const target = await store.create('target', null, { repo: null, executor: null });
        const first = await store.claim('w1', LEASE_SECONDS);
        await store.complete(first!.id, first!.leaseToken, { status: 'failed', exitCode: 1, output: 'no' });
        const caller = await store.create('caller', null, { repo: null, executor: null });
        const running = await store.claim('w2', LEASE_SECONDS);
        if (running?.id !== caller.id) throw new Error('the caller was not claimed');
        return { target: target.id, claim: { jobId: running.id, claimSeq: running.claimSeq } };
    }
    const askerOf = async (id: string) =>
        (
            await sql<
                { asked_by_job_id: string | null }[]
            >`select asked_by_job_id from job where org_id = ${ORG} and id = ${id}`
        )[0]!.asked_by_job_id;

    it('records the asker of a follow-up by a task, and none for a person’s', async () => {
        const { target, claim } = await scene();
        const byTask = await store.createFollowUp(
            target,
            'more',
            null,
            undefined,
            undefined,
            false,
            undefined,
            null,
            claim
        );
        expect(await askerOf((byTask as { id: string }).id)).toBe(claim.jobId);
        await sql`update job set status = 'stopped', finished_at = now() where org_id = ${ORG} and id = ${(byTask as { id: string }).id}`;
        const byPerson = await store.createFollowUp(target, 'more', null);
        expect(await askerOf((byPerson as { id: string }).id)).toBeNull();
    });
});
