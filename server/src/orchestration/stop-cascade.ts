import type { Sql } from 'postgres';
import { coveredRun } from '../db/jobs/task-stop-fence.js';
import { logger } from '../log.js';

/**
 * The stop cascade (docs/orchestration.md): for every fence of `task_stop` (200) with work left, stops each unfinished
 * run below the stopped thread, at any depth, and its reviews; then closes the fence. Safe on every replica: each run
 * is stopped in a transaction of its own that re-reads the row under its lock, so two passes stop it once.
 */
export interface StopCascadeStore {
    /** One pass over the least recently tried open fences of the organization. */
    run(): Promise<{ stopped: number; closed: number; open: number }>;
    /** The fence of the thread the run belongs to alone: what a stop request works on, the rest left to the loop. */
    runFor(runId: string): Promise<{ stopped: number; closed: number; open: number }>;
}

/** Fences worked per pass, runs read per page, and pages per fence per pass; what is left waits for the next pass. */
export const FENCES_PER_PASS = 25;
export const RUNS_PER_PAGE = 50;
export const PAGES_PER_FENCE = 20;
/** The time one pass of the loop spends on stop fences; what is left stays open for the next pass. */
export const STOP_PASS_BUDGET_MS = 10_000;

interface Fence {
    root_job_id: string;
    stopped_at: Date;
    stopped_by: string | null;
    revision: string;
}

export function createStopCascadeStore({
    sql,
    orgId,
    ready,
    stopBelow,
    fencesPerPass = FENCES_PER_PASS,
    passBudgetMs = STOP_PASS_BUDGET_MS,
    now = Date.now,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    /** One run's stop, without a fence of its own (`JobActionStore.stopBelow`). */
    stopBelow: (id: string, stoppedBy: string | null) => Promise<unknown>;
    /** Fences worked per pass; the default is `FENCES_PER_PASS`. */
    fencesPerPass?: number;
    /** The time one `run()` works before it leaves the rest for the next pass; the default is `STOP_PASS_BUDGET_MS`. */
    passBudgetMs?: number;
    /** The clock the budget reads. */
    now?: () => number;
}): StopCascadeStore {
    const log = logger('orchestration');

    /** The unfinished runs the fence covers that carry no stop request, and the reviews of every run it covers. */
    const left = (fence: Fence, excluded: readonly string[], limit: number) => sql<{ id: string }[]>`
        select j.id from job j
        where j.org_id = ${orgId} and j.status in ('queued', 'running') and j.cancel_requested_at is null
          and j.id <> all(${[...excluded]}::uuid[])
          and (
              (j.review_of is null and ${coveredRun(sql, 'j', { root: fence.root_job_id })})
              or (j.review_of is not null and exists (
                  select 1 from job t
                  where t.org_id = j.org_id and t.id = j.review_of
                    and (${coveredRun(sql, 't', { root: fence.root_job_id })}
                         or (t.root_job_id = ${fence.root_job_id} and t.created_at <= ${fence.stopped_at}))
              ))
          )
        order by j.created_at, j.id
        limit ${limit}
    `;

    /** Stops one run; false, logged, when it was not stopped. */
    async function stopOne(fence: Fence, id: string): Promise<boolean> {
        try {
            await stopBelow(id, fence.stopped_by);
            return true;
        } catch (e) {
            log.error({ orgId, runId: id, err: e }, 'stop cascade: a run below a stopped task was not stopped');
            return false;
        }
    }

    /** Stops the runs of one page until the budget is spent; the ids stopped and the ids whose stop failed. */
    async function stopPage(fence: Fence, runs: readonly { id: string }[], expired: () => boolean) {
        const done = { stopped: 0, failed: [] as string[] };
        for (const { id } of runs) {
            if (expired()) break;
            if (await stopOne(fence, id)) done.stopped += 1;
            else done.failed.push(id);
        }
        return done;
    }

    /** Stops the runs the fence covers, a page at a time; the ids whose stop failed. */
    async function stopRuns(fence: Fence, expired: () => boolean): Promise<{ stopped: number; failed: string[] }> {
        let stopped = 0;
        const failed: string[] = [];
        for (let page = 0; page < PAGES_PER_FENCE && !expired(); page += 1) {
            const runs = await left(fence, failed, RUNS_PER_PAGE);
            if (runs.length === 0) break;
            const done = await stopPage(fence, runs, expired);
            stopped += done.stopped;
            failed.push(...done.failed);
        }
        return { stopped, failed };
    }

    /** Closes the fence when a fresh read finds nothing left and no newer stop moved its revision meanwhile. */
    async function close(fence: Fence): Promise<boolean> {
        if ((await left(fence, [], 1)).length > 0) return false;
        const closed = await sql`
            update task_stop set cascaded_at = clock_timestamp()
            where org_id = ${orgId} and root_job_id = ${fence.root_job_id}
              and revision = ${fence.revision}::bigint and cascaded_at is null
            returning root_job_id
        `;
        return closed.length > 0;
    }

    async function work(fence: Fence, expired: () => boolean): Promise<{ stopped: number; closed: boolean }> {
        const { stopped, failed } = await stopRuns(fence, expired);
        return { stopped, closed: failed.length === 0 && (await close(fence)) };
    }

    /** Works each fence of the list, one failing never holding back the others. */
    async function workAll(fences: readonly Fence[], expired: () => boolean = () => false) {
        const tally = { stopped: 0, closed: 0, open: 0 };
        for (const fence of fences) {
            if (expired()) {
                // The budget is spent: the fence stays open and is NOT marked tried, so it keeps its place at the
                // front of the next pass while what was really tried goes behind it.
                tally.open += 1;
                continue;
            }
            try {
                // Marked when it is really tried, a failed try included: a fence that keeps failing goes last.
                await sql`
                    update task_stop set tried_at = clock_timestamp()
                    where org_id = ${orgId} and root_job_id = ${fence.root_job_id}
                `;
                const done = await work(fence, expired);
                tally.stopped += done.stopped;
                if (done.closed) tally.closed += 1;
                else tally.open += 1;
            } catch (e) {
                // A read that failed stops nothing and leaves the fence open: a later pass asks again.
                tally.open += 1;
                log.error({ orgId, root: fence.root_job_id, err: e }, 'stop cascade: a fence was not worked');
            }
        }
        return tally;
    }

    return {
        async run() {
            await ready;
            // The least recently tried first, in the order of the selection; `workAll` marks each as it is tried.
            const fences = await sql<Fence[]>`
                select root_job_id, stopped_at, stopped_by, revision::text as revision from task_stop
                where org_id = ${orgId} and cascaded_at is null
                order by tried_at nulls first, stopped_at, root_job_id
                limit ${fencesPerPass}
            `;
            const deadline = now() + passBudgetMs;
            return workAll(fences, () => now() >= deadline);
        },

        async runFor(runId) {
            await ready;
            const fences = await sql<Fence[]>`
                select root_job_id, stopped_at, stopped_by, revision::text as revision from task_stop
                where org_id = ${orgId} and cascaded_at is null
                  and root_job_id = (select root_job_id from job where org_id = ${orgId} and id = ${runId})
            `;
            return workAll(fences);
        },
    };
}
