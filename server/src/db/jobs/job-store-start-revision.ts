/**
 * The start commit on the thread root (`190_job_start_revision.sql`): the driver reports it under the
 * attempt's lease right after the startup sync, and the first report of a root is the only one kept.
 */

import type { TransactionSql } from 'postgres';
import { lockThreadRootInTx } from '../connection-bindings.js';
import { beginRetrying } from './caller-claim.js';
import { threadAccess } from './job-store-read-only.js';
import { lockRunningAttempt, tryLockRunningAttempt } from './job-store-rows.js';
import type { JobStoreContext } from './job-store-context.js';

/** `startRevision` is the commit the root holds after the call, on a read-only thread only. */
export type StartRevisionResult =
    | { result: 'ok' | 'kept'; startRevision?: string }
    | { result: 'lost' | 'missing'; startRevision?: undefined };

/** The store half the start-revision route calls; `JobStore` extends it. */
export interface StartRevisionStore {
    /**
     * Records `head` and `base` on the root row under the attempt's lease. `ok` is a write; `kept` is a row that
     * is not a thread root, or a root that already holds a recording (nothing changed). On a read-only thread any row
     * records on its root (`recordOnThread`).
     */
    recordStartRevision(
        id: string,
        leaseToken: string,
        revisions: { head: string; base: string }
    ): Promise<StartRevisionResult>;
}

/**
 * The read-only half: ANY row of the thread may record, because the run before it may have been lost before it did, and
 * the answer names the commit the root holds afterwards, so a driver whose write or answer was lost learns the one every
 * run of the thread uses. The root lock comes before the attempt's row, in the order the thread writers take them, and the
 * attempt is only tried (`nowait`): the whole transaction is run again while it is busy.
 */
async function recordOnThread(
    tx: TransactionSql,
    orgId: string,
    attempt: { id: string; leaseToken: string; rootJobId: string },
    { head, base }: { head: string; base: string }
): Promise<StartRevisionResult> {
    if (!(await lockThreadRootInTx(tx, orgId, attempt.rootJobId))) return { result: 'missing' };
    // `nowait`, inside `beginRetrying`: a verdict takes the attempt's row and then waits for the root held here.
    const row = await tryLockRunningAttempt(tx, orgId, attempt.id, attempt.leaseToken);
    if ('result' in row) return row;
    const written = await tx`
        update job set start_revision = ${head}, base_revision = ${base}
        where org_id = ${orgId} and id = ${attempt.rootJobId} and start_revision is null
        returning id
    `;
    if (written.length > 0) return { result: 'ok', startRevision: head };
    const [root] = await tx<{ start_revision: string | null }[]>`
        select start_revision from job where org_id = ${orgId} and id = ${attempt.rootJobId}
    `;
    if (!root?.start_revision) throw new Error('the start commit of the thread could not be read back');
    return { result: 'kept', startRevision: root.start_revision };
}

/** The start-revision slice of the store. */
export function startRevisionMethods(ctx: JobStoreContext): StartRevisionStore {
    const { sql, orgId } = ctx;
    return {
        async recordStartRevision(id, leaseToken, { head, base }) {
            return beginRetrying(sql, async (tx) => {
                const [thread] = await tx<{ root_job_id: string }[]>`
                    select root_job_id from job where org_id = ${orgId} and id = ${id}
                `;
                if (!thread) return { result: 'missing' };
                if ((await threadAccess(tx, orgId, thread.root_job_id)) !== 'write') {
                    return recordOnThread(tx, orgId, { id, leaseToken, rootJobId: thread.root_job_id }, { head, base });
                }
                const row = await lockRunningAttempt(tx, orgId, id, leaseToken);
                if ('result' in row) return row;
                const written = await tx`
                    update job set start_revision = ${head}, base_revision = ${base}
                    where org_id = ${orgId} and id = ${id} and root_job_id = id and review_of is null
                      and start_revision is null and base_revision is null
                    returning id
                `;
                return { result: written.length > 0 ? 'ok' : 'kept' };
            });
        },
    };
}
