import type { Sql } from 'postgres';
import { logger } from '../log.js';

/**
 * The leftovers of the final result of a request (205, docs/orchestration.md): a request at rest that no run settles again.
 * Its PR wait was cancelled, or its last wake was dropped, so the trigger that writes the row never fires. The pass finds
 * those requests from recorded state and writes each row by the trigger's own rule (`request_result_write`): a request
 * that is not over is never a candidate, and one that is was written once, by whichever replica got there first.
 */
export interface RequestResultStore {
    /** One pass: finalizes at most `max` requests that are over and have no row. A failed read throws and writes nothing. */
    finalizeLeftovers(max: number): Promise<{ written: number; failed: number }>;
}

/** Requests written per pass; the rest waits for the next one. */
export const REQUESTS_PER_PASS = 50;
/** How far back a pass looks: older requests are not scanned, so a pass stays proportional to recent work. */
export const LEFTOVER_LOOKBACK_DAYS = 90;
/** The reason a row carries when the trigger could not write the answer: logged by the pass. */
const INTERNAL_REASON = 'internal';

export function createRequestResultStore({
    sql,
    orgId,
    ready,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
}): RequestResultStore {
    const log = logger('orchestration');
    return {
        async finalizeLeftovers(max) {
            await ready;
            // The readiness is part of the filter, so a request that cannot be answered now holds no place of one that can.
            const candidates = await sql<{ id: string }[]>`
                select r.id from job r
                where r.org_id = ${orgId}
                  and (r.request_parent_root_job_id is not null or r.expected_result is not null)
                  and r.created_at > now() - (${LEFTOVER_LOOKBACK_DAYS} * interval '1 day')
                  and not exists (
                      select 1 from request_result q where q.org_id = r.org_id and q.request_job_id = r.id
                  )
                  and request_result_producer(r.org_id, r.id) is not null
                order by r.created_at, r.id
                limit ${max}
            `;
            const tally = { written: 0, failed: 0 };
            for (const { id } of candidates) {
                try {
                    const [wrote] = await sql<
                        { wrote: boolean }[]
                    >`select request_result_write(${orgId}, ${id}) as wrote`;
                    if (wrote?.wrote !== true) continue;
                    tally.written += 1;
                    const [row] = await sql<{ reason: string | null }[]>`
                        select reason from request_result where org_id = ${orgId} and request_job_id = ${id}
                    `;
                    if (row?.reason === INTERNAL_REASON) {
                        log.error({ orgId, requestJobId: id }, 'a request result was written without its answer');
                    }
                } catch (e) {
                    tally.failed += 1;
                    log.error({ orgId, requestJobId: id, err: e }, 'a request result could not be written');
                }
            }
            return tally;
        },
    };
}
