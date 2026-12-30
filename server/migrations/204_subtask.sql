-- Subtasks (204): a task that has a repository starts a read-only run that reads the files of its own volume.
--   job.source_root_job_id   on a thread root: the thread whose volume the thread reads (at /source, read-only). Fixed.
--   job.asked_by_job_id      on a run: the RUN that asked for it, null when a person did. A run the board starts by
--                            itself to continue another one keeps its asker. Fixed. The asker cascade
--                            (server/src/orchestration/asker-cascade.ts) ends the run with its asker. No foreign key: an
--                            asker that is not found proves nothing, and both rows go with their tree (docs/retention.md).
--   job.source_identity      on a root: the text the driver reports for the source volume at its first mount; the board
--                            never interprets it. A different one is a replaced volume.
--   job.source_replaced_job_id, source_replaced_claim_seq
--                            on a root: the attempt that reported the replacement. A repeat of its call answers
--                            `replaced` again, and a checkpoint of an attempt before it is never offered.
--   job.source_fingerprint   on a run: the first digest of the source the run holds (or `failed`).
--   job.asker_tried_at       on a run: when the asker cascade last tried to end it, a failed try included: the least recently
--                            tried first, so a run that keeps failing never holds the front of every pass.
--   job.source_changed       on a run: `yes`, `no` or `unknown`, the verdict's answer to "did the files change".
--
-- A root with a source is always `read` (199's job_inherit_access).
--
-- One trigger rejects: a claim of a row whose thread has a source must name the row in `factory.subtask_claim`, as 199's
-- `factory.read_only_claim` does for its rows. An older board knows neither the column nor the marker and would hand a
-- subtask out without its source. No older release makes such a row, so the rule on rejecting triggers
-- (docs/persistence.md) holds, for the reason 199 gives.
--
-- This file must contain NO `create extension`, per 005's header.
-- Lock: `add column` without a default and the two partial indexes below take a brief lock on `job` (the indexes are built
-- in this transaction, as 188, 191 and 192 build theirs): writes to `job` wait while they are built. The migration reads
-- no rows and rewrites none; the indexes cover only the rows that name a source or an asker, none yet.
alter table job
    add column if not exists source_root_job_id uuid,
    add column if not exists asked_by_job_id uuid,
    add column if not exists source_identity text,
    add column if not exists source_replaced_job_id uuid,
    add column if not exists source_replaced_claim_seq bigint,
    add column if not exists source_fingerprint text,
    add column if not exists source_changed text,
    add column if not exists asker_tried_at timestamptz;

alter table job drop constraint if exists job_source_changed_ck;
alter table job add constraint job_source_changed_ck check (source_changed in ('yes', 'no', 'unknown'));

-- Unfinished runs whose asker may have ended: the asker cascade's page.
create index if not exists job_asked_by_idx on job (org_id, asked_by_job_id) where asked_by_job_id is not null;
-- The runs that read a thread's volume: the keep-the-volume check.
create index if not exists job_source_root_idx on job (org_id, source_root_job_id) where source_root_job_id is not null;

create or replace function job_inherit_access() returns trigger
language plpgsql as $$
declare
    source uuid := case when new.root_job_id <> new.id then new.root_job_id
                        else coalesce(new.replay_of, new.review_of) end;
    found_access text;
begin
    if new.root_job_id = new.id and new.source_root_job_id is not null then
        found_access := 'read';
    elsif source is not null then
        select r.access into found_access
        from job s join job r on r.org_id = s.org_id and r.id = s.root_job_id
        where s.org_id = new.org_id and s.id = source;
    elsif new.agent_id is not null then
        select a.access into found_access from agent a where a.org_id = new.org_id and a.id = new.agent_id;
    else
        found_access := 'write';
    end if;
    new.access := coalesce(found_access, 'read');
    return new;
end $$;

create or replace function job_source_fixed() returns trigger
language plpgsql as $$
begin
    raise exception 'job %: the source and the asker of a run cannot change', new.id
        using errcode = '23514', constraint = 'job_source_fixed';
end $$;

drop trigger if exists job_source_fixed on job;
create trigger job_source_fixed before update of source_root_job_id, asked_by_job_id on job
    for each row when (old.source_root_job_id is distinct from new.source_root_job_id
                       or old.asked_by_job_id is distinct from new.asked_by_job_id)
    execute function job_source_fixed();

create or replace function job_subtask_claim() returns trigger
language plpgsql as $$
begin
    if current_setting('factory.subtask_claim', true) is distinct from new.id::text
       and exists (select 1 from job r where r.org_id = new.org_id and r.id = new.root_job_id
                   and r.source_root_job_id is not null) then
        raise exception 'job %: a subtask is claimed only by a board that knows its source', new.id
            using errcode = '23514', constraint = 'job_subtask_claim';
    end if;
    return new;
end $$;

drop trigger if exists job_subtask_claim on job;
create trigger job_subtask_claim before update of claim_seq on job
    for each row when (old.claim_seq is distinct from new.claim_seq and new.access <> 'write')
    execute function job_subtask_claim();
