-- Agent invocations (184): the source link of an agent thread. A link ties a GitHub issue or pull request
-- to the root task started for it, while the thread is open (`closed_at` null). The invoke transaction writes it
-- when the caller supplies one; routing on it and closing it belong to the linked-follow-ups slice.
-- `kind` reserves `linear_issue` for a later source. `repo` is stored lower-case.
--
-- This file must contain NO `create extension`, per 005's header.
create table if not exists agent_thread_link (
    org_id        text not null,
    id            uuid not null default gen_random_uuid(),
    agent_id      uuid not null,
    kind          text not null,
    repo          text not null,
    number        integer not null,
    root_job_id   uuid not null,
    invocation_id uuid,
    created_at    timestamptz not null default now(),
    closed_at     timestamptz,

    constraint agent_thread_link_pk primary key (org_id, id),
    constraint agent_thread_link_org_fk foreign key (org_id) references organization (id)
        on update cascade on delete cascade,
    constraint agent_thread_link_agent_fk foreign key (org_id, agent_id) references agent (org_id, id),
    constraint agent_thread_link_job_fk foreign key (org_id, root_job_id) references job (org_id, id)
        on delete cascade,
    constraint agent_thread_link_invocation_fk foreign key (org_id, invocation_id)
        references agent_invocation (org_id, id) on delete cascade,
    constraint agent_thread_link_kind_ck check (kind in ('github_issue', 'github_pr', 'linear_issue')),
    constraint agent_thread_link_number_ck check (number > 0),
    constraint agent_thread_link_repo_ck check (repo = lower(repo))
);

create unique index if not exists agent_thread_link_open_uk
    on agent_thread_link (org_id, agent_id, kind, repo, number) where closed_at is null;
create index if not exists agent_thread_link_job_idx on agent_thread_link (org_id, root_job_id);

alter table agent_thread_link enable row level security;
drop policy if exists org_isolation on agent_thread_link;
create policy org_isolation on agent_thread_link using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));
