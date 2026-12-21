/**
 * The start commit on the thread root (`190_job_start_revision.sql`): the driver reports it under the
 * attempt's lease right after the startup sync, and the first report of a root is the only one kept.
 */

import { lockRunningAttempt } from './job-store-rows.js';
import type { JobStoreContext } from './job-store-context.js';

/** The store half the start-revision route calls; `JobStore` extends it. */
export interface StartRevisionStore {
    /**
     * Records `head` and `base` on the root row under the attempt's lease. `ok` is a write; `kept` is a row that
     * is not a thread root, or a root that already holds a recording (nothing changed).
     */
    recordStartRevision(
        id: string,
        leaseToken: string,
        revisions: { head: string; base: string }
    ): Promise<{ result: 'ok' | 'kept' | 'lost' | 'missing' }>;
}

/** The start-revision slice of the store. */
export function startRevisionMethods(ctx: JobStoreContext): StartRevisionStore {
    const { sql, orgId } = ctx;
    return {
        async recordStartRevision(id, leaseToken, { head, base }) {
            return sql.begin(async (tx) => {
                const row = await lockRunningAttempt(tx, orgId, id, leaseToken);
                if ('result' in row) return row;
                const written = await tx`
                    update job set start_revision = ${head}, base_revision = ${base}
                    where org_id = ${orgId} and id = ${id} and root_job_id = id and review_of is null
                      and start_revision is null and base_revision is null
                    returning id
                `;
                return { result: written.length > 0 ? ('ok' as const) : ('kept' as const) };
            });
        },
    };
}
