-- A subtask wakes nobody (209). The trigger of 189 records a wake for every settled run below a task, subtasks included.
-- Left alone it would tell a coordinator twice (once by wait_task, once by a follow-up), would start a repository task
-- again after its run ended, and, because a subtask is stopped when the run that asked for it ends, would wake every
-- coordinator that did not wait for nothing. The asker reads the result in its own run; a result nobody read stays
-- readable with get_task_result. A root with a source (204: source_root_job_id) is a subtask's thread.
--
-- In the database so that the rule also holds while an older replica runs.
-- This file must contain NO `create extension`, per 005's header.
create or replace function job_orchestration_wake() returns trigger as $$
begin
    insert into orchestration_wake (org_id, child_job_id, claim_seq, child_root_job_id, parent_root_job_id, status)
    select j.org_id, j.id, j.claim_seq, r.id, r.orchestrator_root_job_id, j.status
    from job j
    join job r on r.org_id = j.org_id and r.id = j.root_job_id
    where j.org_id = new.org_id
      and j.id = new.id
      and j.review_of is null
      and j.status in ('succeeded', 'failed', 'dead', 'stopped')
      and r.orchestrator_root_job_id is not null
      and r.source_root_job_id is null
    on conflict (org_id, child_job_id, claim_seq) do nothing;
    return null;
end;
$$ language plpgsql;

-- A wake already recorded for a subtask is never delivered.
update orchestration_wake w
set state = 'dropped', settled_at = now()
from job r
where w.state = 'pending'
  and r.org_id = w.org_id
  and r.id = w.child_root_job_id
  and r.source_root_job_id is not null;
