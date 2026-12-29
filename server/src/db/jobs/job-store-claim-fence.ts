import type { TransactionSql } from 'postgres';
import { isCancelledContinuation } from '../workflows/workflow-blocks/runtime.js';
import type { JobStoreContext } from './job-store-context.js';
import { settleIfMergeClosed } from './job-store-merge.js';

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
