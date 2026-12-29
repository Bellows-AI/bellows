import type { Sql } from 'postgres';
import { coveredRun } from '../db/jobs/task-stop-fence.js';
import { logger } from '../log.js';

/**
 * The stop cascade (docs/orchestration.md): for every fence of `task_stop` (200) with work left, stops each unfinished
 * run below the stopped thread, at any depth, and its reviews; then closes the fence. Safe on every replica: each run
 * is stopped in a transaction of its own that re-reads the row under its lock, so two passes stop it once.
 */
export interface StopCascadeStore {
    run(): Promise<{ stopped: number; closed: number; open: number }>;
}

/** Fences worked per pass, runs read per page, and pages per fence per pass; what is left waits for the next pass. */
export const FENCES_PER_PASS = 25;
export const RUNS_PER_PAGE = 50;
export const PAGES_PER_FENCE = 20;
const CANCELLED_REASON = 'task stopped';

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
    cancelWaits,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    /** One run's stop, without a fence of its own (`JobActionStore.stopBelow`). */
    stopBelow: (id: string, stoppedBy: string | null) => Promise<unknown>;
    /** Cancels a thread's open PR waits (`PrLifecycleStore.cancelWaitsForRoot`). */
    cancelWaits: (root: string, reason: string, stoppedBy: string | null) => Promise<unknown>;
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

    /** Threads with an open PR wait whose newest run a stop covers. */
    const waitsLeft = (fence: Fence, limit: number) => sql<{ root_job_id: string }[]>`
        select w.root_job_id from workflow_wait w
        join lateral (
            select n.org_id, n.id, n.root_job_id, n.created_at from job n
            where n.org_id = w.org_id and n.root_job_id = w.root_job_id and n.review_of is null
            order by n.created_at desc, n.id desc limit 1
        ) newest on true
        where w.org_id = ${orgId} and w.completed_at is null and w.cancelled_at is null
          and ${coveredRun(sql, 'newest', { root: fence.root_job_id })}
        limit ${limit}
    `;

    /** Stops the runs the fence covers, a page at a time; the ids whose stop failed. */
    async function stopRuns(fence: Fence): Promise<{ stopped: number; failed: string[] }> {
        let stopped = 0;
        const failed: string[] = [];
        for (let page = 0; page < PAGES_PER_FENCE; page += 1) {
            const runs = await left(fence, failed, RUNS_PER_PAGE);
            if (runs.length === 0) break;
            for (const { id } of runs) {
                try {
                    await stopBelow(id, fence.stopped_by);
                    stopped += 1;
                } catch (e) {
                    failed.push(id);
                    log.error({ orgId, runId: id, err: e }, 'stop cascade: a run below a stopped task was not stopped');
                }
            }
        }
        return { stopped, failed };
    }

    /** Cancels the open PR waits of the covered threads; false when one could not be cancelled. */
    async function cancelOpenWaits(fence: Fence): Promise<boolean> {
        let cancelled = true;
        for (const { root_job_id: root } of await waitsLeft(fence, RUNS_PER_PAGE)) {
            try {
                await cancelWaits(root, CANCELLED_REASON, fence.stopped_by);
            } catch (e) {
                cancelled = false;
                log.error({ orgId, root, err: e }, 'stop cascade: a PR wait below a stopped task was not cancelled');
            }
        }
        return cancelled;
    }

    /** Closes the fence when a fresh read finds nothing left and no newer stop moved its revision meanwhile. */
    async function close(fence: Fence): Promise<boolean> {
        if ((await left(fence, [], 1)).length > 0 || (await waitsLeft(fence, 1)).length > 0) return false;
        const closed = await sql`
            update task_stop set cascaded_at = clock_timestamp()
            where org_id = ${orgId} and root_job_id = ${fence.root_job_id}
              and revision = ${fence.revision}::bigint and cascaded_at is null
            returning root_job_id
        `;
        return closed.length > 0;
    }

    async function work(fence: Fence): Promise<{ stopped: number; closed: boolean }> {
        const { stopped, failed } = await stopRuns(fence);
        const cancelled = await cancelOpenWaits(fence);
        return { stopped, closed: failed.length === 0 && cancelled && (await close(fence)) };
    }

    return {
        async run() {
            await ready;
            const fences = await sql<Fence[]>`
                select root_job_id, stopped_at, stopped_by, revision::text as revision from task_stop
                where org_id = ${orgId} and cascaded_at is null
                order by stopped_at, root_job_id
                limit ${FENCES_PER_PASS}
            `;
            const tally = { stopped: 0, closed: 0, open: 0 };
            for (const fence of fences) {
                try {
                    const done = await work(fence);
                    tally.stopped += done.stopped;
                    if (done.closed) tally.closed += 1;
                    else tally.open += 1;
                } catch (e) {
                    // A read that failed stops nothing and leaves the fence open: the next pass asks again.
                    tally.open += 1;
                    log.error({ orgId, root: fence.root_job_id, err: e }, 'stop cascade: a fence was not worked');
                }
            }
            return tally;
        },
    };
}
