-- A subtask uses its asker's slot (212): one subtask at a time per asker, as a declared review does. No running limit counts
-- or refuses a running row that has `asker_slot`; the row is marked when it is claimed (the claim's `slotsFor`).
--   job.asker_slot   a running row that uses the slot of the run in `asked_by_job_id`. Never true outside `running`: the
--                    trigger below clears it when the row leaves that status, so a queued row claimed by an older
--                    replica (which does not know the column) is an ordinary run that every replica counts.
--   job_asker_slot_idx  one such row per asker, whatever two replicas do.
--
-- `bellows_global_running` and `bellows_global_admission_slot` skip such a row. A slot NUMBER an older replica gave to one is
-- still taken (the numbers are unique, 081). `bellows_admission_occupancy` feeds the metrics only and stays: it counts these rows.
--
-- `create or replace` drops the pinned search_path, so it is set again as 151 does, and `security definer` is stated: the
-- global count spans every organization, which the caller's row-level policy hides. The functions stay owned by
-- bellows_cross_org (replacing keeps the owner and the grants).
--
-- This file must contain NO `create extension`, per 005's header.
-- Lock: `add column` with a constant default and one partial unique index take a brief lock on `job`; the index covers no row yet.
alter table job add column if not exists asker_slot boolean not null default false;

create unique index if not exists job_asker_slot_idx on job (org_id, asked_by_job_id)
    where status = 'running' and asker_slot;

create or replace function job_asker_slot_release() returns trigger
language plpgsql as $$
begin
    new.asker_slot := false;
    return new;
end
$$;

drop trigger if exists job_asker_slot_release on job;
create trigger job_asker_slot_release before update of status on job
    for each row when (old.status = 'running' and new.status <> 'running' and new.asker_slot)
    execute function job_asker_slot_release();

create or replace function bellows_global_running() returns integer
language sql stable security definer as $$
    select count(*)::integer from job where status = 'running' and review_of is null and not asker_slot
$$;

create or replace function bellows_global_admission_slot(p_limit integer) returns integer
language plpgsql volatile security definer as $$
declare
    pending uuid[];
    tried integer[];
    got integer;
    s integer;
    moved uuid;
begin
    if p_limit is null or p_limit < 1 then
        raise exception 'the global budget must be a positive integer, got %', p_limit;
    end if;
    -- The rows that count and the rows to move leave a subtask on its asker's slot out; the numbers already taken
    -- do not, since an older replica may have given one a number.
    select coalesce(array_agg(id) filter (
               where not asker_slot and (admission_slot_global is null or admission_slot_global > p_limit)), '{}'),
           coalesce(array_agg(admission_slot_global) filter (where admission_slot_global <= p_limit), '{}'),
           count(*) filter (where not asker_slot)
      into pending, tried, s
      from job where status = 'running' and review_of is null;
    if s >= p_limit then
        return null;
    end if;
    for i in 0 .. cardinality(pending) loop
        got := null;
        for candidate in 1 .. p_limit loop
            continue when candidate = any(tried);
            tried := tried || candidate;
            continue when not pg_try_advisory_xact_lock(hashtextextended('admission:global::' || candidate, 0));
            continue when exists (
                select 1 from job
                where status = 'running' and review_of is null and admission_slot_global = candidate
            );
            got := candidate;
            exit;
        end loop;
        if got is null or i = cardinality(pending) then
            return got;
        end if;
        update job set admission_slot_global = got
        where id = (
            select id from job
            where id = pending[i + 1] and status = 'running' and review_of is null and not asker_slot
              and (admission_slot_global is null or admission_slot_global > p_limit)
            for update skip locked
        )
        returning id into moved;
        if moved is null then
            return null;
        end if;
    end loop;
    return null;
end
$$;

do $$
declare
    f text;
begin
    foreach f in array array['bellows_global_running()', 'bellows_global_admission_slot(integer)'] loop
        execute format('alter function %s set search_path = pg_catalog, %I, pg_temp', f, current_schema());
    end loop;
end
$$;
