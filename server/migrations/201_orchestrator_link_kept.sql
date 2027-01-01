-- A task keeps everything below it (201). The link a task started by another task carries (188) no longer clears when
-- the parent row goes: deleting a parent that still has a child is refused, so a child never ends up in no one's
-- subtree. Only retention deletes a task, and it deletes the whole subtree, deepest first (org-retention.ts).
--
-- `no action`, not `restrict`: the organization purge deletes every job in one cascade (org-purge.ts), and `no action`
-- is checked at the end of the statement, when parent and child are both gone.
-- The runner applies every pending migration in one transaction, so the lock the drop takes on `job` is held until
-- the migration commits, whatever the statements after it; a `not valid` add followed by a `validate` would not
-- release it, so this is the plain add. Its validation reads `job` once and probes the primary key for each task
-- that has a link (the index `job_orchestrator_idx` serves no part of it).
-- A link already cleared stays null: the deleted parent's id is stored nowhere, so nothing can be restored.
--
-- This file must contain NO `create extension`, per 005's header.
alter table job drop constraint if exists job_orchestrator_fk;
alter table job add constraint job_orchestrator_fk foreign key (org_id, orchestrator_root_job_id)
    references job (org_id, id) on delete no action;
