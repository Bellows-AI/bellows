-- Tokens per thread (206): what the runs of one thread reported, beside the organization's per-day `org_token_usage`
-- (plan-allowances.ts `recordTokenUsage` adds to both in the transaction that stores the points). The spend of a tree is
-- the sum over its threads (job-store-orchestration.ts). Counting starts with this file: running trees begin at zero.
-- The row goes with its thread. This file must contain NO `create extension`, per 005's header.
create table if not exists task_token_usage (
    org_id       text   not null,
    root_job_id  uuid   not null,
    tokens       bigint not null default 0,

    constraint task_token_usage_pk primary key (org_id, root_job_id),
    constraint task_token_usage_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint task_token_usage_root_fk foreign key (org_id, root_job_id)
        references job (org_id, id) on delete cascade
);

alter table task_token_usage enable row level security;
drop policy if exists org_isolation on task_token_usage;
create policy org_isolation on task_token_usage using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));
