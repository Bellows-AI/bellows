-- 196: an organization's Jira connection, made by an admin with an Atlassian service account's scoped API
-- token (docs/connections.md). The token lives in the secret store (`secret_ref`, `secret_version`), the
-- service account's email in `email`; `principal_user_id`, `grant_id` and `api_token` stay null.
-- `rejected_at` is set when Jira answers the gateway 401 or 403 and cleared by a rotation.
-- This file must contain NO `create extension`, per 005's header.
alter table connector_connection drop constraint if exists connector_connection_credential_check;
alter table connector_connection add constraint connector_connection_credential_check
    check (credential in ('legacy_api_token', 'oauth_grant', 'service_account'));
alter table connector_connection add column if not exists secret_ref text;
alter table connector_connection add column if not exists secret_version text;
alter table connector_connection add column if not exists rejected_at timestamptz;
alter table connector_connection add column if not exists created_by uuid
    references app_user (id) on delete set null;
alter table connector_connection drop constraint if exists connector_connection_service_account_shape;
alter table connector_connection add constraint connector_connection_service_account_shape
    check (credential <> 'service_account'
           or (principal_user_id is null and grant_id is null and api_token is null
               and (status <> 'active' or (secret_ref is not null and secret_version is not null))));
create unique index if not exists connector_connection_org_site_uk
    on connector_connection (org_id, provider, lower(site))
    where status = 'active' and credential = 'service_account';
