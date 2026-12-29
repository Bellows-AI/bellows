-- Read-only runs (199): a saved agent whose runs can write nothing outside their own checkout (docs/gateway-security.md).
--   agent.access: `write` (default) or `read`; a read agent has no workflow, whose steps publish.
--   job.access: the access of the run, fixed when the row is inserted. The database decides it, whatever the insert
--     says: a row takes its thread root's; a root takes the access of the task it replays or reviews, else of its
--     agent, else `write`. A source the insert names and that is not there makes the row `read`: never `write` by default.
--
-- `job.start_revision` (190) changes its meaning on a read-only thread: it is the commit every run of the thread works on.
-- It may be set when the task is created, and any row of the thread may record it on the root, once.
--
-- Two triggers reject. An older release writes neither column and claims only rows that existed before this file or that
-- its own code made, all `write` unless an agent was saved read-only here, so an ordinary upgrade is untouched and the
-- rule on rejecting triggers (docs/persistence.md) holds. After a rollback the claim trigger is what stops an older
-- board, which does not know the column, from running a read-only task with write access: the new claim names the row in
-- `factory.read_only_claim`, as the policy refusal does (084).
--
-- This file must contain NO `create extension`, per 005's header.
alter table agent add column if not exists access text not null default 'write';
alter table agent drop constraint if exists agent_access_ck;
alter table agent add constraint agent_access_ck
    check (access in ('write', 'read') and (access = 'write' or workflow_id is null));

alter table job add column if not exists access text not null default 'write';
alter table job drop constraint if exists job_access_ck;
alter table job add constraint job_access_ck check (access in ('write', 'read'));

create or replace function job_inherit_access() returns trigger
language plpgsql as $$
declare
    source uuid := case when new.root_job_id <> new.id then new.root_job_id
                        else coalesce(new.replay_of, new.review_of) end;
    found_access text;
begin
    if source is not null then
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

drop trigger if exists job_inherit_access on job;
create trigger job_inherit_access before insert on job
    for each row execute function job_inherit_access();

create or replace function job_access_fixed() returns trigger
language plpgsql as $$
begin
    raise exception 'job %: the access of a run cannot change', new.id
        using errcode = '23514', constraint = 'job_access_fixed';
end $$;

drop trigger if exists job_access_fixed on job;
create trigger job_access_fixed before update of access on job
    for each row when (old.access is distinct from new.access) execute function job_access_fixed();

create or replace function job_read_only_claim() returns trigger
language plpgsql as $$
begin
    if current_setting('factory.read_only_claim', true) is distinct from new.id::text then
        raise exception 'job %: a read-only run is claimed only by a board that knows its access', new.id
            using errcode = '23514', constraint = 'job_read_only_claim';
    end if;
    return new;
end $$;

drop trigger if exists job_read_only_claim on job;
create trigger job_read_only_claim before update of claim_seq on job
    for each row when (old.claim_seq is distinct from new.claim_seq and new.access <> 'write')
    execute function job_read_only_claim();
