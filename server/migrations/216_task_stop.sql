-- Task stop fence (216): one row per stopped thread root. A run below the root (a thread whose root names this one
-- through orchestrator_root_job_id, 188, at any depth) is covered when `stopped_at >= its created_at`; a run created
-- later is never covered. The fence is permanent for the runs it covers: `cascaded_at` only tells the stop cascade
-- (server/src/orchestration/stop-cascade.ts) where work is left, null while some is. A later stop of the same root moves
-- `stopped_at` forward, adds one to `revision` and clears `cascaded_at`.
--
-- The same file lets a wake be dropped with the reason `task_stopped` (189).
-- This file must contain NO `create extension`, per 005's header.
create table if not exists task_stop (
    org_id       text not null,
    root_job_id  uuid not null,
    stopped_at   timestamptz not null,
    stopped_by   uuid,
    revision     bigint not null default 1,
    cascaded_at  timestamptz,
    -- The last pass that worked this fence, failed or not: passes take the least recently tried first, so fences that
    -- keep failing never hold every place of a pass.
    tried_at     timestamptz,

    constraint task_stop_pk primary key (org_id, root_job_id),
    constraint task_stop_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint task_stop_root_fk foreign key (org_id, root_job_id)
        references job (org_id, id) on delete cascade
);

create index if not exists task_stop_open_idx on task_stop (org_id, stopped_at) where cascaded_at is null;

alter table task_stop enable row level security;
drop policy if exists org_isolation on task_stop;
create policy org_isolation on task_stop using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

alter table orchestration_wake drop constraint if exists orchestration_wake_reason_check;
alter table orchestration_wake add constraint orchestration_wake_reason_check
    check (reason is null or reason in ('task_done', 'task_archived', 'missing', 'task_stopped'));
