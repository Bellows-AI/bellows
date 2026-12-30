import type { TransactionSql } from 'postgres';
import { isCancelledContinuation } from '../workflows/workflow-blocks/runtime.js';
import type { JobStoreContext } from './job-store-context.js';
import { settleIfMergeClosed } from './job-store-merge.js';
import { isBarred } from './task-archive-fence.js';

/**
 * The cancellation fence: a block-wait continuation the wake sweep just made
 * claimable, whose wait was cancelled (PR close, task stop/remove) after the wake committed but
 * before this claim reached it, is settled here rather than handed out — PR-close/thread-stop
 * cancellation must win the race against a wake. Every other candidate (a workflow-less job, a
 * plain agent node, a still-open continuation) pays one indexed lookup keyed off nothing but this
 * row's own id. True when the row was settled and the claim must move to the next candidate.
 */
export async function settleCancelledContinuation(
    ctx: JobStoreContext,
    tx: TransactionSql,
    row: { id: string; workflow_node: string | null },
    rootJobId: string
): Promise<boolean> {
    const { orgId } = ctx;
    if (row.workflow_node === null || !(await isCancelledContinuation(tx, orgId, row.id))) return false;
    await tx`
        update job set status = 'stopped', finished_at = now(),
                       lease_token = null, lease_expires_at = now(),
                       -- The claim update above already burned an attempt and banked a
                       -- segment for a run that never actually launched — handed back,
                       -- the same "a settle here is not a failed try" rule stop/suspend
                       -- already follow for a park.
                       attempts = greatest(attempts - 1, 0)
        where org_id = ${orgId} and id = ${row.id}
    `;
    // The settled continuation may have been a merge-closed thread's last moving member (issue
    // #390) — the shared conditional settle, on the already-held lock.
    await settleIfMergeClosed(ctx, rootJobId, tx);
    return true;
}

/**
 * The stop fence at the claim (`task_stop`, 200): a row a stop above covers, or whose thread an archive above asks to
 * archive (`archiveAsked`), is settled `stopped` here and never handed
 * out, a queued one and an expired one a takeover would adopt alike. Asked under the row's lock and before the
 * execution is recorded, so a follow-up whose transaction began before the stop and committed after the cascade had
 * looked is caught too. The attempt is handed back: a settle here is not a failed try. A read that fails throws, and
 * the claim rolls back to be tried again. True when the row was settled and the claim must move to the next candidate.
 *
 * The roots above are NOT held until the claim commits, on purpose: every claim would then lock the roots of its
 * coordinator, and the children of one busy coordinator would wait for each other. It is not needed. A claim that read
 * "not stopped" and commits just after the stop is the same as one that came just before it: the run is covered, the
 * fence stays open until no covered run is left, and the cascade stops it while it runs (pinned by
 * `server/test-db/job-store.caller-claim.test.ts`).
 */
async function settleCoveredRun(
    ctx: JobStoreContext,
    tx: TransactionSql,
    row: { id: string },
    rootJobId: string
): Promise<boolean> {
    const { orgId } = ctx;
    if (!(await isBarred(tx, orgId, row.id))) return false;
    await tx`
        update job set status = 'stopped', finished_at = now(), cancel_requested_at = null,
                       lease_token = null, lease_expires_at = now(),
                       attempts = greatest(attempts - 1, 0)
        where org_id = ${orgId} and id = ${row.id}
    `;
    await settleIfMergeClosed(ctx, rootJobId, tx);
    return true;
}

/** Both fences a claim honours under the row's lock: a cancelled continuation and a run a stop above covers. */
export async function settleFencedRun(
    ctx: JobStoreContext,
    tx: TransactionSql,
    row: { id: string; workflow_node: string | null },
    rootJobId: string
): Promise<boolean> {
    return (
        (await settleCancelledContinuation(ctx, tx, row, rootJobId)) ||
        (await settleCoveredRun(ctx, tx, row, rootJobId))
    );
}
