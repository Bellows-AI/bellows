-- Logical requests (198). A request is one create, follow-up or retry; its id is the id of the FIRST run it made.
--   request_job_id: that first run, on a run the board queued to continue the request (a workflow successor, an
--     orchestration wake, a declared review). Null: this run started a request of its own.
--   request_parent_root_job_id: the thread of the task that asked, on the request's first run. Null: a person or the
--     board asked, or the row is older than this file.
-- No foreign key, as parent_job_id and root_job_id have none (022).
--
-- This file must contain NO `create extension`, per 005's header.
alter table job add column if not exists request_job_id uuid;
alter table job add column if not exists request_parent_root_job_id uuid;
