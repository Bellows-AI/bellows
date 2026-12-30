import type { Sql } from 'postgres';
import { findFreedSources, reclaimSourceIfFree } from '../db/jobs/job-store-reclaim-queue.js';
import { logger } from '../log.js';
import { STOP_PASS_BUDGET_MS } from './stop-cascade.js';

/**
 * The asker cascade (docs/subtasks.md, 204): a subtask ends with the run that asked for it. Every pass lists the
 * unfinished runs of threads that have a source (`job.source_root_job_id`) whose `asked_by_job_id` row has ended
 * (`succeeded`, `failed`, `dead` or `stopped`), in bounded pages, and stops each one through `stopBelow`, which writes no
 * fence and leaves a run alone that was already asked to stop. Safe on every replica: a stop re-reads the row under its lock.
 *
 * The one row named by `asked_by_job_id` is judged, never its request: a workflow that goes on with its next step, or a
 * coordinator woken again, is a new run, and the subtask its earlier run asked for ends. A run still `queued` or `running`
 * is going, also while it moves to another runner. A null asker (a person asked) never ends it. A read that fails, or an
 * asker row that is not found, proves nothing: the run is left alone, logged, and looked at again.
 */
export interface AskerCascadeStore {
    /** One pass over the organization. */
    run(): Promise<{ stopped: number; failed: number }>;
}

/** Runs read per page and pages per pass; what is left waits for the next pass. */
export const ASKED_RUNS_PER_PAGE = 50;
export const ASKED_PAGES_PER_PASS = 20;
/** Sources freed without a verdict that a pass queues the reclaim of; the rest wait for the next pass. */
export const FREED_SOURCES_PER_PASS = 50;
/** Whose stop it is, on the run's record: nobody, as for a run the board ends by itself. */
const NO_ACTOR: string | null = null;

export function createAskerCascadeStore({
    sql,
    orgId,
    ready,
    stopBelow,
    passBudgetMs = STOP_PASS_BUDGET_MS,
    now = Date.now,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    /** One run's stop, without a fence of its own (`JobActionStore.stopBelow`). */
    stopBelow: (id: string, stoppedBy: string | null) => Promise<unknown>;
    /** The time one `run()` works before it leaves the rest for the next pass. */
    passBudgetMs?: number;
    /** The clock the budget reads. */
    now?: () => number;
}): AskerCascadeStore {
    const log = logger('orchestration');

    /** Unfinished runs without a stop request whose asker ended; the filter first, then the page. */
    const left = (excluded: readonly string[], limit: number) => sql<{ id: string }[]>`
        select j.id from job j
        join job r on r.org_id = j.org_id and r.id = j.root_job_id
        join job a on a.org_id = j.org_id and a.id = j.asked_by_job_id
        where j.org_id = ${orgId} and j.status in ('queued', 'running') and j.cancel_requested_at is null
          and r.source_root_job_id is not null
          and a.status in ('succeeded', 'failed', 'dead', 'stopped')
          and j.id <> all(${[...excluded]}::uuid[])
        order by j.asker_tried_at nulls first, j.created_at, j.id
        limit ${limit}
    `;

    /** Runs whose asker row is not found: nothing proves they should end, so they are only reported. */
    const orphans = () => sql<{ n: number }[]>`
        select count(*)::int as n from job j
        join job r on r.org_id = j.org_id and r.id = j.root_job_id
        where j.org_id = ${orgId} and j.status in ('queued', 'running') and j.asked_by_job_id is not null
          and r.source_root_job_id is not null
          and not exists (select 1 from job a where a.org_id = j.org_id and a.id = j.asked_by_job_id)
    `;

    /**
     * The reclaim of a source whose last subtask ended some way that queued none: each in a transaction of its own, a failed
     * one logged and tried again by the next pass, never holding back another. The stops do not use the pass up for it: one
     * source is always tried, and the budget is checked between the others. One that failed goes behind the others of the next
     * pass, so a source that fails slowly each time does not take every pass for itself.
     */
    const failedSources = new Set<string>();
    async function queueFreedSources(expired: () => boolean): Promise<void> {
        let tried = 0;
        const freed = await findFreedSources(sql, orgId, FREED_SOURCES_PER_PASS);
        const inTurn = [
            ...freed.filter((id) => !failedSources.has(id)),
            ...freed.filter((id) => failedSources.has(id)),
        ];
        // Only those of this list are remembered: one that is gone from it was reclaimed.
        for (const id of failedSources) if (!freed.includes(id)) failedSources.delete(id);
        for (const source of inTurn) {
            if (tried > 0 && expired()) break;
            tried += 1;
            try {
                await sql.begin((tx) => reclaimSourceIfFree(tx, orgId, source));
                failedSources.delete(source);
            } catch (e) {
                failedSources.delete(source);
                failedSources.add(source);
                log.error({ orgId, source, err: e }, 'asker cascade: the reclaim of a freed source was not queued');
            }
        }
    }

    /** One run's end: marked when it is really tried, a failed try included, so a run that keeps failing goes last. */
    async function endOne(id: string): Promise<boolean> {
        try {
            await sql`update job set asker_tried_at = clock_timestamp() where org_id = ${orgId} and id = ${id}`;
            await stopBelow(id, NO_ACTOR);
            return true;
        } catch (e) {
            // One run that cannot be stopped holds back no other.
            log.error({ orgId, runId: id, err: e }, 'asker cascade: a subtask was not stopped');
            return false;
        }
    }

    /** Ends the runs of one page until the budget is spent; the number stopped, the failed ids added to `failed`. */
    async function endPage(runs: readonly { id: string }[], failed: string[], expired: () => boolean): Promise<number> {
        let stopped = 0;
        for (const { id } of runs) {
            // The budget is spent: what is left keeps its place at the front of the next pass.
            if (expired()) break;
            if (await endOne(id)) stopped += 1;
            else failed.push(id);
        }
        return stopped;
    }

    /** Stops the runs whose asker ended, a page at a time, until the budget is spent. */
    async function endAskedRuns(expired: () => boolean): Promise<{ stopped: number; failed: string[] }> {
        let stopped = 0;
        const failed: string[] = [];
        for (let page = 0; page < ASKED_PAGES_PER_PASS && !expired(); page += 1) {
            const runs = await left(failed, ASKED_RUNS_PER_PAGE);
            if (runs.length === 0) break;
            stopped += await endPage(runs, failed, expired);
        }
        return { stopped, failed };
    }

    return {
        async run() {
            await ready;
            const deadline = now() + passBudgetMs;
            const expired = () => now() >= deadline;
            const { stopped, failed } = await endAskedRuns(expired);
            await queueFreedSources(expired);
            const missing = (await orphans())[0]?.n ?? 0;
            if (missing > 0)
                log.warn({ orgId, missing }, 'asker cascade: subtasks whose asker was not found are left alone');
            return { stopped, failed: failed.length };
        },
    };
}
