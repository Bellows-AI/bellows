/**
 * The task set both task-list reads stand on: `head` resolves each thread's newest run (created desc, id desc, as the
 * sidenav's chainHead does), `task` keeps one row per ROOT with its bucket and activity stamp computed once, so the
 * state filter, the counts and the previews cannot disagree. The filter fragments read the `task` columns.
 */
import type { Fragment, Sql } from 'postgres';
import { terminalFragment, doneFragment } from './job-store-sql-fragments.js';
import { subtreeRoots } from './job-store-orchestration.js';
import { threadWaitsFragment } from './job-store-thread-state.js';
import type { TaskCursor } from '../task-summary.js';
import type { TaskListFilters } from './job-store-reads.js';

/** The CTEs `head` and `task`, to follow a `with` (or `with recursive`); `within` limits the set to a task caller's thread and subtree, `onlyIn` (a select of root ids) to those threads. */
export function taskSetFragment(
    sql: Sql,
    orgId: string,
    within: string | undefined,
    onlyIn: Fragment | undefined
): Fragment {
    return sql`
        head as (
            select distinct on (root_job_id)
                   root_job_id, id, status, done_at, archived_at, cancel_requested_at,
                   created_at, started_at, finished_at, summary, runtime
            from job
            -- A named-profile review is a thread of its own, linked to its caller: it is
            -- the caller's evidence, not a task a member queued, so it is not a row of this list.
            where org_id = ${orgId} and review_of is null and not is_replay
              ${
                  // A task caller's own thread and its subtree, in the query: the counts, the previews and the
                  // page all read this set, so no total, cursor or page can name a task outside it.
                  within === undefined
                      ? sql``
                      : sql`and (root_job_id = ${within}
                                 or root_job_id in (${subtreeRoots(sql, orgId, within)}))`
}
              ${onlyIn === undefined ? sql`` : sql`and root_job_id in (${onlyIn})`}
            order by root_job_id, created_at desc, id desc
        ),
        task as (
            -- The root row joins back by PK from the head's root id (one index lookup per
            -- thread) rather than scanning the org's runs and filtering id = root_job_id —
            -- the EXPLAIN-measured difference between touching every run and touching one
            -- row per thread.
            select h.root_job_id as id, h.id as head_id, r.command, r.title, r.title_origin, r.title_revision, r.repo, r.executor, r.executor_scope, r.created_at,
                   h.status, h.done_at, h.archived_at, h.cancel_requested_at, h.summary, h.runtime,
                   -- The sort key is truncated to milliseconds, the precision an ISO
                   -- stamp and a JS Date carry: the cursor's value round-trips EXACTLY,
                   -- so the exclusive keyset predicate cannot re-admit a row that only
                   -- differs from the boundary below the millisecond.
                   date_trunc('milliseconds',
                              greatest(h.created_at, h.started_at, h.finished_at, h.done_at)) as activity_at,
                   -- An open wait (a wait row with no terminal reason yet) is terminal for
                   -- bucketing the same way a settled status is: a thread parked on a human's
                   -- review is never "running", whatever status the row itself carries while
                   -- parked on it (206). A wait that has gone terminal carries no extra weight
                   -- here — the status/done rule alone decides, same as a thread that never waited.
                   ((${terminalFragment(sql, 'h.status')} or (wl.wait_reason is not null and wl.wait_terminal_reason is null))
                       and not ${threadWaitsFragment(sql, orgId, 'h.root_job_id')}) as terminal,
                   ${threadWaitsFragment(sql, orgId, 'h.root_job_id')} as waits_for_tasks,
                   cu.id as creator_id, cu.github_login as creator_login,
                   cu.display_name as creator_name, cu.avatar_url as creator_avatar_url,
                   wl.wait_reason, wl.waiting_since, wl.wait_terminal_reason,
                   -- A member is wanted (050): any run of the thread holds a question the answer
                   -- route would accept (the answerable condition), evaluated per thread.
                   exists (
                       select 1 from job_question q
                       join job qj on qj.org_id = q.org_id and qj.id = q.job_id
                       where q.org_id = ${orgId} and qj.root_job_id = h.root_job_id
                         and q.state = 'pending' and qj.status = 'running'
                         and qj.lease_token = q.lease_token and qj.cancel_requested_at is null
                   ) as needs_answer
            from head h
            join job r on r.org_id = ${orgId} and r.id = h.root_job_id
            left join app_user cu on cu.id = r.created_by
            -- The thread's wait, when it has one (036): the OPEN wait first, else the most
            -- recently active terminal one — one row, so a waiting thread reads waiting and
            -- a finished wait reads what exhausted it.
            left join lateral (
                select w.reason as wait_reason, w.active_at as waiting_since,
                       w.terminal_reason as wait_terminal_reason
                from workflow_wait w
                where w.org_id = ${orgId} and w.root_job_id = h.root_job_id
                order by (w.completed_at is null and w.cancelled_at is null) desc, w.active_at desc
                limit 1
            ) wl on true
        )
    `;
}

export function taskStateWhere(sql: Sql, state: TaskListFilters['state']): Fragment {
    return {
        attention: sql`archived_at is null and not (terminal and ${doneFragment(sql)})`,
        running: sql`archived_at is null and not terminal`,
        review: sql`archived_at is null and terminal and done_at is null`,
        past: sql`archived_at is null and terminal and ${doneFragment(sql)}`,
        archived: sql`archived_at is not null`,
    }[state];
}

/** The keyset predicate: direction flips with the sort, never an OFFSET. */
export function taskCursorWhere(sql: Sql, cursor: TaskCursor | null, newest: boolean): Fragment {
    if (cursor === null) return sql``;
    return newest
        ? sql`and (activity_at, id) < (${cursor.activityAt}::timestamptz, ${cursor.rootId}::uuid)`
        : sql`and (activity_at, id) > (${cursor.activityAt}::timestamptz, ${cursor.rootId}::uuid)`;
}

export function taskQWhere(sql: Sql, q: string | undefined): Fragment {
    return q === undefined ? sql`` : sql`and strpos(lower(command), lower(${q})) > 0`;
}

export function taskRepoWhere(sql: Sql, repo: string | undefined): Fragment {
    return repo === undefined ? sql`` : sql`and repo = ${repo}`;
}

export function taskAuthorWhere(sql: Sql, author: string | undefined): Fragment {
    return author === undefined ? sql`` : sql`and lower(creator_login) = lower(${author})`;
}
