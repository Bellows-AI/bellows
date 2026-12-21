-- Expand-only: a replay (job.is_replay) is invisible to what an organization measures, owes and is told. The claim
-- copies the flag onto job_execution (provenance outlives the job row), the two notification triggers skip replay
-- rows, and a batch task can never own a replay root (docs/commerce.md, docs/notifications.md).

alter table job_execution add column if not exists is_replay boolean not null default false;

create index if not exists job_replay_idx on job (org_id, id) where is_replay;

create or replace function batch_task_root_not_replay() returns trigger as $$
begin
    if new.root_job_id is not null
       and exists (select 1 from job j where j.org_id = new.org_id and j.id = new.root_job_id and j.is_replay) then
        raise exception 'batch task % cannot own a replay', new.key
            using errcode = '23514', constraint = 'batch_task_root_not_replay';
    end if;
    return new;
end;
$$ language plpgsql;

drop trigger if exists batch_task_root_not_replay on batch_task;
create trigger batch_task_root_not_replay
    before insert or update of root_job_id on batch_task
    for each row execute function batch_task_root_not_replay();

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
                   not exists (
                       select 1 from batch_task t
                       where t.org_id = j.org_id and t.root_job_id = j.root_job_id
                   ) as plain,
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
                (case when j.status = 'succeeded'
                           and h.head
                           and not exists (
                               select 1 from batch_task t
                               join job_pr bp on bp.org_id = t.org_id and bp.root_job_id = t.root_job_id
                               where t.org_id = j.org_id
                                 and t.root_job_id = j.root_job_id
                                 and t.completion_kind = 'pr'
                           )
                      then 'task.ready' end),
                (case when j.status in ('failed', 'dead') and h.head and h.plain and h.unparked
                      then 'task.blocked' end),
                (case when j.status in ('failed', 'dead') and h.head and h.plain and h.unparked
                      then 'task.failed' end),
                (case when j.status = 'stopped' and h.head and h.plain
                      then 'task.canceled' end)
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

create or replace function job_question_notification_event() returns trigger as $$
declare
    v_org text;
    v_id uuid;
begin
    insert into notification_event (org_id, id, kind, job_id, root_job_id, repo, workflow, command, reason, pr_url,
                                    question_id, questions, occurred_at)
    select j.org_id,
           md5(q.job_id::text || '/' || q.question_id || '/task.question')::uuid,
           'task.question',
           j.id,
           j.root_job_id,
           j.repo,
           j.workflow_name,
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
$$ language plpgsql;
