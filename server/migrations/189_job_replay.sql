-- Replays (189): a replay is a root job row that re-runs a source task's root turn from the same git state.
--
--   is_replay              true on the replay root, on every later row of its thread (the trigger below) and on the
--                          reviewers it spawns (job-store-reviews.ts); it survives the source's deletion.
--   replay_of              the source task's root; null once the source is deleted.
--   replay_overrides       what the request changed: { executor?, model?, prompt?, skills? }.
--   replay_start_revision  the commit the replay starts from; replay_start_exact: recorded by the source's first
--                          starting claim (true) or derived from a checkpoint header or the PR merge-base (false).
--
-- This file must contain NO `create extension`, per 005's header.
alter table job
    add column if not exists is_replay boolean not null default false,
    add column if not exists replay_of uuid,
    add column if not exists replay_overrides jsonb not null default '{}'::jsonb,
    add column if not exists replay_start_revision text,
    add column if not exists replay_start_exact boolean;

-- Nulls only replay_of: the key's org_id is not null (PostgreSQL 15+, as 059 does).
alter table job add constraint job_replay_of_fk
    foreign key (org_id, replay_of) references job (org_id, id) on delete set null (replay_of);

alter table job add constraint job_replay_ck check (
    (is_replay or (replay_of is null and replay_overrides = '{}'::jsonb
                   and replay_start_revision is null and replay_start_exact is null))
    and ((replay_start_revision is null) = (replay_start_exact is null))
);

-- The replays of one source (the list read) and the FK's delete lookup.
create index if not exists job_replay_of_idx on job (org_id, replay_of) where replay_of is not null;

-- A member row of a thread (root_job_id <> id) is a replay exactly when its root is. A root's own
-- value is the insert's; a reviewer is its own root, so the reviewer insert copies its caller's.
create or replace function job_inherit_is_replay() returns trigger as $$
begin
    new.is_replay := coalesce(
        (select r.is_replay from job r where r.org_id = new.org_id and r.id = new.root_job_id), false);
    return new;
end;
$$ language plpgsql;

drop trigger if exists job_inherit_is_replay on job;
create trigger job_inherit_is_replay
    before insert on job
    for each row
    when (new.root_job_id <> new.id)
    execute function job_inherit_is_replay();
