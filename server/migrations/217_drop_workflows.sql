-- 217 removes workflows for good. No code reads or writes the workflow schema any more, so the tables, the job and
-- agent columns, the notification columns and the two wait actions go, and every SQL function that still read one is
-- redefined without it. Ordinary behaviour is unchanged.
--
-- Per row kind:
--   workflow (stored definitions), workflow_round, workflow_wait, github_delivery: deleted with their tables.
--   job that walked a workflow: stays an ordinary task; workflow_id/name/node/snapshot/params/round and mode go.
--   a thread parked on a workflow wait: its wait row is deleted; the job rows stay as they were and the thread rests
--     as a finished task (or a failed one) that its person can follow up or mark done.
--   agent that used a workflow: kept, loses workflow_id and param_map.
--   task.admin_action events for a wait poke or cancel: deleted (their outbox rows cascade), the action check narrows.
--   notification_event.workflow and notification_subscription.workflows: columns dropped.
--   job_phase_checkpoint rows for the removed `post` phase: deleted (a later phase only re-runs).

-- A request's run that answers is the newest that is no review: no workflow node is ever excluded.
create or replace function request_result_agent_run(p_org text, p_request uuid) returns uuid
language sql stable as $$
    select r.id
    from job r
    where r.org_id = p_org and (r.id = p_request or r.request_job_id = p_request) and r.review_of is null
      and r.status in ('succeeded', 'failed', 'dead', 'stopped')
    order by r.created_at desc, r.id desc
    limit 1
$$;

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
    -- Another run of the request is unfinished (a wake's continuation, a review).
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
    -- The thread goes on through a wake of a task below it that has not been delivered.
    if exists (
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

create or replace function replay_finished_event() returns trigger
language plpgsql as $$
declare
    ev record;
begin
    for ev in
        insert into notification_event (org_id, id, kind, job_id, root_job_id, repo, command, occurred_at,
                                        replay_source_id, replay_status, replay_start_exact)
        select j.org_id, md5(j.id::text || '/replay.finished')::uuid, 'replay.finished', j.id, j.root_job_id,
               j.repo, j.command, coalesce(j.finished_at, now()),
               j.replay_of, j.status, coalesce(j.replay_start_exact, false)
        from job j
        where j.org_id = new.org_id
          and j.id = new.id
          and j.is_replay
          and j.id = j.root_job_id
          and j.review_of is null
          and j.status in ('succeeded', 'failed', 'dead', 'stopped')
        on conflict (org_id, id) do nothing
        returning org_id, id
    loop
        perform notification_event_fan_out(ev.org_id, ev.id);
    end loop;
    return null;
end;
$$;

create or replace function job_notification_event() returns trigger
language plpgsql as $$
declare
    ev record;
begin
    for ev in
        insert into notification_event (org_id, id, kind, job_id, root_job_id, repo, command, reason, pr_url, occurred_at)
        select j.org_id,
               md5(j.id::text || '/' || e.kind)::uuid,
               e.kind,
               j.id,
               j.root_job_id,
               j.repo,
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
                   ) as not_waiting
        ) h
        cross join lateral (
            values
                (case when j.status = 'succeeded' and h.head and h.not_waiting then 'task.ready' end),
                (case when j.status in ('failed', 'dead') and h.head and h.not_waiting then 'task.blocked' end),
                (case when j.status in ('failed', 'dead') and h.head and h.not_waiting then 'task.failed' end),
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
$$;

create or replace function job_question_notification_event() returns trigger
language plpgsql as $$
declare
    v_org text;
    v_id uuid;
begin
    insert into notification_event (org_id, id, kind, job_id, root_job_id, repo, command, reason, pr_url,
                                    question_id, questions, occurred_at)
    select j.org_id,
           md5(q.job_id::text || '/' || q.question_id || '/task.question')::uuid,
           'task.question',
           j.id,
           j.root_job_id,
           j.repo,
           j.command,
           null,
           null,
           q.question_id,
           array(select t.e->>'question' from jsonb_array_elements(q.questions) with ordinality as t(e, n) order by t.n),
           q.asked_at
    from job_question q
    join job j on j.org_id = q.org_id and j.id = q.job_id
    where q.org_id = new.org_id
      and q.job_id = new.job_id
      and q.question_id = new.question_id
      and q.state = 'pending'
      and j.status = 'running'
      and j.lease_token = q.lease_token
      and j.cancel_requested_at is null
      and not j.is_replay
    on conflict (org_id, id) do nothing
    returning org_id, id into v_org, v_id;
    if found then
        perform notification_event_fan_out(v_org, v_id);
    end if;
    return null;
end;
$$;

drop table workflow_round;
drop table workflow_wait;
drop table workflow;
drop table github_delivery;

alter table agent drop constraint agent_access_ck;
alter table agent drop constraint agent_workflow_ck;
alter table agent drop column workflow_id, drop column param_map;
alter table agent add constraint agent_access_ck check (access in ('write', 'read'));

alter table job
    drop column workflow_id,
    drop column workflow_name,
    drop column workflow_node,
    drop column workflow_snapshot,
    drop column workflow_params,
    drop column mode;

alter table notification_event drop column workflow;
alter table notification_subscription drop column workflows;

delete from notification_event where action in ('wait-poke', 'wait-cancel');
alter table notification_event drop constraint notification_event_action_check;
alter table notification_event add constraint notification_event_action_check
    check (action is null or action in ('follow-up', 'retry'));

delete from job_phase_checkpoint where phase = 'post';
alter table job_phase_checkpoint drop constraint job_phase_checkpoint_phase_check;
alter table job_phase_checkpoint add constraint job_phase_checkpoint_phase_check
    check (phase in ('setup', 'gates', 'publish'));
