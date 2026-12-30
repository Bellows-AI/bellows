import type { Sql } from 'postgres';
import { archiveAskedOf } from '../db/jobs/task-archive-fence.js';
import { logger } from '../log.js';

/**
 * The archive cascade (docs/orchestration.md): for every act of a person of `task_archive` (207) with work left, brings
 * each thread below the thread it was written on, at any depth, in line with what the acts above it ask
 * (`archiveAsked`): archives it and stops what still runs, or brings back what was archived with its task. Then closes
 * the act. Safe on every replica: each thread is worked in a transaction of its own that asks again under its lock, so
 * two passes archive it once, and a person who unarchived it alone is never undone by a late act from above.
 */
export interface ArchiveCascadeStore {
    /** One pass over the least recently tried open acts of the organization, within a time budget. */
    run(): Promise<ArchiveCascadeTally>;
    /** The act of the thread the run belongs to alone: what a person's archive works on, the rest left to the loop. */
    runFor(runId: string): Promise<ArchiveCascadeTally>;
}

export interface ArchiveCascadeTally {
    /** Threads archived or brought back by this pass. */
    changed: number;
    closed: number;
    open: number;
}

/** Acts worked per pass, threads read per page, pages per act per pass, and the time one pass spends. */
export const ACTS_PER_PASS = 25;
export const THREADS_PER_PAGE = 50;
export const PAGES_PER_ACT = 20;
export const ARCHIVE_PASS_BUDGET_MS = 10_000;

interface Act {
    root_job_id: string;
    revision: string;
}

export function createArchiveCascadeStore({
    sql,
    orgId,
    ready,
    followArchive,
    actsPerPass = ACTS_PER_PASS,
    passBudgetMs = ARCHIVE_PASS_BUDGET_MS,
    now = Date.now,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    /** One thread's step (`ArchiveBelowStore.followArchive`): the question is asked again under its lock. */
    followArchive: (rootJobId: string) => Promise<'archive' | 'unarchive' | 'none' | 'gone'>;
    /** Acts worked per pass; the default is `ACTS_PER_PASS`. */
    actsPerPass?: number;
    /** The time one `run()` works before it leaves the rest for the next pass. */
    passBudgetMs?: number;
    /** The clock the budget reads. */
    now?: () => number;
}): ArchiveCascadeStore {
    const log = logger('orchestration');

    /**
     * The threads below the act's root, at any depth, of which the acts above ask something, except `excluded`. The
     * filter comes before the limit: a thread that cannot be worked now never holds the place of one that can.
     *
     * A thread the retention pass stamped for expiry cannot be locked, so it is not listed to be worked (`stamped:
     * 'leave'`). It still keeps the act open (`'count'`) until retention gives it back (the stamp is taken back when
     * the archive above is seen, `deleting_at` null) and it follows, or is gone: only a deletion that has begun is gone.
     */
    const asked = (act: Act, excluded: readonly string[], limit: number, stamped: 'leave' | 'count' = 'leave') => sql<
        { id: string }[]
    >`
        with recursive below(id) as (
            select j.id from job j
            where j.org_id = ${orgId} and j.orchestrator_root_job_id = ${act.root_job_id} and j.id = j.root_job_id
            union
            select j.id from below b
            join job j on j.org_id = ${orgId} and j.orchestrator_root_job_id = b.id and j.id = j.root_job_id
        )
        select t.id from below b join job t on t.org_id = ${orgId} and t.id = b.id
        where ${archiveAskedOf(sql, 't')} is not null
          and not exists (
              select 1 from thread_expiry e where e.org_id = t.org_id and e.root_job_id = t.id
                and (${stamped === 'leave'} or e.deleting_at is not null))
          and t.id <> all(${[...excluded]}::uuid[])
        order by t.created_at, t.id
        limit ${limit}
    `;

    /** One thread; `failed` and `gone` tell the caller what to leave out of the next page. */
    async function followOne(id: string): Promise<'changed' | 'unchanged' | 'failed' | 'gone'> {
        try {
            const done = await followArchive(id);
            if (done === 'gone') return 'gone';
            return done === 'none' ? 'unchanged' : 'changed';
        } catch (e) {
            log.error({ orgId, root: id, err: e }, 'archive cascade: a task below an archived task was not followed');
            return 'failed';
        }
    }

    /** One page of threads, until the budget is spent; the number changed and the ids not to ask again. */
    async function followPage(threads: readonly { id: string }[], expired: () => boolean) {
        const page = { changed: 0, left: [] as string[], failed: false };
        for (const { id } of threads) {
            if (expired()) break;
            const outcome = await followOne(id);
            if (outcome === 'changed') page.changed += 1;
            if (outcome === 'failed' || outcome === 'gone') page.left.push(id);
            if (outcome === 'failed') page.failed = true;
        }
        return page;
    }

    /** Works the threads of the act a page at a time; the number changed and whether one failed. */
    async function followThreads(act: Act, expired: () => boolean) {
        let changed = 0;
        const left: string[] = [];
        let failed = false;
        for (let page = 0; page < PAGES_PER_ACT && !expired(); page += 1) {
            const threads = await asked(act, left, THREADS_PER_PAGE);
            if (threads.length === 0) break;
            const done = await followPage(threads, expired);
            changed += done.changed;
            left.push(...done.left);
            failed = failed || done.failed;
        }
        return { changed, failed };
    }

    /** Closes the act when a fresh read finds nothing left and no newer act moved its revision meanwhile. */
    async function close(act: Act): Promise<boolean> {
        if ((await asked(act, [], 1, 'count')).length > 0) return false;
        const closed = await sql`
            update task_archive set cascaded_at = clock_timestamp()
            where org_id = ${orgId} and root_job_id = ${act.root_job_id}
              and revision = ${act.revision}::bigint and cascaded_at is null
            returning root_job_id
        `;
        return closed.length > 0;
    }

    /** Works each act of the list, one failing never holding back the others. */
    async function workAll(acts: readonly Act[], expired: () => boolean = () => false) {
        const tally: ArchiveCascadeTally = { changed: 0, closed: 0, open: 0 };
        for (const act of acts) {
            if (expired()) {
                // The budget is spent: the act stays open and is NOT marked tried, so it keeps its place at the front
                // of the next pass while what was really tried goes behind it.
                tally.open += 1;
                continue;
            }
            try {
                // Marked when it is really tried, a failed try included: an act that keeps failing goes last.
                await sql`
                    update task_archive set tried_at = clock_timestamp()
                    where org_id = ${orgId} and root_job_id = ${act.root_job_id}
                `;
                const done = await followThreads(act, expired);
                tally.changed += done.changed;
                if (!done.failed && (await close(act))) tally.closed += 1;
                else tally.open += 1;
            } catch (e) {
                // A read that failed changes nothing and leaves the act open: a later pass asks again.
                tally.open += 1;
                log.error({ orgId, root: act.root_job_id, err: e }, 'archive cascade: an act was not worked');
            }
        }
        return tally;
    }

    return {
        async run() {
            await ready;
            // The least recently tried first, in the order of the selection; `workAll` marks each as it is tried.
            const acts = await sql<Act[]>`
                select root_job_id, revision::text as revision from task_archive
                where org_id = ${orgId} and cascaded_at is null
                order by tried_at nulls first, acted_at, root_job_id
                limit ${actsPerPass}
            `;
            const deadline = now() + passBudgetMs;
            return workAll(acts, () => now() >= deadline);
        },

        async runFor(runId) {
            await ready;
            const acts = await sql<Act[]>`
                select root_job_id, revision::text as revision from task_archive
                where org_id = ${orgId} and cascaded_at is null
                  and root_job_id = (select root_job_id from job where org_id = ${orgId} and id = ${runId})
            `;
            return workAll(acts);
        },
    };
}
