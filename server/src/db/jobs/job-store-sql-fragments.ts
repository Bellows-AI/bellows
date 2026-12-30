/**
 * The SQL fragments the job store shares across files: the wall-tick bank and the two rules every
 * thread read and write repeats, "this run is terminal" and "this thread was marked Done". A new
 * query takes them from here; `server/test/job-store-sql-fragments.test.ts` fails a second copy.
 */

import { DEFAULT_GATE_FIX_ROUNDS, type ExecutorScope, ORG_SCOPE, USER_SCOPE } from '@factory-ai/core/contract';
import type { Sql, Fragment, TransactionSql } from 'postgres';
import { TERMINAL_STATUSES } from '../task-summary.js';

/** `<column> in ('succeeded','failed','dead','stopped')`, as a literal so a partial index on it still matches. */
export function terminalFragment(q: Sql | TransactionSql, column = 'status'): Fragment {
    const literal = TERMINAL_STATUSES.map((status) => `'${status}'`).join(',');
    return q`${q.unsafe(column)} in (${q.unsafe(literal)})`;
}

/** `<alias>.done_at is not null`: the thread carries a Done stamp. */
export function doneFragment(q: Sql | TransactionSql, alias?: string): Fragment {
    return q`${q.unsafe(alias === undefined ? 'done_at' : `${alias}.done_at`)} is not null`;
}

/** The request a run belongs to (198): the first run of the request it continues, else the run itself. */
export function requestIdFragment(q: Sql | TransactionSql, alias: string): Fragment {
    return q`coalesce(${q.unsafe(`${alias}.request_job_id`)}, ${q.unsafe(`${alias}.id`)})`;
}

/**
 * The caller owns the thread: an admin verdict, or the thread root's `execution_user_id` is the caller (null-safe). Reads `job.root_job_id`.
 * An agent thread (its root has an agent_id) is owned by every caller (181).
 */
export function authorOwnsFragment(
    q: Sql | TransactionSql,
    who: { orgId: string; admin: boolean; createdBy: string | null }
): Fragment {
    const { orgId, admin, createdBy } = who;
    return q`(${admin}::boolean or (
            select r.execution_user_id from job r where r.org_id = ${orgId} and r.id = job.root_job_id
        ) is not distinct from ${createdBy}
        or exists (
            select 1 from job r where r.org_id = ${orgId} and r.id = job.root_job_id and r.agent_id is not null
        ))`;
}

/** No member of the thread is unfinished and none carries a Done stamp: a follow-up or retry may be queued into it. */
export function threadIdleFragment(q: Sql | TransactionSql, orgId: string, rootJobIdColumn: string): Fragment {
    return q`not exists (
        select 1 from job m
        where m.org_id = ${orgId} and m.root_job_id = ${q.unsafe(rootJobIdColumn)}
          and not ${terminalFragment(q, 'm.status')}
    )
    and not exists (
        select 1 from job d
        where d.org_id = ${orgId} and d.root_job_id = ${q.unsafe(rootJobIdColumn)}
          and ${doneFragment(q, 'd')}
    )`;
}

/**
 * The wall-clock banking, shared by every settle point that ends (or supersedes) an executed
 * segment: add the segment `started_at → now()` to what the row has banked. Used inside
 * transactions, like the claim's sameThreadRunning fragment. The SET expression reads the
 * PRE-update row, so it composes beside `started_at = now()` in the claim — the superseded
 * segment is banked in the same statement that resets the stamp, which is the only moment it
 * can be. `greatest` ignores nulls, so a row that never started measures zero, and a clock never
 * runs backwards.
 *
 * The segment is banked less the time it spent waiting for an answer (issue 738): the segment's
 * own questions (its `lease_token`), each clipped to `started_at → now()` — a question still
 * pending waits up to the settle — and merged where they overlap, since the run waits while ANY
 * question is pending (`driver/src/run-deadline.ts`).
 */
export function wallTickFragment(sql: Sql): Fragment {
    return sql`coalesce(wall_clock_ms, 0) + greatest(0,
        (extract(epoch from (now() - started_at)) * 1000)::bigint - (
            select coalesce((extract(epoch from sum(e - s)) * 1000)::bigint, 0) from (
                select min(s) as s, max(e) as e from (
                    select s, e, sum(fresh) over (order by s, e rows unbounded preceding) as island from (
                        select s, e, case when s <= max(e) over (order by s, e rows between unbounded preceding
                                                                 and 1 preceding) then 0 else 1 end as fresh
                        from (
                            select greatest(q.asked_at, job.started_at) as s,
                                   least(coalesce(q.answered_at, now()), now()) as e
                            from job_question q
                            where q.org_id = job.org_id and q.job_id = job.id and q.lease_token = job.lease_token
                        ) waits
                        where e > s
                    ) flagged
                ) islands
                group by island
            ) merged
        ))`;
}

/**
 * The hold's one definition, shared by the claim (`providerUnavailable`) and the detail reads (`providerHoldJoin`) so
 * they cannot drift apart. A deactivated or not-allowed provider holds a task only while NEVER claimed (`claim_seq =
 * 0`, still queued): a task that already ran — a running takeover, or a released attempt back in the queue after node
 * loss, a drain or a block — resumes, since a started task finishes. `started_at` cannot say so: a release clears it.
 * A rejected key or a used-up budget holds every queued task, started or not: a resumed run would only fail again (the
 * hand-back that recorded it is why such a task is queued with `claim_seq > 0`). A running takeover is never held.
 */
const queued = (sql: Sql, alias: string): Fragment => sql`(${sql(alias)}.status = 'queued')`;

/**
 * Why a task's executor cannot run now, as one row (`hold_reason`, `hold_name`): the provider connection the executor
 * selects is deactivated, or the provider is one the deployment refuses this org (`providerCantRunReason`, the same rule
 * in SQL: a subscription where `subscriptionAllowed` is false). `hold_reason` is null when it can run; no row when the task
 * names no executor or the profile or connection cannot be found (the claim judges those itself). The executor is
 * resolved as the claim does: the task's name and scope, a personal one owned by the thread root's `execution_user_id`.
 * `alias` is the job row it is correlated to.
 */
const holdRow = (sql: Sql, alias: string, subscriptionAllowed: boolean): Fragment => {
    const row = sql(alias);
    return sql`
        select case when c.deactivated_at is not null and ${row}.claim_seq = 0 then 'deactivated'
                    when c.provider = 'subscription' and not ${subscriptionAllowed}::boolean
                         and ${row}.claim_seq = 0 then 'not_allowed'
                    when c.key_rejected_at is not null then 'key_rejected'
                    when c.budget_exhausted_at is not null then 'budget_exhausted'
               end as hold_reason, c.name as hold_name
        from executor_profile p
        join provider_connection c on c.org_id = p.org_id and c.id = p.provider_connection_id
        where p.org_id = ${row}.org_id and p.name = ${row}.executor
          and p.user_id is not distinct from (
              case when ${row}.executor_scope = ${ORG_SCOPE} then null
                   else (select r.execution_user_id from job r where r.org_id = ${row}.org_id and r.id = ${row}.root_job_id)
              end)`;
};

/**
 * The claim's wait: a queued task whose executor cannot run is not offered (never-claimed, except a rejected key or a used-up budget, which hold
 * every queued task). It spends no attempt; reactivating the provider, or moving the executor to another connection, makes it claimable again
 * with no other action.
 */
export const providerUnavailable = (sql: Sql, alias: string, subscriptionAllowed: boolean): Fragment =>
    sql`(${queued(sql, alias)}
         and exists (select 1 from (${holdRow(sql, alias, subscriptionAllowed)}) h where h.hold_reason is not null))`;

/**
 * The detail reads' provider hold (`providerHold` on the task): the reason and the connection's name for a held task,
 * correlated to `job`; `hold_reason` is null otherwise.
 */
export const providerHoldJoin = (sql: Sql, subscriptionAllowed: boolean): Fragment =>
    sql`left join lateral (${holdRow(sql, 'job', subscriptionAllowed)}) ph on ${queued(sql, 'job')}`;

/**
 * The gate round cap every root freezes at create (162, 163), whatever its mode: the selected profile's
 * `gate_fix_rounds`, the default when no profile resolved (an agent default, or a personal name with no caller to own
 * it). Only the profile's own 0 yields 0.
 */
export function gateFixRoundsFragment(
    tx: TransactionSql,
    {
        orgId,
        createdBy,
        target,
        frozen,
    }: {
        orgId: string;
        createdBy: string | null;
        target: { executor: string | null; executorScope?: ExecutorScope | undefined };
        frozen: number | null;
    }
) {
    if (frozen !== null) return tx`${frozen}::integer`;
    const scope = target.executorScope ?? USER_SCOPE;
    const owner = scope === ORG_SCOPE ? null : createdBy;
    if (target.executor === null || (scope !== ORG_SCOPE && owner === null))
        return tx`${DEFAULT_GATE_FIX_ROUNDS}::integer`;
    return tx`coalesce((
        select p.gate_fix_rounds from executor_profile p
        where p.org_id = ${orgId} and p.name = ${target.executor} and p.user_id is not distinct from ${owner}
    ), ${DEFAULT_GATE_FIX_ROUNDS}::integer)`;
}

/** The unfinished runs of subtask threads that read thread `r.id`'s volume: a fragment over a `job r` thread root. */
export const subtaskUnfinishedFragment = (sql: Sql | TransactionSql, root: string): Fragment => sql`
    exists (
        select 1 from job subtask
        join job run on run.org_id = subtask.org_id and run.root_job_id = subtask.id
        where subtask.org_id = ${sql(root)}.org_id and subtask.source_root_job_id = ${sql(root)}.id
          and subtask.id = subtask.root_job_id and run.status in ('queued', 'running')
    )`;
