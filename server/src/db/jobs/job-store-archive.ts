import type { TransactionSql } from 'postgres';
import { lockThreadRootInTx } from '../connection-bindings.js';
import { beginRetrying, holdRootsAbove } from './caller-claim.js';
import { archiveAsk, type ArchiveAsked } from './task-archive-fence.js';
import { stopReviewsOf, stopRows } from './job-store-rows.js';
import { recordStopFence } from './job-store-run-control.js';
import type { JobStoreContext } from './job-store-context.js';

/** The writes of an archive and an unarchive under the thread's root row and lock (docs/orchestration.md). */

/**
 * The body of an archive, for a caller holding the thread's root row and lock. `from` null is a person's archive of
 * this thread: it records the act that the cascade carries to the tasks below, and the stop fence, always (also when
 * nothing ran: a finished coordinator still has tasks below to stop). A task that was taken along and is archived by a
 * person now becomes theirs; a repeat records nothing. `from` set is the cascade's: the thread is archived because
 * the archive of that root asked it, with no act of its own, and a thread that is archived already only follows the
 * act (`archive_settled_at`) and keeps whatever archived it.
 *
 * The thread's live rows are locked `nowait` before they are stopped, so a settle holding its row and waiting for the
 * root fails this transaction instead of deadlocking with it (`beginRetrying`).
 */
export async function archiveLockedThreadInTx(
    tx: TransactionSql,
    ctx: Pick<JobStoreContext, 'orgId' | 'wallTick' | 'prs'>,
    rootJobId: string,
    { archivedBy, from }: { archivedBy: string | null; from: string | null }
): Promise<void> {
    const { orgId, wallTick, prs } = ctx;
    await tx`
        select id from job
        where org_id = ${orgId} and status in ('queued', 'running')
          and (root_job_id = ${rootJobId}
               or review_of in (select id from job where org_id = ${orgId} and root_job_id = ${rootJobId}))
        order by id for update nowait
    `;
    // Stop again under the lock every writer of this thread takes: a follow-up or retry that committed after the stop
    // phase of a person's archive must not survive the stamp as a queued row the driver would claim.
    const stop = { orgId, wallTick, stoppedBy: archivedBy };
    const stopped = await stopRows(tx, { ...stop, where: tx`root_job_id = ${rootJobId} and review_of is null` });
    await stopReviewsOf(
        tx,
        stop,
        stopped.map((row) => row.id)
    );
    const [root] = await tx<{ archived_at: Date | null; archived_from: string | null }[]>`
        select archived_at, archived_from from job where org_id = ${orgId} and id = ${rootJobId}
    `;
    if (!root) throw new Error('the root of a locked thread could not be read');
    const archived = root.archived_at !== null;
    const takenAlong = archived && root.archived_from !== null;
    if (archived && (from !== null || !takenAlong)) {
        // A repeat of a person's archive records nothing; an archive from above meeting an archived thread follows it.
        if (from !== null) {
            await tx`update job set archive_settled_at = clock_timestamp() where org_id = ${orgId} and id = ${rootJobId}`;
        }
    } else {
        await tx`
            update job set archived_at = coalesce(archived_at, now()),
                           archived_by = case when ${takenAlong} then ${archivedBy}::uuid
                                              else coalesce(archived_by, ${archivedBy}::uuid) end
            where org_id = ${orgId} and root_job_id = ${rootJobId}
        `;
        await tx`
            update job set archived_from = ${from}, archive_settled_at = clock_timestamp()
            where org_id = ${orgId} and id = ${rootJobId}
        `;
        if (from === null) {
            await recordArchiveAct(tx, { orgId, rootJobId, archived: true, actedBy: archivedBy });
            await recordStopFence(tx, { orgId, rootJobId, stoppedBy: archivedBy });
        }
    }
    if (prs) await prs.cancelWaitsForRoot(rootJobId, 'task archived', tx);
}

/**
 * The act of a person on a thread root (`task_archive`, 207): a later act on the same root moves it forward and
 * reopens its cascade. `clock_timestamp()`, read after the locks are held, not `now()`, the transaction's start.
 */
export async function recordArchiveAct(
    tx: TransactionSql,
    act: { orgId: string; rootJobId: string; archived: boolean; actedBy: string | null }
): Promise<void> {
    const { orgId, rootJobId, archived, actedBy } = act;
    await tx`
        insert into task_archive (org_id, root_job_id, archived, acted_at, acted_by)
        values (${orgId}, ${rootJobId}, ${archived}, clock_timestamp(), ${actedBy})
        on conflict (org_id, root_job_id) do update set
            archived = excluded.archived, acted_at = clock_timestamp(), acted_by = excluded.acted_by,
            revision = task_archive.revision + 1, cascaded_at = null
    `;
}

/** The unarchive of a thread whose root row and lock the caller holds: the stamp goes, the thread follows the act. */
export async function unarchiveLockedThreadInTx(tx: TransactionSql, orgId: string, rootJobId: string): Promise<void> {
    await tx`
        update job set archived_at = null, archived_by = null
        where org_id = ${orgId} and root_job_id = ${rootJobId}
    `;
    await tx`
        update job set archived_from = null, archive_settled_at = clock_timestamp()
        where org_id = ${orgId} and id = ${rootJobId}
    `;
}

/** What `followArchiveAbove` did: `gone` is a thread that is being deleted or no longer exists. */
export type ArchiveFollowed = ArchiveAsked | 'gone';

/**
 * The archive cascade's step on one thread (`orchestration/archive-cascade.ts`): in one transaction, the thread's root
 * row and lock, then every root above `for share nowait` (an archive or unarchive above that is written and not
 * committed is a busy root, retried, and is never skipped for good by the time `archive_settled_at` moves past it),
 * then the question `archiveAsk` in a statement of its own, and only then the write. So a late archive does not undo a
 * person's unarchive of this thread, nor the other way round. `archive` stops what still runs and keeps whatever
 * archived the thread already (`archiveLockedThreadInTx`); `unarchive` brings back a thread that was taken along.
 * A read that could not be confirmed throws and changes nothing.
 */
export function followArchiveAbove(
    ctx: Pick<JobStoreContext, 'sql' | 'orgId' | 'wallTick' | 'prs'>,
    rootJobId: string
): Promise<ArchiveFollowed> {
    const { sql, orgId } = ctx;
    return beginRetrying(sql, async (tx) => {
        if (!(await lockThreadRootInTx(tx, orgId, rootJobId))) return 'gone';
        await holdRootsAbove(tx, orgId, rootJobId);
        const ask = await archiveAsk(tx, orgId, rootJobId);
        if (ask.asked === 'archive') {
            await archiveLockedThreadInTx(tx, ctx, rootJobId, { archivedBy: ask.by, from: ask.root });
        } else if (ask.asked === 'unarchive') {
            await unarchiveLockedThreadInTx(tx, orgId, rootJobId);
        }
        return ask.asked;
    });
}
