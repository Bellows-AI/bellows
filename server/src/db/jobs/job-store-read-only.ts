/**
 * A read-only run (`job.access`, 199): what the store refuses it and how its claim is made. The access is the thread
 * ROOT's, read there every time; a read that answers nothing throws, so an unknown access is never taken for `write`.
 */
import { type AgentAccess, isAgentAccess, readOnlyExecutorConfig } from '@factory-ai/core/contract';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import { logger } from '../../log.js';
import { type ResolvedClaimExecutor, resolveClaimExecutor, routedClaimExecutor } from './job-store-claim-executor.js';

/** What a reference or key the board could not resolve reads as on a read-only claim: the ordinary sentence quotes it. */
export const READ_ONLY_CONFIG_REFUSED_MESSAGE =
    'The configuration of this executor could not be resolved. Correct it in Settings → Executors, then start a new task.';

/** The access of a row's thread, read on `tx` from its root. */
export async function threadAccess(tx: Sql | TransactionSql, orgId: string, rootJobId: string): Promise<AgentAccess> {
    const [root] = await tx<{ access: string }[]>`
        select access from job where org_id = ${orgId} and id = ${rootJobId}
    `;
    if (!isAgentAccess(root?.access)) throw new Error('the access of the thread could not be read');
    return root.access;
}

/** Whether `id` is a row of a read-only thread, read on `tx`; an access that cannot be read throws. */
export async function isReadOnlyRow(tx: TransactionSql, orgId: string, id: string): Promise<boolean> {
    const [row] = await tx<{ root_job_id: string }[]>`
        select root_job_id from job where org_id = ${orgId} and id = ${id}
    `;
    return row !== undefined && (await threadAccess(tx, orgId, row.root_job_id)) === 'read';
}

/**
 * Whether a claimer may be offered the row `table` names: a read-only thread only when the driver says it knows one, and a
 * thread with a source (a subtask, 204) only when it also says it can mount one.
 */
export const offeredAccess = (
    sql: Sql | TransactionSql,
    table: string,
    capabilities: { readOnlyRuns: boolean; subtasks: boolean }
): Fragment => sql`
    exists (
        select 1 from job access_root
        where access_root.org_id = ${sql(table)}.org_id and access_root.id = ${sql(table)}.root_job_id
          and (access_root.access = 'write'
               or (${capabilities.readOnlyRuns}::boolean
                   and (access_root.source_root_job_id is null or ${capabilities.subtasks}::boolean)))
    )`;

/**
 * Names a read-only row this transaction claims to the trigger that refuses any other claim of one (199), and, when the
 * driver can mount a source, to the one that refuses a claim of a subtask (204). An older board makes only the first
 * marker, and the database refuses its claim, which rolls back and leaves the row queued.
 */
export async function announceReadOnlyClaim(
    tx: TransactionSql,
    row: { id: string; access: AgentAccess },
    subtasks: boolean
): Promise<void> {
    if (row.access === 'write') return;
    await tx`select set_config('factory.read_only_claim', ${row.id}, true)`;
    if (subtasks) await tx`select set_config('factory.subtask_claim', ${row.id}, true)`;
}

/** Whether the publication a verdict reports is to be ignored: a read-only run published nothing, whatever it says. */
export async function ignoresPublication(tx: TransactionSql, orgId: string, rootJobId: string): Promise<boolean> {
    if ((await threadAccess(tx, orgId, rootJobId)) === 'write') return false;
    logger('jobs').warn({ rootJobId }, 'ignored the publication a read-only run reported');
    return true;
}

/**
 * The executor of a read-only claim: the resolution's verdict, and a configuration built from nothing in place of its
 * environment. A resolution that refused refuses this claim too, without any text of the configuration.
 */
function readOnlyExecutorOf(resolved: ResolvedClaimExecutor): ResolvedClaimExecutor {
    const { executorType, origin, runnerClass, keySource } = resolved;
    const refused = (executorRefusal: string | null): ResolvedClaimExecutor => ({
        claimEnv: undefined,
        executorType,
        executorRefusal,
        runModel: null,
        runnerClass,
        keySource: null,
    });
    if (resolved.executorRefusal !== null) {
        return refused(resolved.refusalQuotesConfig ? READ_ONLY_CONFIG_REFUSED_MESSAGE : resolved.executorRefusal);
    }
    // No executor type is the driver's own refusal; without an origin nothing says what to run.
    if (executorType === null || origin === undefined) return refused(null);
    const built = readOnlyExecutorConfig({ type: executorType, ...origin });
    if (!built.ok) return refused(built.message);
    return {
        claimEnv: { ...built.env },
        executorType,
        executorRefusal: null,
        runModel: built.model,
        runnerClass,
        keySource,
    };
}

/** The executor a claim is built from: routed through the gateway, or a read-only run's own (docs/agents.md). */
export async function claimedExecutorOf(
    tx: TransactionSql,
    deps: Parameters<typeof resolveClaimExecutor>[1],
    row: Parameters<typeof resolveClaimExecutor>[2] & { access: AgentAccess }
): Promise<ResolvedClaimExecutor> {
    if (row.access === 'write') return routedClaimExecutor(tx, deps, row);
    return readOnlyExecutorOf(await resolveClaimExecutor(tx, deps, row));
}

/** The unfinished runs of subtask threads that read thread `r.id`'s volume: a fragment over a `job r` thread root. */
export const subtaskUnfinishedFragment = (sql: Sql | TransactionSql, root: string): Fragment => sql`
    exists (
        select 1 from job subtask
        join job run on run.org_id = subtask.org_id and run.root_job_id = subtask.id
        where subtask.org_id = ${sql(root)}.org_id and subtask.source_root_job_id = ${sql(root)}.id
          and subtask.id = subtask.root_job_id and run.status in ('queued', 'running')
    )`;

/**
 * Whether a queued, waiting or running subtask reads the volume of thread `rootJobId` (204): the volume is not deleted
 * while one does. An answer that is not a boolean throws; an unread state is never "none".
 */
export async function subtaskHoldsVolume(tx: Sql | TransactionSql, orgId: string, rootJobId: string): Promise<boolean> {
    const [row] = await tx<{ held: boolean }[]>`
        select ${subtaskUnfinishedFragment(tx, 'r')} as held
        from job r where r.org_id = ${orgId} and r.id = ${rootJobId}
    `;
    if (typeof row?.held !== 'boolean') throw new Error('the subtasks of the thread could not be read');
    return row.held;
}

/** The `source_changed` of a verdict (204): the answer on a thread that has a source, where none sent reads `unknown`, else null. */
export const sourceChangedFragment = (tx: TransactionSql, answer: string | null): Fragment => tx`
    case when exists (
        select 1 from job r where r.org_id = job.org_id and r.id = job.root_job_id and r.source_root_job_id is not null
    ) then ${answer ?? 'unknown'} end`;
