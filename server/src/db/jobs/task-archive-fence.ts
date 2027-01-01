import { ORCHESTRATION_ANCESTOR_LIMIT } from '@factory-ai/core/contract';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import { coveredRun } from './task-stop-fence.js';

/** What the acts above ask of one thread: archive it, bring it back, or nothing. */
export type ArchiveAsked = 'archive' | 'unarchive' | 'none';

/**
 * The one rule of the archive (`task_archive`, 207), decided from the acts of people alone, never from which act
 * arrived first or where a cascade was interrupted. An ARCHIVE is in force for a thread when a root R at or above it
 * (reached through `orchestrator_root_job_id`, at any depth) has an archive act, R still carries `archived_at` (an older
 * replica that unarchives writes no act, and its archive must not go on), and no root U below R and at or above the
 * thread has an unarchive act newer than it. So an unarchive of a task brings back what it holds, a task a person
 * archived by itself stays archived whatever happens above it, and a task comes back only when no archive of a person is
 * in force on any task above it, whichever act took it along.
 * The thread is then asked
 * - `archive` when an archive is in force and it carries no `archived_at`;
 * - `unarchive` when none is in force, it was taken along (`archived_from`) and an unarchive act stands above it (a
 *   thread a person archived by itself, or one archived before the acts existed, is never brought back);
 * - nothing otherwise.
 * The cascade, the claim, the caller's write and retention all ask it, so they cannot disagree.
 *
 * `thread` is the alias of the thread's ROOT row in the caller's FROM, which must carry `org_id`, `id`, `archived_at`
 * and `archived_from`. A scalar: `{ kind, root, by }` (for an archive, the newest act in force: its root and person), or
 * null. A chain the walk cannot confirm is not seen here: `archiveAsk` checks it.
 */
export function archiveAskOf(sql: Sql | TransactionSql, thread: string): Fragment {
    const t = sql(thread);
    return sql`(
        with recursive chain(id, depth) as (
            select ${t}.id, 0
            union
            select r.orchestrator_root_job_id, chain.depth + 1
            from chain join job r on r.org_id = ${t}.org_id and r.id = chain.id
            where r.orchestrator_root_job_id is not null and chain.depth <= ${ORCHESTRATION_ANCESTOR_LIMIT}
        ),
        acts as (
            select c.depth, act.root_job_id, act.archived, act.acted_at, act.acted_by, named.archived_at is not null as carries
            from chain c
            join task_archive act on act.org_id = ${t}.org_id and act.root_job_id = c.id
            join job named on named.org_id = ${t}.org_id and named.id = c.id
        ),
        held as (
            select x.* from acts x
            where x.archived and x.carries
              and not exists (
                  select 1 from acts u where not u.archived and u.depth < x.depth and u.acted_at > x.acted_at)
        )
        select case
            when exists (select 1 from held) and ${t}.archived_at is null then (
                select jsonb_build_object('kind', 'archive', 'root', h.root_job_id, 'by', h.acted_by)
                from held h order by h.acted_at desc, h.depth limit 1)
            when not exists (select 1 from held) and ${t}.archived_at is not null and ${t}.archived_from is not null
                 and exists (select 1 from acts u where not u.archived and u.depth > 0) then
                jsonb_build_object('kind', 'unarchive', 'root', null, 'by', null)
        end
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
    if ((kind !== 'archive' && kind !== 'unarchive') || (kind === 'archive' && typeof root !== 'string')) {
        throw new Error('the archive asked of a task is not an answer');
    }
    return { asked: kind, root: typeof root === 'string' ? root : null, by: typeof by === 'string' ? by : null };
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
