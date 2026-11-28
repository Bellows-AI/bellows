-- A deactivated provider connection keeps its key but cannot run: a new task naming one of its executors is refused,
-- a queued task waits (docs/workspace.md). `deactivated_by` is the member who did it; both clear on reactivation.
-- Whether a provider is allowed at all is computed from the deployment's policy, never stored.
--
-- This file must contain NO `create extension`, per 005's header.
alter table provider_connection add column if not exists deactivated_at timestamptz;
alter table provider_connection add column if not exists deactivated_by uuid;
