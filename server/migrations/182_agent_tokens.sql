-- Agent tokens (agt_): invoke-only bearers bound to one agent, minted by an admin for a CI secret.
--
-- Only the sha-256 is stored; the token is shown once at issue. The binding is (org_id, agent_id) by a
-- cascading key, so deleting an agent deletes its tokens, and a slug reused by a new agent shares nothing
-- (the token holds the uuid). Disabling an agent revokes its live tokens in the same statement (trigger below);
-- re-enabling never revives one.
create table if not exists agent_token (
    org_id       text not null,
    id           uuid not null default gen_random_uuid(),
    agent_id     uuid not null,
    label        text not null,
    token_hash   bytea not null,
    created_by   uuid,
    created_at   timestamptz not null default now(),
    last_used_at timestamptz,
    expires_at   timestamptz,
    revoked_at   timestamptz,
    constraint agent_token_pk primary key (org_id, id),
    constraint agent_token_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint agent_token_agent_fk foreign key (org_id, agent_id)
        references agent (org_id, id) on delete cascade,
    constraint agent_token_creator_fk foreign key (created_by)
        references app_user (id) on delete set null,
    constraint agent_token_hash_uk unique (token_hash)
);

-- The bearer lookup reads by the unique hash; this serves the per-agent list and the disable trigger.
create index if not exists agent_token_by_agent on agent_token (org_id, agent_id);

alter table agent_token enable row level security;
drop policy if exists org_isolation on agent_token;
create policy org_isolation on agent_token using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

create or replace function agent_token_revoke_on_disable() returns trigger
language plpgsql as $$
begin
    update agent_token set revoked_at = now()
    where org_id = new.org_id and agent_id = new.id and revoked_at is null;
    return new;
end $$;

drop trigger if exists agent_token_revoke_on_disable on agent;
create trigger agent_token_revoke_on_disable after update of enabled on agent
    for each row when (old.enabled and not new.enabled)
    execute function agent_token_revoke_on_disable();
