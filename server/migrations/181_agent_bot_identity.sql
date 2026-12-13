-- Agent bot identity: one app_user per agent (kind 'agent'), no GitHub identity, owned by one organization; its
-- membership row (role 'agent') is what keeps a running agent thread claimable; the connections an admin lends it.
--
-- Expand only: github_user_id loses NOT NULL for a bot, and the identity rule below keeps it required for a human.
-- org_membership_role_ck gains 'agent' while ROLES in core/src/roles.ts stays admin/member on purpose: every role
-- route and type is a human list, and the guard trigger allows 'agent' only for a bot.
--
-- This file must contain NO `create extension`, per 005's header.
alter table app_user add column if not exists kind text not null default 'human';
alter table app_user add column if not exists bot_org_id text;
alter table app_user alter column github_user_id drop not null;

alter table app_user drop constraint if exists app_user_kind_ck;
alter table app_user add constraint app_user_kind_ck check (kind in ('human', 'agent'));
alter table app_user drop constraint if exists app_user_identity_ck;
alter table app_user add constraint app_user_identity_ck check (
    (kind = 'human' and github_user_id is not null and bot_org_id is null)
    or (kind = 'agent' and github_user_id is null and bot_org_id is not null)
);
alter table app_user drop constraint if exists app_user_bot_org_fk;
alter table app_user add constraint app_user_bot_org_fk foreign key (bot_org_id)
    references organization (id) on update cascade on delete cascade;
alter table app_user drop constraint if exists app_user_bot_org_uk;
alter table app_user add constraint app_user_bot_org_uk unique (bot_org_id, id);

-- A bot is named by at most one agent, of its own organization. NO ACTION, like the other keys into agent:
-- deleting an organization removes both sides in one statement.
alter table agent drop constraint if exists agent_bot_fk;
alter table agent add constraint agent_bot_fk foreign key (org_id, bot_user_id)
    references app_user (bot_org_id, id);
alter table agent drop constraint if exists agent_bot_uk;
alter table agent add constraint agent_bot_uk unique (bot_user_id);

alter table org_membership drop constraint if exists org_membership_role_ck;
alter table org_membership add constraint org_membership_role_ck check (role in ('admin', 'member', 'agent'));

create or replace function org_membership_agent_guard() returns trigger language plpgsql as $$
declare
    is_bot boolean;
    owner_org text;
begin
    select u.kind = 'agent', u.bot_org_id into is_bot, owner_org from app_user u where u.id = new.user_id;
    if coalesce(is_bot, false) <> (new.role = 'agent')
       or (coalesce(is_bot, false) and owner_org is distinct from new.org_id) then
        raise exception 'membership of % in % breaks the agent identity rule', new.user_id, new.org_id
            using errcode = '23514', constraint = 'org_membership_agent_ck';
    end if;
    return new;
end $$;
drop trigger if exists org_membership_agent_guard on org_membership;
create trigger org_membership_agent_guard before insert or update of user_id, role, org_id on org_membership
    for each row execute function org_membership_agent_guard();

create or replace function refuse_agent_credential() returns trigger language plpgsql as $$
begin
    if exists (
        select 1 from app_user u
        where u.kind = 'agent' and u.id::text in (to_jsonb(new) ->> 'user_id', to_jsonb(new) ->> 'created_by')
    ) then
        raise exception 'an agent identity holds no credential (%)', tg_table_name
            using errcode = '23514', constraint = 'agent_identity_credential_ck';
    end if;
    return new;
end $$;
drop trigger if exists refuse_agent_credential on session;
create trigger refuse_agent_credential before insert or update of user_id on session
    for each row execute function refuse_agent_credential();
drop trigger if exists refuse_agent_credential on access_token;
create trigger refuse_agent_credential before insert or update of user_id, created_by on access_token
    for each row execute function refuse_agent_credential();
drop trigger if exists refuse_agent_credential on oauth_grant_family;
create trigger refuse_agent_credential before insert or update of user_id on oauth_grant_family
    for each row execute function refuse_agent_credential();
drop trigger if exists refuse_agent_credential on oauth_authorization_code;
create trigger refuse_agent_credential before insert or update of user_id on oauth_authorization_code
    for each row execute function refuse_agent_credential();

-- The connections an admin lends an agent's bot. Only the owner's principal check of the bind queries and of the
-- broker reads it; the grant's secret stays under its owner. Gone with the connection, the agent or the lender.
create table if not exists agent_connection_delegation (
    org_id        text not null,
    agent_id      uuid not null,
    connection_id uuid not null,
    delegated_by  uuid not null references app_user (id) on delete cascade,
    delegated_at  timestamptz not null default now(),

    constraint agent_connection_delegation_pk primary key (org_id, agent_id, connection_id),
    constraint agent_connection_delegation_org_fk foreign key (org_id) references organization (id)
        on update cascade on delete cascade,
    constraint agent_connection_delegation_agent_fk foreign key (org_id, agent_id) references agent (org_id, id)
        on delete cascade,
    constraint agent_connection_delegation_connection_fk foreign key (connection_id)
        references connector_connection (id) on delete cascade
);
create index if not exists agent_connection_delegation_connection_idx
    on agent_connection_delegation (connection_id);

alter table agent_connection_delegation enable row level security;
drop policy if exists org_isolation on agent_connection_delegation;
create policy org_isolation on agent_connection_delegation using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));
