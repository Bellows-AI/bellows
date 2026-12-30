import { ORCHESTRATION_ANCESTOR_LIMIT } from '@factory-ai/core/contract';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import { coveredRun } from './task-stop-fence.js';

/** What the acts above ask of one thread: archive it, bring it back, or nothing. */
export type ArchiveAsked = 'archive' | 'unarchive' | 'none';

/**
 * The one rule of the archive (`task_archive`, 207): what the acts of people on the thread roots strictly ABOVE a thread
 * (reached through `orchestrator_root_job_id`, at any depth) ask of it. Only the acts newer than the thread's own
 * `archive_settled_at` count, newest first, and the first that applies answers:
 * - an archive act applies while the root it names still carries `archived_at` (an older replica that unarchives
 *   writes no act, and its archive must not go on): the thread shall be archived;
 * - an unarchive act applies only to a thread that is archived and was taken along (`archived_from`), when the act is
 *   on that root or on one between it and the thread: the thread shall be brought back.
 * The cascade, the claim, the caller's write and retention all ask it, so they cannot disagree.
 *
 * `thread` is the alias of the thread's ROOT row in the caller's FROM, which must carry `org_id`, `id`,
 * `archived_at`, `archived_from` and `archive_settled_at`. A scalar: the first act that applies as
 * `{ kind, root, by }` (the root it was written on and its person), or null. A chain the walk cannot confirm is not
 * seen here: `archiveAsk` checks it.
 */
export function archiveAskOf(sql: Sql | TransactionSql, thread: string): Fragment {
    const t = sql(thread);
    return sql`(
        with recursive above(id, depth) as (
            select r.orchestrator_root_job_id, 1
            from job r where r.org_id = ${t}.org_id and r.id = ${t}.id and r.orchestrator_root_job_id is not null
            union
            select a.orchestrator_root_job_id, above.depth + 1
            from above join job a on a.org_id = ${t}.org_id and a.id = above.id
            where a.orchestrator_root_job_id is not null and above.depth <= ${ORCHESTRATION_ANCESTOR_LIMIT}
        )
        select jsonb_build_object(
            'kind', case when act.archived then 'archive' else 'unarchive' end,
            'root', act.root_job_id, 'by', act.acted_by)
        from above
        join task_archive act on act.org_id = ${t}.org_id and act.root_job_id = above.id
        join job named on named.org_id = ${t}.org_id and named.id = above.id
        where act.acted_at > coalesce(${t}.archive_settled_at, '-infinity'::timestamptz)
          and (
              (act.archived and named.archived_at is not null)
              or (not act.archived and ${t}.archived_at is not null and ${t}.archived_from is not null
                  and above.depth <= (select min(f.depth) from above f where f.id = ${t}.archived_from))
          )
        order by act.acted_at desc, above.depth
        limit 1
    )`;
}

/** `archiveAskOf`'s kind alone: `'archive'`, `'unarchive'` or null, for a caller that asks only what is asked. */
export function archiveAskedOf(sql: Sql | TransactionSql, thread: string): Fragment {
    return sql`(${archiveAskOf(sql, thread)} ->> 'kind')`;
}

/** What the acts above ask of a thread, and the act that asks it. */
export interface ArchiveAsk {
    asked: ArchiveAsked;
    /** The root the act was written on, and the person who wrote it; null when nothing is asked. */
    root: string | null;
    by: string | null;
}

/**
 * What the acts above ask of the thread whose root is `rootJobId`. Three answers or a throw: a missing thread, a
 * missing link above or a chain past `ORCHESTRATION_ANCESTOR_LIMIT` is not confirmed, and is never "nothing is asked".
 * Run it under the thread's lock, in a statement of its own, when a write depends on it.
 */
export async function archiveAsk(tx: Sql | TransactionSql, orgId: string, rootJobId: string): Promise<ArchiveAsk> {
    const [row] = await tx<{ link: string | null; ask: { kind: unknown; root: unknown; by: unknown } | null }[]>`
        select x.orchestrator_root_job_id as link, ${archiveAskOf(tx, 'x')} as ask
        from job x where x.org_id = ${orgId} and x.id = ${rootJobId} and x.root_job_id = x.id
    `;
    if (row === undefined) throw new Error('the thread whose archive is asked could not be read');
    const none = { asked: 'none', root: null, by: null } as const;
    if (row.link === null) return none;
    const chain = await tx<{ depth: number; present: boolean }[]>`
        with recursive above(id, depth) as (
            select ${row.link}::uuid, 1
            union
            select a.orchestrator_root_job_id, above.depth + 1
            from above join job a on a.org_id = ${orgId} and a.id = above.id
            where a.orchestrator_root_job_id is not null and above.depth <= ${ORCHESTRATION_ANCESTOR_LIMIT}
        )
        select above.depth, j.id is not null as present
        from above left join job j on j.org_id = ${orgId} and j.id = above.id
    `;
    if (chain.some((link) => !link.present || link.depth > ORCHESTRATION_ANCESTOR_LIMIT)) {
        throw new Error('the tasks above a task could not be confirmed');
    }
    if (row.ask === null) return none;
    const { kind, root, by } = row.ask;
    if ((kind !== 'archive' && kind !== 'unarchive') || typeof root !== 'string') {
        throw new Error('the archive asked of a task is not an answer');
    }
    return { asked: kind, root, by: typeof by === 'string' ? by : null };
}

/** `archiveAsk`'s answer alone. */
export async function archiveAsked(tx: Sql | TransactionSql, orgId: string, rootJobId: string): Promise<ArchiveAsked> {
    return (await archiveAsk(tx, orgId, rootJobId)).asked;
}

/**
 * Whether nothing below may start, retry or follow up in the run's thread: a stop above covers the run
 * (`coveredRun`), or an archive above is asked of its thread and has not reached it. Anything but a boolean is not an
 * answer: it throws, and the caller changes and refuses nothing. A person's follow-up on such a task is still accepted;
 * its run is settled at the claim, or stopped when the archive reaches it.
 */
export async function isBarred(tx: Sql | TransactionSql, orgId: string, runId: string): Promise<boolean> {
    const [row] = await tx<{ covered: boolean; root: string }[]>`
        select ${coveredRun(tx, 'c')} as covered, c.root_job_id as root
        from job c where c.org_id = ${orgId} and c.id = ${runId}
    `;
    if (typeof row?.covered !== 'boolean') throw new Error('the stop fence of a run could not be read');
    return row.covered || (await archiveAsked(tx, orgId, row.root)) === 'archive';
}
