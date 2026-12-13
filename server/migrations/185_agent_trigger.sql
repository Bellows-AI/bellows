-- 185: comment triggers of an agent and the durable queue of commands GitHub could not confirm yet.
create table if not exists agent_trigger (
    org_id         text not null,
    id             uuid not null default gen_random_uuid(),
    agent_id       uuid not null,
    kind           text not null,
    on_target      text not null,
    repos          text[] not null,
    command        text not null,
    min_permission text not null default 'write',
    enabled        boolean not null default true,
    created_by     uuid references app_user (id) on delete set null,
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now(),

    constraint agent_trigger_pk primary key (org_id, id),
    constraint agent_trigger_org_fk foreign key (org_id) references organization (id)
        on update cascade on delete cascade,
    constraint agent_trigger_agent_fk foreign key (org_id, agent_id) references agent (org_id, id)
        on delete cascade,
    constraint agent_trigger_target_ck check (on_target in ('pr', 'issue', 'both')),
    constraint agent_trigger_permission_ck check (min_permission in ('read', 'triage', 'write', 'maintain', 'admin')),
    constraint agent_trigger_repos_ck check (cardinality(repos) between 1 and 20),
    constraint agent_trigger_command_ck check (command ~ '^[a-z0-9][a-z0-9-]{0,62}$')
);

create index if not exists agent_trigger_match_idx on agent_trigger (org_id, kind, command) where enabled;
create index if not exists agent_trigger_agent_idx on agent_trigger (org_id, agent_id);

alter table agent_trigger enable row level security;
drop policy if exists org_isolation on agent_trigger;
create policy org_isolation on agent_trigger using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

create table if not exists agent_trigger_pending (
    org_id          text not null,
    id              uuid not null default gen_random_uuid(),
    comment_id      bigint not null,
    event           jsonb not null,
    attempts        integer not null default 0,
    next_attempt_at timestamptz,
    claim_token     uuid,
    claimed_until   timestamptz,
    last_error      text,
    created_at      timestamptz not null default now(),

    constraint agent_trigger_pending_pk primary key (org_id, id),
    constraint agent_trigger_pending_org_fk foreign key (org_id) references organization (id)
        on update cascade on delete cascade,
    constraint agent_trigger_pending_comment_uk unique (org_id, comment_id),
    constraint agent_trigger_pending_event_ck check (jsonb_typeof(event) = 'object')
);

create index if not exists agent_trigger_pending_due_idx on agent_trigger_pending (org_id, next_attempt_at);

alter table agent_trigger_pending enable row level security;
drop policy if exists org_isolation on agent_trigger_pending;
create policy org_isolation on agent_trigger_pending using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));
