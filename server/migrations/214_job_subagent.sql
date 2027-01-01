-- The subagent a thread was started as (214): its name, source, path, commit, description and model, on the root row
-- only. The instructions are in the root's command. Never a saved agent (`agent_id`), which changes the bot a run
-- uses and who may continue the thread.
--
-- This file must contain NO `create extension`, per 005's header.
-- Lock: `add column` without a default takes a brief lock on `job`.
alter table job add column if not exists subagent jsonb;
