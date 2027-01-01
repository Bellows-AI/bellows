import type { TransactionSql } from 'postgres';
import type { JobStoreContext } from './job-store-context.js';
import { settleIfMergeClosed } from './job-store-merge.js';
import { isBarred } from './task-archive-fence.js';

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
export async function settleCoveredRun(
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
