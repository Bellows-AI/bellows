-- Task delegation setting (203): whether a repository-free task may call the board to start other tasks.
--   organization.delegation_enabled: true (default) keeps every existing organization as it was; an administrator turns it
--     off under Settings -> Organization. The gateway's token lookup reads it with the attempt (docs/orchestration.md).
-- `organization` is global (no org_id, no row-level policy), so the cross-org token lookup reads it as any other role does.
--
-- An older board and gateway ignore the column: until they are gone, the setting is not enforced.
--
-- This file must contain NO `create extension`, per 005's header.
alter table organization add column if not exists delegation_enabled boolean not null default true;
