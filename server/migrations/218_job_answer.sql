-- The run's full final answer: the agent's last message with its line breaks, beside the one-line `summary` (028).
-- Nullable, and null is UNMEASURED: no read, no final text, or a row older than this file. The completing route
-- bounds it; only the detail reads select it. This file must contain NO `create extension`, per 005's header.
alter table job add column if not exists answer text;
