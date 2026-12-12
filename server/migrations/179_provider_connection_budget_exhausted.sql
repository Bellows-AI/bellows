-- A provider connection whose budget or credit the provider reported used up cannot run (docs/workspace.md): a run
-- handed back after a spend refusal stamps it, a key replacement or a passing check clears it. The message is the
-- provider's, length-capped and with key-like tokens redacted before it is stored; it is never the key.
--
-- This file must contain NO `create extension`, per 005's header.
alter table provider_connection add column if not exists budget_exhausted_at timestamptz;
alter table provider_connection add column if not exists budget_exhausted_message text;
