import type { Fragment, Sql, TransactionSql } from 'postgres';

/**
 * The one predicate of the stop fence (`task_stop`, 200): a run is covered when a thread root strictly above its own
 * thread, reached through `orchestrator_root_job_id` at any depth, was stopped at or after the run was created. A run
 * created later is never covered. The cascade, the claim and the caller's write all ask it, so they cannot disagree.
 *
 * Correlated to the run row `alias` in the caller's FROM, which must carry `org_id`, `id`, `root_job_id` and
 * `created_at`. The walk is a `union` recursion: a cycle in the links ends it. `via` narrows it to the stop of one root,
 * which is how the cascade attributes a run to the fence it is working on.
 */
export function coveredRun(sql: Sql | TransactionSql, alias: string, via?: { root: string }): Fragment {
    const run = sql(alias);
    const only = via === undefined ? sql`` : sql`and s.root_job_id = ${via.root}`;
    return sql`exists (
        with recursive above(root_id) as (
            select r.orchestrator_root_job_id
            from job r where r.org_id = ${run}.org_id and r.id = ${run}.root_job_id
              and r.orchestrator_root_job_id is not null
            union
            select a.orchestrator_root_job_id
            from above join job a on a.org_id = ${run}.org_id and a.id = above.root_id
            where a.orchestrator_root_job_id is not null
        )
        select 1 from above join task_stop s on s.org_id = ${run}.org_id and s.root_job_id = above.root_id
        where s.stopped_at >= ${run}.created_at ${only}
    )`;
}

/**
 * Whether a stop above covers the run. Anything but a boolean is not an answer: it throws, and the caller stops
 * nothing and refuses nothing.
 */
export async function isCovered(tx: Sql | TransactionSql, orgId: string, runId: string): Promise<boolean> {
    const rows = await tx<{ covered: boolean }[]>`
        select ${coveredRun(tx, 'c')} as covered from job c where c.org_id = ${orgId} and c.id = ${runId}
    `;
    const covered = rows[0]?.covered;
    if (typeof covered !== 'boolean') throw new Error('the stop fence of a run could not be read');
    return covered;
}
