-- Organization subagents (215): prompt files in the OpenCode agent format that every running task of the organization may
-- use, beside the ones a repository keeps. A repository's subagent of the same name wins. Each save adds a version; the
-- run itself keeps the instructions in its command (214), so a deleted row takes nothing from the history of a task.
--
-- Expand only (docs/persistence.md): new tables. This file must contain NO `create extension`, per 005's header.
create table if not exists org_subagent (
    id          uuid        primary key default gen_random_uuid(),
    org_id      text        not null references organization (id) on update cascade on delete cascade,
    name        text        not null,
    enabled     boolean     not null default true,
    version     integer     not null default 1 check (version > 0),
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),

    constraint org_subagent_name_unique unique (org_id, name),
    constraint org_subagent_org_id_unique unique (org_id, id)
);

create table if not exists org_subagent_version (
    org_id       text        not null references organization (id) on update cascade on delete cascade,
    subagent_id  uuid        not null,
    version      integer     not null check (version > 0),
    content      text        not null,
    created_by   uuid        references app_user (id) on delete set null,
    created_at   timestamptz not null default now(),

    constraint org_subagent_version_pk primary key (org_id, subagent_id, version),
    constraint org_subagent_version_subagent_fk foreign key (org_id, subagent_id)
        references org_subagent (org_id, id) on update cascade on delete cascade
);

alter table org_subagent enable row level security;
drop policy if exists org_isolation on org_subagent;
create policy org_isolation on org_subagent using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

alter table org_subagent_version enable row level security;
drop policy if exists org_isolation on org_subagent_version;
create policy org_isolation on org_subagent_version using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));
