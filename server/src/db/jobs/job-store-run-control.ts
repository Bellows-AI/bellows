/**
 * What stops or parks a run: stop, suspend and the interruption a lost or blocked lease records.
 */

import { onTarget, type TaskClaim } from './caller-claim.js';
import type { JobActionStore, StopBelowStore } from './job-store-action-types.js';
import type { Fragment, TransactionSql } from 'postgres';
import { stopReviewsOf, stopRows } from './job-store-rows.js';
import { isReadOnlyRow } from './job-store-read-only.js';
import { keyRejectionTarget, markBudgetExhausted, markKeyRejected } from './job-store-key-rejected.js';
import { interruptionsSpent, releaseOpen } from './job-store-interruption-budget.js';
import { settleIfMergeClosed } from './job-store-merge.js';
import { fingerprintOf, missedSettle, recordReceipt, settleReplayOf, type SettleKey } from './job-store-receipts.js';
import { commitStagedForStop } from './job-store-conclusions.js';
import { stagedFingerprint } from './job-store-staged.js';
import type { JobStatus, SuspendResult } from './job-store-job-types.js';
import type { JobStore } from './job-store-types.js';
import type { JobStoreContext } from './job-store-context.js';
import { recordLaunchOutcome } from './job-store-provenance.js';
import { createTally, type InterruptionCause } from './job-store-outcome-tally.js';
import { cancelWaitsInTx, hasPendingWait } from '../task-wait-store.js';
import { terminalFragment } from './job-store-sql-fragments.js';

/**
 * The stop fence of a thread root (`task_stop`, 200): a later stop of the same root moves it forward and reopens its
 * cascade. `clock_timestamp()`, read after the locks are held, not `now()`, the transaction's start.
 */
export async function recordStopFence(
    tx: TransactionSql,
    fence: { orgId: string; rootJobId: string; stoppedBy: string | null }
): Promise<void> {
    const { orgId, rootJobId, stoppedBy } = fence;
    await tx`
        insert into task_stop (org_id, root_job_id, stopped_at, stopped_by)
        values (${orgId}, ${rootJobId}, clock_timestamp(), ${stoppedBy})
        on conflict (org_id, root_job_id) do update set
            stopped_at = clock_timestamp(), stopped_by = excluded.stopped_by,
            revision = task_stop.revision + 1, cascaded_at = null
    `;
}

export type StopJobResult = Awaited<ReturnType<JobStore['stop']>>;

export async function stopJob(
    ctx: JobStoreContext,
    id: string,
    stoppedBy: string | null,
    callerClaim?: TaskClaim
): Promise<StopJobResult> {
    return stopRun(ctx, id, stoppedBy, { callerClaim, below: false });
}

/**
 * The stop the cascade (`orchestration/stop-cascade.ts`) applies to a run below a stopped task: the body of `stopJob`
 * with no fence of its own, so the staged verdicts, reviews, PR waits and merge closure stay the same, and a run that
 * already carries a stop request is left alone, so two replicas stop one run once.
 */
export function stopBelowJob(ctx: JobStoreContext, id: string, stoppedBy: string | null): Promise<StopJobResult> {
    return stopRun(ctx, id, stoppedBy, { callerClaim: undefined, below: true });
}

type StoppedRow = { id: string; status: JobStatus; cancel_requested_at: Date | null; root_job_id: string };

/**
 * What a stop does to the durable waits (210), in the transaction that stops. A run the stop changed ends the waits of its
 * thread, whether it settled now or was only asked to stop (a live lease parks later, and nothing may start after it
 * parks), and a stop that is not below another writes the fence. A stop that changed no row may still reach a coordinator
 * that only waits (`stopWaitingThread`), whose pseudo-row it answers.
 */
async function endWaitsOfStop(
    tx: TransactionSql,
    input: { orgId: string; id: string; stoppedBy: string | null; below: boolean; stopped: StoppedRow | undefined }
): Promise<StoppedRow | null> {
    const { orgId, id, stoppedBy, below, stopped } = input;
    if (stopped) {
        await cancelWaitsInTx(tx, { orgId, rootId: stopped.root_job_id, reason: 'stopped' });
        // The fence is written under the locks above, in the transaction that stops the run, and only when it did.
        if (!below) await recordStopFence(tx, { orgId, rootJobId: stopped.root_job_id, stoppedBy });
        return null;
    }
    return below ? null : stopWaitingThread(tx, { orgId, id, stoppedBy });
}

/**
 * A coordinator whose runs have all ended and that has a pending wait is waiting, not finished: a Stop on it cancels the
 * waits, writes the stop fence as for a running one (the cascade then reaches the tasks below) and answers `stopped`.
 * Without it nobody could stop the tree, since a stop of a finished task is a conflict. Only when no run of the thread is
 * unfinished, and read after `commitStagedForStop`, which may just have ended a run that registered a wait.
 */
async function stopWaitingThread(
    tx: TransactionSql,
    { orgId, id, stoppedBy }: { orgId: string; id: string; stoppedBy: string | null }
): Promise<{ id: string; status: JobStatus; cancel_requested_at: Date | null; root_job_id: string } | null> {
    const [named] = await tx<{ root_job_id: string; status: JobStatus; unfinished: boolean }[]>`
        select j.root_job_id, j.status, exists (
            select 1 from job m
            where m.org_id = j.org_id and m.root_job_id = j.root_job_id and not ${terminalFragment(tx, 'm.status')}
        ) as unfinished
        from job j where j.org_id = ${orgId} and j.id = ${id}
    `;
    if (!named || typeof named.unfinished !== 'boolean' || named.unfinished) return null;
    if (!(await hasPendingWait(tx, orgId, named.root_job_id))) return null;
    await cancelWaitsInTx(tx, { orgId, rootId: named.root_job_id, reason: 'stopped' });
    await recordStopFence(tx, { orgId, rootJobId: named.root_job_id, stoppedBy });
    return { id, status: named.status, cancel_requested_at: null, root_job_id: named.root_job_id };
}

async function stopRun(
    ctx: JobStoreContext,
    id: string,
    stoppedBy: string | null,
    { callerClaim, below }: { callerClaim: TaskClaim | undefined; below: boolean }
): Promise<StopJobResult> {
    const { sql, orgId, wallTick, prs } = ctx;
    // One statement decides the outcome by the status it sees. A QUEUED row never started,
    // so it is settled `stopped` here: the turn is over, and the session it keeps is what
    // the follow-up continues. A RUNNING
    // row whose lease is still live is stamped `cancel_requested_at` and left running:
    // the request travels on the heartbeat the worker already sends, and the settle that
    // honours it (suspend under the stamp) clears it. A RUNNING row whose lease has
    // ALREADY expired is settled `stopped` here instead: nobody holds the
    // lease, so a stamp would wait for a heartbeat nobody will send — and a previous
    // holder that is still beating loses the row on its next beat (`lost`, the kill
    // order) exactly as a reclaim delivers it. The settle lands like the suspend park
    // does: finished_at stamped, the last segment banked, the attempt handed back — a
    // stop is a park, not a failed try — and the session kept for the follow-up.
    // coalesce keeps the FIRST request, which is what makes /stop idempotent rather than
    // a rewrite of when it was asked. stopped_by coalesces beside it unconditionally —
    // every status this UPDATE touches is a stoppable one, so this caller acted, and the
    // first asker is the actor that survives. Under the row's lock, an expired attempt that staged its
    // conclusion is committed first, its Stop stamped with it: the verdict stands, and
    // the row the statement then finds terminal answers the conflict below with the committed status.
    // A try rolled back on a busy row has recorded outcomes of its own: each try gets a tally, and only the one that
    // committed is reported.
    const { rows, tally } = await onTarget(sql, { orgId, id, claim: callerClaim, holdTarget: true }, async (tx) => {
        const tally = createTally();
        await commitStagedForStop(ctx, tx, { id, stoppedBy }, tally);
        const where = below ? tx`id = ${id} and cancel_requested_at is null` : tx`id = ${id}`;
        const stopped = await stopRows(tx, { orgId, wallTick, stoppedBy, where });
        const settledNow = stopped[0] !== undefined && stopped[0].cancel_requested_at === null;
        // A settled stop ends the thread's turn: its PR waits have nothing left to fold for. Cancelled here, in the
        // transaction that stops, with the thread's root held: a follow-up that lands after the commit opens a wait
        // of its own, which a cancel made after the commit would take with it.
        if (stopped[0] && settledNow && prs) await prs.cancelWaitsForRoot(stopped[0].root_job_id, 'task stopped', tx);
        const waiting = await endWaitsOfStop(tx, { orgId, id, stoppedBy, below, stopped: stopped[0] });
        if (waiting) {
            // The thread only waited: its pull request wait would start the stopped task again at a review event.
            if (prs) await prs.cancelWaitsForRoot(waiting.root_job_id, 'task stopped', tx);
            return { rows: [waiting], tally };
        }
        return { rows: stopped, tally };
    });
    tally.report(ctx.metrics);
    const row = rows[0];
    if (!row) {
        // Nothing settled or moving — a task that already ended has no turn to stop, and
        // the status rides the refusal so the route can say which.
        const [other] = await sql<{ status: JobStatus }[]>`
            select status from job where org_id = ${orgId} and id = ${id}
        `;
        return other ? { result: 'conflict', status: other.status } : 'missing';
    }
    // The caller's reviews go with it: a Stop reaches every separate run it started.
    await stopReviewsOf(sql, { orgId, wallTick, stoppedBy }, [id]);
    if (row.cancel_requested_at === null) {
        // A merge-marked thread whose last moving member just stopped is closed by that stop:
        // done stamp, reclaim — the shared conditional settle, a no-op on any
        // thread the closure never marked.
        await settleIfMergeClosed(ctx, row.root_job_id);
    }
    return row.cancel_requested_at !== null
        ? { result: 'requested', cancelRequestedAt: row.cancel_requested_at.toISOString() }
        : { result: 'stopped' };
}

export async function suspendJob(
    ctx: JobStoreContext,
    id: string,
    leaseToken: string
): ReturnType<JobStore['suspend']> {
    const { sql, orgId, wallTick } = ctx;
    // One update: the parking IS the user's stop landing (the stamp the heartbeat
    // delivered). The row settles `stopped` — terminal, `finished_at` stamped, the session
    // kept for the follow-up that continues the turn. The lease expires, exactly as insert
    // does it: the row is not claimable, so this changes nothing while it sits — and then
    // it is the difference between the next poll acting on the row and it waiting out the
    // lease the dying worker held. The command is in the transcript now
    // (command_delivered_at), the stamp clears — the stop has happened — and the attempt is
    // handed back: a park is not a failed try, so it must never exhaust max_attempts. The park and
    // its settle receipt commit together, so a replay after a lost answer gets it.
    const key: SettleKey = { orgId, jobId: id, leaseToken, operation: 'suspend', fingerprint: fingerprintOf(null) };
    return sql.begin(async (tx) => {
        if ((await stagedFingerprint(tx, key)) !== null) return { result: 'conflict' };
        const rows = await tx<{ id: string; status: JobStatus; root_job_id: string }[]>`
            update job set
                status           = 'stopped',
                finished_at      = now(),
                -- The park ends the segment the attempt was running: the container was doing
                -- real work up to now, and the time after this statement banks nothing.
                wall_clock_ms    = ${wallTick},
                lease_token      = null,
                -- Expired on the way in, exactly as insert does it.
                lease_expires_at = now(),
                -- The command is in the transcript now, and this is the moment that becomes
                -- true: the claim reads this column to keep a resumed follow-up from
                -- re-delivering it (see claim). coalesce, so parking twice stamps once.
                command_delivered_at = coalesce(command_delivered_at, now()),
                -- Parking IS the deferred stop landing (the flag was set by the user's /stop
                -- and delivered by the heartbeat): cleared now, or the settled row would keep
                -- answering a request that already happened.
                cancel_requested_at = null,
                -- Hands back the attempt the claim took.
                attempts         = greatest(attempts - 1, 0)
            where org_id = ${orgId} and id = ${id}
              and status = 'running' and lease_token = ${leaseToken}
            returning id, status, root_job_id
        `;
        if (rows[0]) {
            // The park settles a moving row; a merge-marked thread whose last moving member just
            // parked is closed by it — the shared conditional settle.
            await settleIfMergeClosed(ctx, rows[0].root_job_id, tx);
            const answer = { result: 'ok', status: rows[0].status } as const;
            await recordReceipt(tx, key, answer);
            return answer;
        }
        return missedSettle<SuspendResult>(tx, key);
    });
}

/**
 * How long a blocked hand-back defers the next claim: the claim could not start because a
 * leftover of an earlier claim is still terminating, so an immediate re-claim would only meet it again.
 * A deferred one waits alike, for the remote or the board that did not answer for a read-only run's commit.
 */
export const BLOCKED_RETRY_SECONDS = 60;

/**
 * What the third consecutive dockerd loss on adds to its reason: refunded twice in a row, a daemon that keeps
 * dying under the gates is the task's environment, so from then on the loss spends an attempt and the
 * ordinary interruption budget. Consecutive means the row's last two entries are dockerd losses; any other
 * interruption between them starts the count again.
 */
export const REPEATED_DAEMON_LOSS_NOTE =
    ' — the third consecutive dockerd loss: it spends an attempt and the interruption budget';

/** The interruption the next claim records for an attempt whose lease expired. */
export const LEASE_EXPIRED_REASON = 'the lease expired: its driver went silent';

export async function interruptJob(
    ctx: JobStoreContext,
    id: string,
    leaseToken: string,
    {
        reason,
        release,
        claimSeq = null,
        refused = false,
        blocked = false,
        deferred = false,
        requirement = false,
        nodeLoss = false,
        daemonLoss = false,
        orgSuspended = false,
        providerKeyRejected,
        providerBudgetExhausted,
    }: Parameters<JobStore['interrupt']>[2]
): ReturnType<JobStore['interrupt']> {
    const { sql, orgId, wallTick } = ctx;
    // A provider refusal is attributed alike whichever it is, a rejected key or a used-up budget (a body sends one).
    const refusal = providerKeyRejected ?? providerBudgetExhausted;
    const refusalFlag = providerKeyRejected ? 'providerKeyRejected' : 'providerBudgetExhausted';
    // One lease-guarded update, an agent ran: the segment banks to the
    // wall clock and `started_at` clears, so the next claim banks nothing twice. `release` false is
    // an adoption: an attempt this claim superseded was the one interrupted (`claimSeq` names it),
    // and this one keeps its lease. A Stop already stamped wins over a release, as over a suspend.
    // An attempt already recorded (handed over, or expired and recorded by the claim that took it
    // over, then adopted) is one disruption: refunded once.
    const entryOf = (keyRejected: boolean, waits: boolean) =>
        sql.json({
            reason,
            at: new Date().toISOString(),
            ...(keyRejected ? { [refusalFlag]: true } : {}),
            ...(blocked ? { blocked: true } : {}),
            ...(waits ? { deferred: true } : {}),
            ...(requirement ? { requirement: true } : {}),
            ...(nodeLoss ? { nodeLoss: true } : {}),
            ...(daemonLoss ? { daemonLoss: true } : {}),
            ...(orgSuspended ? { orgSuspended: true } : {}),
            refunded: true,
        });
    // A dockerd loss after two in a row is recorded as an ordinary interruption, unrefunded (`REPEATED_DAEMON_LOSS_NOTE`).
    const repeated = sql`(${release && daemonLoss} and coalesce(interruptions -> -1 ->> 'daemonLoss' = 'true'
        and interruptions -> -2 ->> 'daemonLoss' = 'true', false))`;
    const recordedEntryOf = (keyRejected: boolean, waits: boolean) => {
        const entry = entryOf(keyRejected, waits);
        return sql`case when ${repeated} then (${entry}::jsonb - 'nodeLoss') || jsonb_build_object(
        'refunded', false, 'reason', ${reason + REPEATED_DAEMON_LOSS_NOTE}::text) else ${entry}::jsonb end`;
    };
    // Blocked, requirement and org-suspended releases spend no budget, so each is accepted past a spent one; a node
    // loss spends only its own bound, accepted past a spent poison budget (see `releaseOpen`) — a repeated dockerd
    // loss excepted. A key-rejected hand-back is budget-free like a requirement wait: the held queue, not the budget,
    // bounds it (`keyRejectionTarget`).
    const openOf = (keyRejected: boolean) =>
        sql`case when ${repeated} then not ${interruptionsSpent(sql)}
        else ${releaseOpen(sql, { release, blocked, requirement: requirement || keyRejected, nodeLoss, orgSuspended })} end`;
    const recorded = sql`interruptions @> jsonb_build_array(
        jsonb_build_object('claimSeq', coalesce(${claimSeq}::bigint, claim_seq))
    )`;
    // A release concludes the attempt, so it records a settle receipt in the same transaction (issue
    // #821); an adoption keeps the lease, and the `recorded` check above is its idempotence.
    const key: SettleKey = {
        orgId,
        jobId: id,
        leaseToken,
        operation: 'interrupt',
        fingerprint: fingerprintOf({
            reason,
            release,
            claimSeq,
            blocked,
            ...(deferred ? { deferred } : {}),
            requirement,
            nodeLoss,
            daemonLoss,
            ...(orgSuspended ? { orgSuspended } : {}),
            ...(providerKeyRejected ? { providerKeyRejected: providerKeyRejected.message } : {}),
            ...(providerBudgetExhausted ? { providerBudgetExhausted: providerBudgetExhausted.message } : {}),
        }),
    };
    const tally = createTally();
    const outcome = await sql.begin(async (tx): ReturnType<JobStore['interrupt']> => {
        const rejection = await keyRejectionTarget(tx, {
            orgId,
            jobId: id,
            release,
            rejection: refusal,
        });
        const keyRejected = rejection.attributed;
        const open = openOf(keyRejected);
        // Only a read-only run waits for its commit; of any other the flag says nothing, and the release is an ordinary one.
        const waits = release && deferred && (await isReadOnlyRow(tx, orgId, id));
        const recordedEntry = recordedEntryOf(keyRejected, waits);
        const cause = interruptionCause({
            release,
            nodeLoss,
            daemonLoss,
            blocked,
            requirement,
            orgSuspended,
            refused,
            keyRejected,
            budgetExhausted: providerBudgetExhausted !== undefined,
        });
        // A staged conclusion is the attempt's outcome: nothing hands it back instead.
        if (release && (await stagedFingerprint(tx, key)) !== null) return { result: 'conflict' };
        await recordInterruptLaunch(tx, { orgId, id, leaseToken }, { release, refused, claimSeq, open }, recorded);
        const rows = await tx<{ status: JobStatus; root_job_id: string; refunded: boolean }[]>`
            update job set
                status           = case when not ${release} then status
                                        when cancel_requested_at is null then 'queued' else 'stopped' end,
                finished_at      = case when ${release} and cancel_requested_at is not null then now() else finished_at end,
                wall_clock_ms    = case when ${release} then ${wallTick} else wall_clock_ms end,
                started_at       = case when ${release} then null else started_at end,
                -- A hand-back remembers the lease it clears (160): the runner may still present it.
                superseded_lease_tokens = case when ${release} then superseded_lease_tokens || lease_token
                                               else superseded_lease_tokens end,
                lease_token      = case when ${release} then null else lease_token end,
                lease_expires_at = case when ${release} then now() else lease_expires_at end,
                claim_deferred_until = case when ${(release && blocked) || waits}
                    then now() + make_interval(secs => ${BLOCKED_RETRY_SECONDS}::int) else claim_deferred_until end,
                cancel_requested_at = case when ${release} then null else cancel_requested_at end,
                attempts         = case when ${repeated} then attempts else greatest(attempts - 1, 0) end,
                interruptions    = interruptions || jsonb_build_array(
                    ${recordedEntry} || jsonb_build_object('claimSeq', coalesce(${claimSeq}::bigint, claim_seq))
                )
            where org_id = ${orgId} and id = ${id}
              and status = 'running' and lease_token = ${leaseToken}
              and ${open}
              and not ${recorded}
            returning status, root_job_id, (interruptions -> -1 ->> 'refunded')::boolean as refunded
        `;
        const row = rows[0];
        if (row) {
            tally.interrupted(cause, row.refunded);
            if (row.status === 'stopped') await settleIfMergeClosed(ctx, row.root_job_id, tx);
            await settleHandBack(tx, { orgId, id, handedBack: release && requirement });
            await markKeyRejected(tx, { orgId, connectionId: rejection.connectionId, rejection: providerKeyRejected });
            await markBudgetExhausted(tx, {
                orgId,
                connectionId: rejection.connectionId,
                exhaustion: providerBudgetExhausted,
            });
            const answer = { result: 'ok', status: row.status } as const;
            if (release) await recordReceipt(tx, key, answer);
            return answer;
        }
        return missedInterrupt(tx, key, recorded);
    });
    tally.report(ctx.metrics);
    return outcome;
}

/** What an interrupt records, in the counter's vocabulary: an adoption first, then the narrowest flag the release carried. */
function interruptionCause(flags: {
    release: boolean;
    nodeLoss: boolean;
    daemonLoss: boolean;
    blocked: boolean;
    requirement: boolean;
    orgSuspended: boolean;
    refused: boolean;
    keyRejected: boolean;
    budgetExhausted: boolean;
}): InterruptionCause {
    if (!flags.release) return 'adopted';
    // A dockerd loss is sent beside `nodeLoss`: the narrower flag names it.
    if (flags.daemonLoss) return 'daemon_loss';
    if (flags.nodeLoss) return 'node_loss';
    if (flags.blocked) return 'blocked';
    if (flags.requirement) return 'requirement';
    if (flags.keyRejected) return flags.budgetExhausted ? 'budget_exhausted' : 'key_rejected';
    if (flags.orgSuspended) return 'org_suspended';
    if (flags.refused) return 'refused';
    return 'handback';
}

/**
 * The requirement hand-back happened: what the asking run owed is paid. An outcome told to the claim that was just
 * handed back was never acted on by its agent, so it is told again to the claim that continues the session.
 */
async function settleHandBack(
    tx: TransactionSql,
    { orgId, id, handedBack }: { orgId: string; id: string; handedBack: boolean }
): Promise<void> {
    if (!handedBack) return;
    await tx`
        update job_integration_requirement q
        set hand_back_pending = false,
            delivered_claim_seq = case when q.delivered_claim_seq = j.claim_seq then null else q.delivered_claim_seq end
        from job j
        where j.org_id = ${orgId} and j.id = ${id}
          and q.org_id = ${orgId} and q.source = 'runtime' and q.asked_job_id = ${id}
          and (q.hand_back_pending or q.delivered_claim_seq = j.claim_seq)
    `;
}

/**
 * The launch outcome an interruption proves, decided on the row the interruption's
 * update changes, locked here. A release is recorded only under the update's own conditions (a
 * spent budget or a replay records nothing); an adoption link is a fact of the adopting claim
 * whether or not the expiry already recorded the interruption, and set once.
 */
async function recordInterruptLaunch(
    tx: TransactionSql,
    at: { orgId: string; id: string; leaseToken: string },
    {
        release,
        refused,
        claimSeq,
        open,
    }: { release: boolean; refused: boolean; claimSeq: number | null; open: Fragment },
    recorded: Fragment
): Promise<void> {
    if (!refused && release) return;
    const { orgId, id, leaseToken } = at;
    const guard = release ? tx`and ${open} and not ${recorded}` : tx``;
    const [held] = await tx<{ claim_seq: string }[]>`
        select claim_seq from job
        where org_id = ${orgId} and id = ${id} and status = 'running' and lease_token = ${leaseToken} ${guard}
        for update
    `;
    if (!held) return;
    const claim = { orgId, jobId: id, claimSeq: held.claim_seq };
    if (release) await recordLaunchOutcome(tx, claim, { refused: true });
    else if (claimSeq !== null) await recordLaunchOutcome(tx, claim, { adopts: claimSeq });
}

/**
 * An interrupt whose update missed: a released one replayed answers its receipt; an
 * adoption already recorded answers ok again, without a second refund; otherwise the lease is
 * lost, the job gone, or the budget spent.
 */
async function missedInterrupt(
    tx: TransactionSql,
    key: SettleKey,
    recorded: Fragment
): ReturnType<JobStore['interrupt']> {
    const replayed = await settleReplayOf<SuspendResult>(tx, key);
    if (replayed) return replayed;
    const [held] = await tx<{ held: boolean; recorded: boolean; status: JobStatus }[]>`
        select status = 'running' and lease_token = ${key.leaseToken} as held, ${recorded} as recorded, status
        from job where org_id = ${key.orgId} and id = ${key.jobId}
    `;
    if (!held) return { result: 'missing' };
    if (!held.held) return { result: 'lost' };
    return held.recorded ? { result: 'ok', status: held.status } : { result: 'exhausted' };
}

/** The run-control slice of the store: stop, suspend, interrupt. */
export function runControlMethods(
    ctx: JobStoreContext
): Pick<JobActionStore, 'stop' | 'suspend' | 'interrupt'> & StopBelowStore {
    return {
        async stop(id, stoppedBy, callerClaim) {
            return stopJob(ctx, id, stoppedBy, callerClaim);
        },

        async stopBelow(id, stoppedBy) {
            return stopBelowJob(ctx, id, stoppedBy);
        },

        async interrupt(id, leaseToken, interruption) {
            return interruptJob(ctx, id, leaseToken, interruption);
        },

        async suspend(id, leaseToken) {
            return suspendJob(ctx, id, leaseToken);
        },
    };
}
