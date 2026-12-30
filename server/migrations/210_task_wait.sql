-- Durable waits for several requests (210). A coordinator says "start me again when these requests are answered (all), when
-- one is (any), or at this time". One row per wait; the recorded results (`request_result`, 205) decide, never a notification.
--   * one pending wait per waiting request (a unique partial index on request_job_id): a new wait of the same request
--     replaces the pending one in the application, in the transaction that registers it.
--   * `awaited` are plain uuids without a key: a removed request counts as answered (`removed`), as the plan says.
--   * state `pending` -> `resolved` (how `complete` or `timeout`, with the continuation run) or `cancelled`
--     (`stopped`, `closed`, `replaced`). Every change of a wait has `where state = 'pending'`.
--   * `tried_at` is set by the pass before it works a wait, so waits that keep failing never hold the front of every pass.
-- The same file replaces request_result_producer() (205): a request with a pending wait is not over, because its last run
-- only registered the wait; and job_notification_event() (197): a run that ended to wait makes no task.ready, task.blocked
-- or task.failed. orchestration_wake and its trigger are left alone (189).
-- This file must contain NO `create extension`, per 005's header.
create table if not exists task_wait (
    org_id              text        not null,
    id                  uuid        not null default gen_random_uuid(),
    parent_root_job_id  uuid        not null,
    parent_job_id       uuid        not null,
    request_job_id      uuid        not null,
    awaited             uuid[]      not null,
    mode                text        not null,
    created_at          timestamptz not null default clock_timestamp(),
    deadline_at         timestamptz not null,
    state               text        not null default 'pending',
    how                 text,
    cancel_reason       text,
    settled_at          timestamptz,
    continuation_job_id uuid,
    tried_at            timestamptz,

    constraint task_wait_pk primary key (org_id, id),
    constraint task_wait_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint task_wait_root_fk foreign key (org_id, parent_root_job_id)
        references job (org_id, id) on delete cascade,
    constraint task_wait_mode_ck check (mode in ('all', 'any')),
    constraint task_wait_state_ck check (state in ('pending', 'resolved', 'cancelled')),
    constraint task_wait_how_ck check (how is null or how in ('complete', 'timeout')),
    constraint task_wait_cancel_ck check (cancel_reason is null or cancel_reason in ('stopped', 'closed', 'replaced')),
    constraint task_wait_awaited_ck check (cardinality(awaited) between 1 and 50),
    constraint task_wait_shape_ck check (
        case state
            when 'pending' then how is null and cancel_reason is null and settled_at is null and continuation_job_id is null
            when 'resolved' then how is not null and cancel_reason is null and settled_at is not null
            else how is null and cancel_reason is not null and settled_at is not null and continuation_job_id is null
        end
    )
);

create unique index if not exists task_wait_pending_request_idx on task_wait (org_id, request_job_id)
    where state = 'pending';
create index if not exists task_wait_pending_root_idx on task_wait (org_id, parent_root_job_id)
    where state = 'pending';
-- The lookups that read settled waits too: the stop of a request (every answer asks it), the follow-up line of a request a
-- resolved wait named, and the foreign key of every deleted `job` row (`parent_root_job_id`).
create index if not exists task_wait_request_idx on task_wait (org_id, request_job_id);
create index if not exists task_wait_root_idx on task_wait (org_id, parent_root_job_id);
create index if not exists task_wait_pending_tried_idx on task_wait (org_id, tried_at nulls first)
    where state = 'pending';

alter table task_wait enable row level security;
drop policy if exists org_isolation on task_wait;
create policy org_isolation on task_wait using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

-- The last run of the request, whose status it ends in, or null while it is not over or nothing records its answer.
create or replace function request_result_producer(p_org text, p_request uuid) returns uuid
language plpgsql stable as $$
declare
    first_run record;
    producer record;
begin
    select id, root_job_id, request_parent_root_job_id into first_run
    from job where org_id = p_org and id = p_request;
    if not found then
        return null;
    end if;
    -- Another run of the request is unfinished (a workflow step, a wake's continuation, a review).
    if exists (
        select 1 from job r
        where r.org_id = p_org and (r.id = p_request or r.request_job_id = p_request)
          and r.status in ('queued', 'running', 'standby')
    ) then
        return null;
    end if;
    -- The request waits for others (210): its last run only registered the wait and ended, the request is not over.
    if exists (
        select 1 from task_wait tw
        where tw.org_id = p_org and tw.request_job_id = p_request and tw.state = 'pending'
    ) then
        return null;
    end if;
    -- The thread goes on through a PR wait or a wake of a task below it that has not been delivered.
    if exists (
        select 1 from workflow_wait w
        where w.org_id = p_org and w.root_job_id = first_run.root_job_id
          and w.completed_at is null and w.cancelled_at is null
    ) or exists (
        select 1 from orchestration_wake w
        where w.org_id = p_org and w.parent_root_job_id = first_run.root_job_id and w.state = 'pending'
    ) then
        return null;
    end if;
    -- A task below the thread, at any depth, is unfinished.
    if exists (
        with recursive below (id) as (
            select r.id from job r
            where r.org_id = p_org and r.orchestrator_root_job_id = first_run.root_job_id
            union
            select r.id from job r join below b on r.org_id = p_org and r.orchestrator_root_job_id = b.id
        )
        select 1 from job c join below b on c.root_job_id = b.id
        where c.org_id = p_org and c.status in ('queued', 'running', 'standby')
    ) then
        return null;
    end if;
    -- The run that answers is the newest one that is no review.
    select r.id, r.claim_seq into producer from job r
    where r.org_id = p_org and (r.id = p_request or r.request_job_id = p_request) and r.review_of is null
      and r.status in ('succeeded', 'failed', 'dead', 'stopped')
    order by r.created_at desc, r.id desc
    limit 1;
    if not found then
        return null;
    end if;
    if first_run.request_parent_root_job_id is null and not exists (
        select 1 from result_submission s
        where s.org_id = p_org and s.job_id = request_result_agent_run(p_org, p_request)
    ) then
        return null;
    end if;
    return producer.id;
end;
$$;

create or replace function job_notification_event() returns trigger as $$
declare
    ev record;
begin
    for ev in
        insert into notification_event (org_id, id, kind, job_id, root_job_id, repo, workflow, command, reason, pr_url, occurred_at)
        select j.org_id,
               md5(j.id::text || '/' || e.kind)::uuid,
               e.kind,
               j.id,
               j.root_job_id,
               j.repo,
               j.workflow_name,
               j.command,
               case when e.kind in ('task.blocked', 'task.failed')
                    then coalesce(j.failure_kind || coalesce(':' || j.failure_cause, ''), j.status)
               end,
               case when e.kind = 'task.ready' then p.pr_url end,
               coalesce(j.finished_at, now())
        from job j
        cross join lateral (
            select j.review_of is null
                   and j.done_at is null
                   and not exists (
                       select 1 from job n
                       where n.org_id = j.org_id
                         and n.root_job_id = j.root_job_id
                         and (n.created_at, n.id) > (j.created_at, j.id)
                   ) as head,
                   -- 210: a run whose request waits for others has ended to wait, not to finish: the run after the
                   -- wait makes its own event.
                   not exists (
                       select 1 from task_wait tw
                       where tw.org_id = j.org_id
                         and tw.request_job_id = coalesce(j.request_job_id, j.id)
                         and tw.state = 'pending'
                   ) as not_waiting,
                   not exists (
                       select 1 from workflow_round r
                       join workflow_wait w
                         on w.org_id = r.org_id and w.root_job_id = r.root_job_id and w.reason = r.workflow_node
                       where r.org_id = j.org_id
                         and r.root_job_id = j.root_job_id
                         and r.woken_at is null
                         and w.completed_at is null
                         and w.cancelled_at is null
                   ) as unparked
        ) h
        cross join lateral (
            values
                (case when j.status = 'succeeded' and h.head and h.not_waiting then 'task.ready' end),
                (case when j.status in ('failed', 'dead') and h.head and h.unparked and h.not_waiting then 'task.blocked' end),
                (case when j.status in ('failed', 'dead') and h.head and h.unparked and h.not_waiting then 'task.failed' end),
                (case when j.status = 'stopped' and h.head then 'task.canceled' end)
        ) e (kind)
        left join job_pr p on p.org_id = j.org_id and p.root_job_id = j.root_job_id
        where j.org_id = new.org_id
          and j.id = new.id
          and not j.is_replay
          and e.kind is not null
        on conflict (org_id, id) do nothing
        returning org_id, id
    loop
        perform notification_event_fan_out(ev.org_id, ev.id);
    end loop;
    return null;
end;
$$ language plpgsql;
