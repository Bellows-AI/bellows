import type { Sql } from 'postgres';
import { findFreedSources, reclaimSourceIfFree } from '../db/jobs/job-store-reclaim-queue.js';
import { logger } from '../log.js';

/**
 * The asker cascade (docs/orchestration.md, 204): a subtask ends with the run that asked for it. Every pass lists the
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
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    /** One run's stop, without a fence of its own (`JobActionStore.stopBelow`). */
    stopBelow: (id: string, stoppedBy: string | null) => Promise<unknown>;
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
        order by j.created_at, j.id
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
     * one logged and tried again by the next pass, never holding back another.
     */
    async function queueFreedSources(): Promise<void> {
        for (const source of await findFreedSources(sql, orgId, FREED_SOURCES_PER_PASS)) {
            try {
                await sql.begin((tx) => reclaimSourceIfFree(tx, orgId, source));
            } catch (e) {
                log.error({ orgId, source, err: e }, 'asker cascade: the reclaim of a freed source was not queued');
            }
        }
    }

    return {
        async run() {
            await ready;
            let stopped = 0;
            const failed: string[] = [];
            for (let page = 0; page < ASKED_PAGES_PER_PASS; page += 1) {
                const runs = await left(failed, ASKED_RUNS_PER_PAGE);
                if (runs.length === 0) break;
                for (const { id } of runs) {
                    try {
                        await stopBelow(id, NO_ACTOR);
                        stopped += 1;
                    } catch (e) {
                        // One run that cannot be stopped holds back no other.
                        failed.push(id);
                        log.error({ orgId, runId: id, err: e }, 'asker cascade: a subtask was not stopped');
                    }
                }
            }
            await queueFreedSources();
            const missing = (await orphans())[0]?.n ?? 0;
            if (missing > 0)
                log.warn({ orgId, missing }, 'asker cascade: subtasks whose asker was not found are left alone');
            return { stopped, failed: failed.length };
        },
    };
}
