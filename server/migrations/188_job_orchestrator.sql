-- Orchestration (188): the root of the task that started this task through the board's task principal, on the child's
-- ROOT row only; null for a task a person or an agent started. Removing the parent thread keeps the child and drops the
-- link. Depth and fan-out caps are enforced at create (server/src/db/jobs/job-store-orchestration.ts).
--
-- This file must contain NO `create extension`, per 005's header.
alter table job add column if not exists orchestrator_root_job_id uuid;

alter table job drop constraint if exists job_orchestrator_fk;
alter table job add constraint job_orchestrator_fk foreign key (org_id, orchestrator_root_job_id)
    references job (org_id, id) on delete set null (orchestrator_root_job_id);

create index if not exists job_orchestrator_idx on job (org_id, orchestrator_root_job_id)
    where orchestrator_root_job_id is not null;
