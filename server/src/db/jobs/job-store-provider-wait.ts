import { ORG_SCOPE } from '@factory-ai/core';
import type { Fragment, Sql } from 'postgres';

/**
 * The hold's one definition, shared by the claim (`providerUnavailable`) and the detail reads (`providerHoldJoin`) so
 * they cannot drift apart. A task is held only while NEVER claimed (`claim_seq = 0`, still queued): a task that already
 * ran — a running takeover, or a released attempt back in the queue after node loss, a drain or a block — resumes, since
 * a started task finishes. `started_at` cannot say so: a release clears it.
 */
const neverClaimed = (sql: Sql, alias: string): Fragment =>
    sql`(${sql(alias)}.status = 'queued' and ${sql(alias)}.claim_seq = 0)`;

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
        select case when c.deactivated_at is not null then 'deactivated'
                    when c.provider = 'subscription' and not ${subscriptionAllowed}::boolean then 'not_allowed'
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
 * The claim's wait: a never-claimed queued task whose executor cannot run is not offered. It has not started, so no
 * attempt is spent; reactivating the provider, or moving the executor to another connection, makes it claimable again
 * with no other action.
 */
export const providerUnavailable = (sql: Sql, alias: string, subscriptionAllowed: boolean): Fragment =>
    sql`(${neverClaimed(sql, alias)}
         and exists (select 1 from (${holdRow(sql, alias, subscriptionAllowed)}) h where h.hold_reason is not null))`;

/**
 * The detail reads' provider hold (`providerHold` on the task): the reason and the connection's name for a held task,
 * correlated to `job`; `hold_reason` is null otherwise.
 */
export const providerHoldJoin = (sql: Sql, subscriptionAllowed: boolean): Fragment =>
    sql`left join lateral (${holdRow(sql, 'job', subscriptionAllowed)}) ph on ${neverClaimed(sql, 'job')}`;
