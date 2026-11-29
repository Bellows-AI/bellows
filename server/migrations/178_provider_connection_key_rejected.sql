-- A provider connection whose key the provider refused cannot run (docs/workspace.md): a run's auth refusal or a live
-- key check that answered "refused" stamps it, a key replacement or a passing check clears it. The message is the
-- provider's, length-capped and with key-like tokens redacted before it is stored; it is never the key.
--
-- This file must contain NO `create extension`, per 005's header.
alter table provider_connection add column if not exists key_rejected_at timestamptz;
alter table provider_connection add column if not exists key_rejected_message text;

-- Which connection's key a claim put in the agent's auth slot, and that key's version (docs/workspace.md): written by
-- every claim, null when the key did not come from exactly one connection (a pasted or referenced key, an env value).
-- A run the provider refused marks exactly that connection and only while it still holds that version, so a refusal is
-- never pinned on a connection that did not supply the key, nor on a key replaced since.
alter table job add column if not exists provider_key_connection_id uuid;
alter table job add column if not exists provider_key_version text;
