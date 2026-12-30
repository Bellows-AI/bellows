import type { Sql } from 'postgres';
import { logger } from '../log.js';

/**
 * The leftovers of the final result of a request (205, docs/orchestration.md): a request at rest that no run settles again.
 * Its PR wait was cancelled, its last wake was dropped, or the trigger gave way to an error that passes, so nothing fires
 * the trigger that writes the row. The pass finds those requests from recorded state (a request a task asked for or that
 * requires a result, and any request that has a submission) and writes each row by the trigger's own rule
 * (`request_result_write`): a request that is not over is never a candidate, and one that is was written once, by whichever
 * replica got there first. Like the cascades of the loop it keeps to a time budget, takes the least recently tried first
 * and marks only what it tried (`job.result_tried_at`), a failed try included.
 */
export interface RequestResultStore {
    /** One pass: tries at most `max` requests that are over and have no row. A failed read throws and writes nothing. */
    finalizeLeftovers(max: number): Promise<{ written: number; failed: number }>;
}

/** Requests tried per pass; the rest waits for the next one. */
export const REQUESTS_PER_PASS = 50;
/** Requests read per page. */
export const REQUESTS_PER_PAGE = 20;
/** The time one pass spends on results; what is left keeps its place for the next pass. */
export const RESULT_PASS_BUDGET_MS = 10_000;
/** How far back a pass looks: older requests are not scanned, so a pass stays proportional to recent work. */
export const LEFTOVER_LOOKBACK_DAYS = 90;
/** The reason a row carries when the trigger could not write the answer: logged by the pass. */
const INTERNAL_REASON = 'internal';

export function createRequestResultStore({
    sql,
    orgId,
    ready,
    passBudgetMs = RESULT_PASS_BUDGET_MS,
    now = Date.now,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    /** The time one `finalizeLeftovers` works before it leaves the rest for the next pass. */
    passBudgetMs?: number;
    /** The clock the budget reads. */
    now?: () => number;
}): RequestResultStore {
    const log = logger('orchestration');

    /**
     * The requests that are over and have no row: the readiness is part of the filter, so a request that cannot be answered
     * now holds no place of one that can. The least recently tried first.
     */
    const left = (excluded: readonly string[], limit: number) => sql<{ id: string }[]>`
        with asked as (
            select r.id from job r
            where r.org_id = ${orgId} and r.created_at > now() - (${LEFTOVER_LOOKBACK_DAYS} * interval '1 day')
              and (r.request_parent_root_job_id is not null or r.expected_result is not null)
            union
            select coalesce(x.request_job_id, x.id) from result_submission s
            join job x on x.org_id = s.org_id and x.id = s.job_id
            where s.org_id = ${orgId} and s.updated_at > now() - (${LEFTOVER_LOOKBACK_DAYS} * interval '1 day')
        )
        select r.id from asked a
        join job r on r.org_id = ${orgId} and r.id = a.id
        where r.request_job_id is null and r.id <> all(${[...excluded]}::uuid[])
          and not exists (select 1 from request_result q where q.org_id = r.org_id and q.request_job_id = r.id)
          and request_result_producer(r.org_id, r.id) is not null
        order by r.result_tried_at nulls first, r.created_at, r.id
        limit ${limit}
    `;

    /** One request's row: marked when it is really tried, a failed try included, so one that keeps failing goes last. */
    async function tryOne(id: string): Promise<boolean | null> {
        try {
            await sql`update job set result_tried_at = clock_timestamp() where org_id = ${orgId} and id = ${id}`;
            const [wrote] = await sql<{ wrote: boolean }[]>`select request_result_write(${orgId}, ${id}) as wrote`;
            if (wrote?.wrote !== true) return false;
            const [row] = await sql<{ reason: string | null }[]>`
                select reason from request_result where org_id = ${orgId} and request_job_id = ${id}
            `;
            if (row?.reason === INTERNAL_REASON) {
                log.error({ orgId, requestJobId: id }, 'a request result was written without its answer');
            }
            return true;
        } catch (e) {
            log.error({ orgId, requestJobId: id, err: e }, 'a request result could not be written');
            return null;
        }
    }

    /** Tries the requests of one page until the budget is spent; false once it is, so the pass ends and keeps the rest. */
    async function tryPage(
        page: readonly { id: string }[],
        run: { tried: string[]; tally: { written: number; failed: number }; expired: () => boolean }
    ): Promise<boolean> {
        for (const { id } of page) {
            // The budget is spent: what is left keeps its place at the front of the next pass.
            if (run.expired()) return false;
            run.tried.push(id);
            const done = await tryOne(id);
            run.tally.written += done === true ? 1 : 0;
            run.tally.failed += done === null ? 1 : 0;
        }
        return true;
    }

    return {
        async finalizeLeftovers(max) {
            await ready;
            const deadline = now() + passBudgetMs;
            const run = { tried: [] as string[], tally: { written: 0, failed: 0 }, expired: () => now() >= deadline };
            while (run.tried.length < max && !run.expired()) {
                const page = await left(run.tried, Math.min(REQUESTS_PER_PAGE, max - run.tried.length));
                if (page.length === 0 || !(await tryPage(page, run))) break;
            }
            return run.tally;
        },
    };
}
