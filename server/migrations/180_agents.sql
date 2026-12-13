-- Agents: a saved, reusable task configuration the board starts from outside events, and the invocations
-- that start them. Columns the later slices fill are present and nullable: `bot_user_id` (the bot-identity slice adds the
-- foreign key to app_user and the writer). `agent_thread_link` is created by the invoke slice's migration.
--
-- `workflow_id` carries no foreign key, like `job.workflow_id` (027): a workflow can be edited or deleted after the
-- agent was saved, and the invoke slice re-validates at invoke time. A workflow is present exactly when its parameter map is.
-- Foreign keys into `agent` use NO ACTION: deleting an organization cascades to both sides in one statement, and
-- the store maps a violation on removal to `in_use`.
--
-- `agent_invocation.root_job_id` is indexed, not unique: every follow-up of a thread adds an invocation that
-- names the same root job.
--
-- This file must contain NO `create extension`, per 005's header.
create table if not exists agent (
    org_id          text not null,
    id              uuid not null default gen_random_uuid(),
    slug            text not null,
    name            text not null,
    description     text not null default '',
    prompt_template text not null,
    params          jsonb not null default '[]'::jsonb,
    workflow_id     uuid,
    param_map       jsonb,
    repos           text[] not null,
    repo            text not null,
    base_branch     text,
    executor        text not null,
    skills          text[] not null default '{}',
    model           text,
    bot_user_id     uuid,
    enabled         boolean not null default true,
    created_by      uuid references app_user (id) on delete set null,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),

    constraint agent_pk primary key (org_id, id),
    constraint agent_org_fk foreign key (org_id) references organization (id) on update cascade on delete cascade,
    constraint agent_slug_uk unique (org_id, slug),
    constraint agent_slug_ck check (
        slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'
        and slug !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ),
    constraint agent_repos_ck check (cardinality(repos) between 1 and 20 and repo = any (repos)),
    constraint agent_params_ck check (jsonb_typeof(params) = 'array'),
    constraint agent_workflow_ck check ((workflow_id is null) = (param_map is null))
);

alter table agent enable row level security;
drop policy if exists org_isolation on agent;
create policy org_isolation on agent using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

create table if not exists agent_invocation (
    org_id              text not null,
    id                  uuid not null default gen_random_uuid(),
    agent_id            uuid not null,
    source              text not null,
    source_ref          text,
    dedupe_key          text not null,
    request_fingerprint text not null,
    input               jsonb not null default '{}'::jsonb,
    reply_target        jsonb,
    actor               jsonb not null default '{}'::jsonb,
    root_job_id         uuid,
    created_at          timestamptz not null default now(),
    updated_at          timestamptz not null default now(),

    constraint agent_invocation_pk primary key (org_id, id),
    constraint agent_invocation_org_fk foreign key (org_id) references organization (id)
        on update cascade on delete cascade,
    constraint agent_invocation_agent_fk foreign key (org_id, agent_id) references agent (org_id, id),
    constraint agent_invocation_job_fk foreign key (org_id, root_job_id) references job (org_id, id)
        on delete cascade,
    constraint agent_invocation_source_ck check (
        source in ('api', 'github_action', 'github_comment', 'ui', 'linear_comment')
    ),
    constraint agent_invocation_dedupe_uk unique (org_id, agent_id, source, dedupe_key),
    constraint agent_invocation_input_ck check (jsonb_typeof(input) = 'object'),
    constraint agent_invocation_reply_ck check (reply_target is null or jsonb_typeof(reply_target) = 'object'),
    constraint agent_invocation_actor_ck check (jsonb_typeof(actor) = 'object')
);

create index if not exists agent_invocation_job_idx on agent_invocation (org_id, root_job_id)
    where root_job_id is not null;
create index if not exists agent_invocation_agent_idx on agent_invocation (org_id, agent_id, created_at desc);

alter table agent_invocation enable row level security;
drop policy if exists org_isolation on agent_invocation;
create policy org_isolation on agent_invocation using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

alter table job add column if not exists agent_id uuid;
alter table job add column if not exists agent_snapshot jsonb;
alter table job drop constraint if exists job_agent_fk;
alter table job add constraint job_agent_fk foreign key (org_id, agent_id) references agent (org_id, id);
alter table job drop constraint if exists job_agent_pair_ck;
alter table job add constraint job_agent_pair_ck check ((agent_id is null) = (agent_snapshot is null));
create index if not exists job_agent_idx on job (org_id, agent_id) where agent_id is not null;
