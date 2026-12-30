-- Typed results of a request (205). A request (198) is one create, follow-up or retry; its id is the id of its FIRST run.
--   job.expected_result: the schema the asker requires (`result/v1`), on a request's first run; null when none is.
--   result_submission: what a run submitted, one row per (run, claim sequence). A later submission of the same claim
--     replaces it while the run runs; a claim the run no longer holds keeps its row and is never read.
--   request_result: the request's final result, written once by a deferred trigger in the transaction that settles the last
--     run of the request: the run and claim that produced it, the execution status, the state (`submitted`, `none`,
--     `contract_error`) and the payload. A trigger refuses an update.
--
-- request_result_producer answers the run whose claim answers a request, or null while the request is not over: another run
-- of it is unfinished, its thread has an open PR wait or a pending wake, or a task below it is unfinished. The trigger and the
-- board's pass over leftovers (server/src/orchestration/result-pass.ts) both ask it, so a row is written by one rule.
-- request_result_write never raises: a failure writes a `none` row with the reason `internal` and warns, because the
-- settle that fired it must not fail; an error that passes writes nothing and leaves the request to the pass.
--
-- Expand only (docs/persistence.md): a nullable column, new tables and functions, a trigger that writes only here.
-- This file must contain NO `create extension`, per 005's header.
--   job.result_tried_at: on a request's first run, when the pass over leftovers last tried to write its result, a failed try
--     included: the least recently tried first, so a request that keeps failing never holds the front of every pass.
alter table job add column if not exists expected_result text;
alter table job add column if not exists result_tried_at timestamptz;
alter table job drop constraint if exists job_expected_result_ck;
alter table job add constraint job_expected_result_ck
    check (expected_result is null or char_length(expected_result) between 1 and 64) not valid;

create index if not exists job_request_idx on job (org_id, request_job_id) where request_job_id is not null;
create index if not exists job_request_asked_idx on job (org_id, created_at)
    where request_parent_root_job_id is not null or expected_result is not null;

create table if not exists result_submission (
    org_id     text        not null,
    job_id     uuid        not null,
    claim_seq  bigint      not null,
    schema     text        not null,
    payload    jsonb       not null,
    size_bytes integer     not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),

    constraint result_submission_pk primary key (org_id, job_id, claim_seq),
    constraint result_submission_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint result_submission_job_fk foreign key (org_id, job_id)
        references job (org_id, id) on delete cascade,
    constraint result_submission_schema_ck check (char_length(schema) between 1 and 64),
    constraint result_submission_payload_ck check (jsonb_typeof(payload) = 'object'),
    constraint result_submission_size_ck check (size_bytes between 2 and 65536)
);

alter table result_submission enable row level security;
drop policy if exists org_isolation on result_submission;
create policy org_isolation on result_submission using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

create table if not exists request_result (
    org_id         text        not null,
    request_job_id uuid        not null,
    job_id         uuid        not null,
    claim_seq      bigint      not null,
    status         text        not null,
    state          text        not null,
    reason         text,
    schema         text,
    payload        jsonb,
    created_at     timestamptz not null default now(),

    constraint request_result_pk primary key (org_id, request_job_id),
    constraint request_result_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint request_result_request_fk foreign key (org_id, request_job_id)
        references job (org_id, id) on delete cascade,
    constraint request_result_job_fk foreign key (org_id, job_id)
        references job (org_id, id) on delete cascade,
    constraint request_result_status_ck check (status in ('succeeded', 'failed', 'dead', 'stopped')),
    constraint request_result_state_ck check (state in ('submitted', 'none', 'contract_error')),
    constraint request_result_reason_ck check (reason is null or reason in ('missing', 'schema', 'internal')),
    constraint request_result_shape_ck check (
        (state = 'submitted') = (payload is not null and schema is not null)
        and (state <> 'submitted' or reason is null)
        and (state <> 'contract_error' or reason in ('missing', 'schema'))
    )
);

-- A deletion of a run (retention, a removed thread) finds its rows by the producing run.
create index if not exists request_result_job_idx on request_result (org_id, job_id);

alter table request_result enable row level security;
drop policy if exists org_isolation on request_result;
create policy org_isolation on request_result using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

create or replace function request_result_immutable() returns trigger language plpgsql as $$
begin
    raise exception 'request_result rows are written once' using errcode = 'restrict_violation';
end;
$$;

drop trigger if exists request_result_immutable on request_result;
create trigger request_result_immutable before update on request_result
    for each row execute function request_result_immutable();

-- The run whose submission answers the request: the newest run that is no review and has an agent. A step with `agent: false`
-- (the merge-conflict repair's `verify`) launches none and can submit nothing, so it never answers for the request; an agent
-- step followed by another agent step still does not answer for the earlier one. Null when no run of it has ended.
create or replace function request_result_agent_run(p_org text, p_request uuid) returns uuid
language sql stable as $$
    select r.id
    from job r
    join job root on root.org_id = r.org_id and root.id = r.root_job_id
    where r.org_id = p_org and (r.id = p_request or r.request_job_id = p_request) and r.review_of is null
      and r.status in ('succeeded', 'failed', 'dead', 'stopped')
      and coalesce((
          select (n.node ->> 'agent') <> 'false'
          from jsonb_array_elements(case when jsonb_typeof(root.workflow_snapshot -> 'nodes') = 'array'
                                         then root.workflow_snapshot -> 'nodes' else '[]'::jsonb end) as n (node)
          where n.node ->> 'name' = r.workflow_node
          limit 1
      ), true)
    order by r.created_at desc, r.id desc
    limit 1
$$;

-- The last run of the request, whose status it ends in, or null while it is not over or nothing records its answer.
create or replace function request_result_producer(p_org text, p_request uuid) returns uuid
language plpgsql stable as $$
declare
    first_run record;
    producer record;
begin
    select id, root_job_id, request_parent_root_job_id, expected_result into first_run
    from job where org_id = p_org and id = p_request;
    if not found then
        return null;
    end if;
    -- Another run of the request is unfinished (a workflow step, a wake's continuation, a review).
    if exists (
        select 1 from job r
        where r.org_id = p_org and (r.id = p_request or r.request_job_id = p_request)
          and r.status in ('queued', 'running', 'standby')
    ) then
        return null;
    end if;
    -- The thread goes on through a PR wait or a wake of a task below it that has not been delivered.
    if exists (
        select 1 from workflow_wait w
        where w.org_id = p_org and w.root_job_id = first_run.root_job_id
          and w.completed_at is null and w.cancelled_at is null
    ) or exists (
        select 1 from orchestration_wake w
        where w.org_id = p_org and w.parent_root_job_id = first_run.root_job_id and w.state = 'pending'
    ) then
        return null;
    end if;
    -- A task below the thread, at any depth, is unfinished.
    if exists (
        with recursive below (id) as (
            select r.id from job r
            where r.org_id = p_org and r.orchestrator_root_job_id = first_run.root_job_id
            union
            select r.id from job r join below b on r.org_id = p_org and r.orchestrator_root_job_id = b.id
        )
        select 1 from job c join below b on c.root_job_id = b.id
        where c.org_id = p_org and c.status in ('queued', 'running', 'standby')
    ) then
        return null;
    end if;
    -- The run that answers is the newest one that is no review.
    select r.id, r.claim_seq into producer from job r
    where r.org_id = p_org and (r.id = p_request or r.request_job_id = p_request) and r.review_of is null
      and r.status in ('succeeded', 'failed', 'dead', 'stopped')
    order by r.created_at desc, r.id desc
    limit 1;
    if not found then
        return null;
    end if;
    if first_run.request_parent_root_job_id is null and first_run.expected_result is null and not exists (
        select 1 from job a join result_submission s on s.org_id = a.org_id and s.job_id = a.id and s.claim_seq = a.claim_seq
        where a.org_id = p_org and a.id = request_result_agent_run(p_org, p_request)
    ) then
        return null;
    end if;
    return producer.id;
end;
$$;

-- Writes the request's final row when it is over; true when this call wrote it. Never raises. The row's run and status are
-- the last run's; its payload is the submission of the newest run that has an agent, under the claim that run ended on.
-- An error that passes (a deadlock, a serialization failure, a busy row, a lack of resources) writes nothing: the request
-- is left to the pass over leftovers. Any other error writes a `none` row with the reason `internal` and warns.
create or replace function request_result_write(p_org text, p_request uuid) returns boolean
language plpgsql as $$
declare
    producer uuid;
begin
    begin
        producer := request_result_producer(p_org, p_request);
        if producer is null then
            return false;
        end if;
        insert into request_result (org_id, request_job_id, job_id, claim_seq, status, state, reason, schema, payload)
        select p_org, p_request, j.id, j.claim_seq, j.status,
               case when s.job_id is not null and (f.expected_result is null or f.expected_result = s.schema)
                        then 'submitted'
                    when s.job_id is not null or (f.expected_result is not null and j.status = 'succeeded')
                        then 'contract_error'
                    else 'none' end,
               case when s.job_id is not null and f.expected_result is not null and f.expected_result <> s.schema
                        then 'schema'
                    when s.job_id is null and f.expected_result is not null and j.status = 'succeeded'
                        then 'missing' end,
               case when s.job_id is not null and (f.expected_result is null or f.expected_result = s.schema)
                        then s.schema end,
               case when s.job_id is not null and (f.expected_result is null or f.expected_result = s.schema)
                        then s.payload end
        from job j
        join job f on f.org_id = j.org_id and f.id = p_request
        left join job a on a.org_id = j.org_id and a.id = request_result_agent_run(p_org, p_request)
        left join result_submission s on s.org_id = a.org_id and s.job_id = a.id and s.claim_seq = a.claim_seq
        where j.org_id = p_org and j.id = producer
        on conflict (org_id, request_job_id) do nothing;
        return found;
    exception when others then
        raise warning 'request_result_write % %: % (%)', p_org, p_request, sqlerrm, sqlstate;
        if sqlstate in ('40001', '40P01', '55P03') or sqlstate like '53%' then
            return false;
        end if;
        begin
            insert into request_result (org_id, request_job_id, job_id, claim_seq, status, state, reason)
            select p_org, p_request, j.id, j.claim_seq, j.status, 'none', 'internal'
            from job j where j.org_id = p_org and j.id = producer
            on conflict (org_id, request_job_id) do nothing;
            return found;
        exception when others then
            return false;
        end;
    end;
end;
$$;

create or replace function job_request_result() returns trigger language plpgsql as $$
begin
    perform request_result_write(new.org_id, coalesce(new.request_job_id, new.id));
    return null;
end;
$$;

drop trigger if exists job_request_result on job;
create constraint trigger job_request_result
    after update of status on job
    deferrable initially deferred
    for each row
    when (old.status is distinct from new.status and new.status in ('succeeded', 'failed', 'dead', 'stopped'))
    execute function job_request_result();
