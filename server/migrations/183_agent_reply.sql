-- Agent replies: one GitHub comment per invocation, written when the invocation's thread settles (docs/agent-replies.md).
-- Part 1 adds the notification kinds task.failed (a failed or dead thread head, beside task.blocked, which is unchanged)
-- and task.canceled (a stopped thread head); job_notification_event() is 126's with those two arms and the same head,
-- review, done, batch and parked-workflow rules. Part 2 is agent_reply: one row per invocation with a reply target,
-- `version` counts the settle events seen, `posted_version` the version last shown, `comment_id` the stored comment.
-- A row trigger on notification_event bumps it. Needs 180 (agent_invocation). Expand only (docs/persistence.md: a
-- release only expands). This file must contain NO `create extension`, per 005's header.

alter table notification_event drop constraint if exists notification_event_kind_check;
alter table notification_event add constraint notification_event_kind_check
    check (kind in ('task.ready', 'task.blocked', 'task.question', 'task.admin_action', 'task.failed', 'task.canceled'));

alter table notification_subscription drop constraint if exists notification_subscription_event_kinds_check;
alter table notification_subscription add constraint notification_subscription_event_kinds_check
    check (cardinality(event_kinds) > 0
           and event_kinds <@ array['task.ready', 'task.blocked', 'task.question', 'task.admin_action',
                                    'task.failed', 'task.canceled']);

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
          and e.kind is not null
        on conflict (org_id, id) do nothing
        returning org_id, id
    loop
        perform notification_event_fan_out(ev.org_id, ev.id);
    end loop;
    return null;
end;
$$ language plpgsql;

create table if not exists agent_reply (
    org_id          text not null,
    invocation_id   uuid not null,
    version         bigint not null default 1,
    posted_version  bigint not null default 0,
    comment_id      bigint,
    comment_url     text,
    attempts        integer not null default 0,
    next_attempt_at timestamptz,
    claim_token     uuid,
    claimed_until   timestamptz,
    last_error      text,
    delivered_at    timestamptz,
    failed_at       timestamptz,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),

    constraint agent_reply_pk primary key (org_id, invocation_id),
    constraint agent_reply_org_fk foreign key (org_id) references organization (id)
        on update cascade on delete cascade,
    constraint agent_reply_invocation_fk foreign key (org_id, invocation_id) references agent_invocation (org_id, id)
        on delete cascade,
    constraint agent_reply_version_ck check (version >= 1 and posted_version >= 0 and posted_version <= version),
    constraint agent_reply_error_ck check (
        last_error is null or last_error in (
            'transport', 'rate-limited', 'upstream-error', 'aborted', 'credential-unavailable', 'scan-incomplete',
            'target-not-found', 'target-forbidden', 'payload-refused', 'target-invalid'
        )
    )
);

create index if not exists agent_reply_due on agent_reply (org_id, next_attempt_at)
    where failed_at is null and posted_version < version;

alter table agent_reply enable row level security;
drop policy if exists org_isolation on agent_reply;
create policy org_isolation on agent_reply using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

create or replace function agent_reply_enqueue() returns trigger as $$
begin
    insert into agent_reply (org_id, invocation_id)
    select i.org_id, i.id
    from (
        select org_id, id, reply_target
        from agent_invocation
        where org_id = new.org_id and root_job_id = new.root_job_id
        order by created_at desc, id desc
        limit 1
    ) i
    where i.reply_target is not null
    on conflict (org_id, invocation_id) do update
        set version = agent_reply.version + 1,
            failed_at = null,
            attempts = 0,
            next_attempt_at = null,
            last_error = null,
            updated_at = now();
    return null;
end;
$$ language plpgsql;

drop trigger if exists agent_reply_enqueue on notification_event;
create trigger agent_reply_enqueue
    after insert on notification_event
    for each row
    when (new.kind in ('task.ready', 'task.blocked', 'task.question', 'task.failed', 'task.canceled'))
    execute function agent_reply_enqueue();
