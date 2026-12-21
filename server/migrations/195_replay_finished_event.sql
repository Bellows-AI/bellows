-- Replay finished: a replay root's first terminal move writes one machine event, `replay.finished`, that fans out to
-- organization subscriptions only (docs/replays.md). Expand only: the checks are re-added with the wider list, the
-- columns are nullable, no row is rewritten, and a pod on the previous build ignores the new kind. This file must
-- contain NO `create extension`, per 005's header. 192's `not is_replay` arms and job_notification_event() are left
-- untouched, so a replay still writes no `task.*` event; the fan-out is 119's with one more join condition.

alter table notification_event
    add column if not exists replay_source_id uuid,
    add column if not exists replay_status text,
    add column if not exists replay_start_exact boolean;

alter table notification_event drop constraint if exists notification_event_kind_check;
alter table notification_event add constraint notification_event_kind_check
    check (kind in ('task.ready', 'task.blocked', 'task.question', 'task.admin_action', 'task.failed', 'task.canceled',
                    'replay.finished'));

alter table notification_event drop constraint if exists notification_event_replay_ck;
alter table notification_event add constraint notification_event_replay_ck
    check ((kind = 'replay.finished') = (replay_status is not null)
           and (replay_status is null or replay_status in ('succeeded', 'failed', 'dead', 'stopped'))
           and (replay_status is null) = (replay_start_exact is null));

alter table notification_subscription drop constraint if exists notification_subscription_event_kinds_check;
alter table notification_subscription add constraint notification_subscription_event_kinds_check
    check (cardinality(event_kinds) > 0
           and event_kinds <@ array['task.ready', 'task.blocked', 'task.question', 'task.admin_action',
                                    'task.failed', 'task.canceled', 'replay.finished']);

create or replace function notification_event_fan_out(p_org_id text, p_event_id uuid) returns void as $$
begin
    insert into notification_outbox (org_id, event_id, subscription_id)
    select e.org_id, e.id, s.id
    from notification_event e
    join notification_subscription s
      on s.org_id = e.org_id
     and s.enabled
     and e.kind = any(s.event_kinds)
     and (e.kind <> 'replay.finished' or s.user_id is null)
     and (cardinality(s.repos) = 0 or e.repo = any(s.repos))
     and (s.user_id is null
          or (exists (select 1 from org_membership m where m.org_id = s.org_id and m.user_id = s.user_id)
              and (s.user_id = e.actor_user_id
                   or s.user_id = coalesce(e.author_user_id,
                          (select r.execution_user_id from job r
                           where r.org_id = e.org_id and r.id = e.root_job_id)))))
    where e.org_id = p_org_id
      and e.id = p_event_id
    on conflict do nothing;
end;
$$ language plpgsql;

create or replace function replay_finished_event() returns trigger as $$
declare
    ev record;
begin
    for ev in
        insert into notification_event (org_id, id, kind, job_id, root_job_id, repo, workflow, command, occurred_at,
                                        replay_source_id, replay_status, replay_start_exact)
        select j.org_id, md5(j.id::text || '/replay.finished')::uuid, 'replay.finished', j.id, j.root_job_id,
               j.repo, j.workflow_name, j.command, coalesce(j.finished_at, now()),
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
$$ language plpgsql;

drop trigger if exists replay_finished_event on job;
create constraint trigger replay_finished_event
    after update of status on job
    deferrable initially deferred
    for each row
    when (old.status is distinct from new.status and new.is_replay)
    execute function replay_finished_event();
