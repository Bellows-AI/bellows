import type { Fragment, Sql, TransactionSql } from 'postgres';
import { requestIdFragment } from '../db/jobs/job-store-sql-fragments.js';

/**
 * The one rule that keeps a wake pending (210, docs/orchestration.md): *a wake is used up only by a run that was told of
 * it.* A wake of `wake` (the alias of an `orchestration_wake` row) is held while either holds:
 *   - a pending wait of the parent names the request of the wake's run: the wait will tell the parent, or hand it back;
 *   - the request of the wake's run waits itself: the child is a coordinator that registered a wait and ended its run, it
 *     has not finished.
 * The wake rows keep being written by the trigger of 189; `deliverParent` and the list of parents it works on both read
 * this fragment, so a held wake holds neither a place in a pass nor a follow-up.
 */
export function wakeNotHeld(q: Sql | TransactionSql, wake: string): Fragment {
    const col = (name: string) => q.unsafe(`${wake}.${name}`);
    return q`not exists (
        select 1 from job hc
        where hc.org_id = ${col('org_id')} and hc.id = ${col('child_job_id')}
          and (
              exists (
                  select 1 from task_wait t
                  where t.org_id = hc.org_id and t.parent_root_job_id = ${col('parent_root_job_id')}
                    and t.state = 'pending' and ${requestIdFragment(q, 'hc')} = any(t.awaited)
              )
              or exists (
                  select 1 from task_wait t
                  where t.org_id = hc.org_id and t.state = 'pending' and t.request_job_id = ${requestIdFragment(q, 'hc')}
              )
          )
    )`;
}
