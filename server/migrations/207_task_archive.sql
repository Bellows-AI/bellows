-- Task archive acts (207): one row per thread root on which a PERSON last acted: `archived` is true for an archive and
-- false for an unarchive. The archive cascade (server/src/orchestration/archive-cascade.ts) carries the act to the
-- threads below the root, at any depth (`orchestrator_root_job_id`, 188), and the one rule `archiveAsked`
-- (server/src/db/jobs/task-archive-fence.ts) reads it. `acted_at` is `clock_timestamp()` read after the locks are
-- held; `cascaded_at` only tells the cascade where work is left, null while some is; `tried_at` is the last pass that
-- worked the act, so acts that keep failing never hold every place of a pass. A later act on the same root moves
-- `acted_at` forward, adds one to `revision` and clears `cascaded_at`.
--
-- Two columns on a thread's root row: `archived_from` is the root whose archive took the thread along (null when a
-- person archived it by itself), and `archive_settled_at` is when the thread last followed an act. No backfill: a
-- thread archived before this file counts as archived by a person, and takes nothing along afterwards.
-- This file must contain NO `create extension`, per 005's header.
create table if not exists task_archive (
    org_id       text not null,
    root_job_id  uuid not null,
    archived     boolean not null,
    acted_at     timestamptz not null,
    acted_by     uuid,
    revision     bigint not null default 1,
    cascaded_at  timestamptz,
    tried_at     timestamptz,

    constraint task_archive_pk primary key (org_id, root_job_id),
    constraint task_archive_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint task_archive_root_fk foreign key (org_id, root_job_id)
        references job (org_id, id) on delete cascade
);

create index if not exists task_archive_open_idx on task_archive (org_id, acted_at) where cascaded_at is null;

alter table task_archive enable row level security;
drop policy if exists org_isolation on task_archive;
create policy org_isolation on task_archive using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

alter table job add column if not exists archived_from uuid;
alter table job add column if not exists archive_settled_at timestamptz;
