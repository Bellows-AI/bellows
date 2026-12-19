-- Orchestration wakes (189): one row per settled run of a child thread (a root with orchestrator_root_job_id, 188),
-- written by a deferred constraint trigger in the settle transaction, so a crash after the settle cannot lose it. The
-- board's wake loop (server/src/orchestration/wake-loop.ts) turns a parent's pending wakes into one follow-up on the
-- parent's thread once it is idle, marking them delivered in the same transaction.
--
-- This file must contain NO `create extension`, per 005's header.
create table if not exists orchestration_wake (
    org_id             text not null,
    child_job_id       uuid not null,
    claim_seq          bigint not null,
    child_root_job_id  uuid not null,
    parent_root_job_id uuid not null,
    status             text not null check (status in ('succeeded', 'failed', 'dead', 'stopped')),
    state              text not null default 'pending' check (state in ('pending', 'delivered', 'dropped')),
    follow_up_job_id   uuid,
    reason             text check (reason is null or reason in ('task_done', 'task_archived', 'missing')),
    created_at         timestamptz not null default now(),
    -- The last pass that found the parent busy: passes take the least recently tried parents first, so a busy
    -- parent never starves an idle one.
    tried_at           timestamptz,
    settled_at         timestamptz,

    constraint orchestration_wake_pk primary key (org_id, child_job_id, claim_seq),
    constraint orchestration_wake_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint orchestration_wake_child_fk foreign key (org_id, child_job_id)
        references job (org_id, id) on delete cascade,
    constraint orchestration_wake_parent_fk foreign key (org_id, parent_root_job_id)
        references job (org_id, id) on delete cascade
);

create index if not exists orchestration_wake_pending_idx on orchestration_wake (org_id, parent_root_job_id, created_at)
    where state = 'pending';

alter table orchestration_wake enable row level security;
drop policy if exists org_isolation on orchestration_wake;
create policy org_isolation on orchestration_wake using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

create or replace function job_orchestration_wake() returns trigger as $$
begin
    insert into orchestration_wake (org_id, child_job_id, claim_seq, child_root_job_id, parent_root_job_id, status)
    select j.org_id, j.id, j.claim_seq, r.id, r.orchestrator_root_job_id, j.status
    from job j
    join job r on r.org_id = j.org_id and r.id = j.root_job_id
    where j.org_id = new.org_id
      and j.id = new.id
      and j.review_of is null
      and j.status in ('succeeded', 'failed', 'dead', 'stopped')
      and r.orchestrator_root_job_id is not null
    on conflict (org_id, child_job_id, claim_seq) do nothing;
    return null;
end;
$$ language plpgsql;

drop trigger if exists job_orchestration_wake on job;
create constraint trigger job_orchestration_wake
    after update of status on job
    deferrable initially deferred
    for each row
    when (old.status is distinct from new.status)
    execute function job_orchestration_wake();
