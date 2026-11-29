-- A provider connection whose key the provider refused cannot run (docs/workspace.md): a run's auth refusal or a live
-- key check that answered "refused" stamps it, a key replacement or a passing check clears it. The message is the
-- provider's, length-capped and with key-like tokens redacted before it is stored; it is never the key.
--
-- This file must contain NO `create extension`, per 005's header.
alter table provider_connection add column if not exists key_rejected_at timestamptz;
alter table provider_connection add column if not exists key_rejected_message text;
