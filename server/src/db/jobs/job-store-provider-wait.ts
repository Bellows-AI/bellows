import { ORG_SCOPE } from '@factory-ai/core';
import type { Fragment, Sql } from 'postgres';

/**
 * Why a task's executor cannot run now, as SQL: the provider connection the executor selects is deactivated, or the
 * provider is one the deployment refuses this org (`providerCantRunReason`, the same rule in SQL: a subscription where
 * `subscriptionAllowed` is false). `deactivated` or `not_allowed`; null when it can run, or when the task names no
 * executor or the profile or connection cannot be found (the claim judges those itself). The executor is resolved as the
 * claim does: the task's name and scope, a personal one owned by the thread root's `execution_user_id`.
 * `alias` is the candidate job row.
 */
export function providerCantRun(sql: Sql, alias: string, subscriptionAllowed: boolean): Fragment {
    const row = sql(alias);
    return sql`(
        select case when c.deactivated_at is not null then 'deactivated'
                    when c.provider = 'subscription' and not ${subscriptionAllowed}::boolean then 'not_allowed'
               end
        from executor_profile p
        join provider_connection c on c.org_id = p.org_id and c.id = p.provider_connection_id
        where p.org_id = ${row}.org_id and p.name = ${row}.executor
          and p.user_id is not distinct from (
              case when ${row}.executor_scope = ${ORG_SCOPE} then null
                   else (select r.execution_user_id from job r where r.org_id = ${row}.org_id and r.id = ${row}.root_job_id)
              end)
    )`;
}

/**
 * The claim's wait: a QUEUED task whose executor cannot run is not offered. It has not started, so no attempt is
 * spent; reactivating the provider, or moving the executor to another connection, makes it claimable again with no
 * other action. A running row (a takeover) is never held back — a started task finishes.
 */
export const providerUnavailable = (sql: Sql, alias: string, subscriptionAllowed: boolean): Fragment =>
    sql`(${sql(alias)}.status = 'queued' and ${providerCantRun(sql, alias, subscriptionAllowed)} is not null)`;
