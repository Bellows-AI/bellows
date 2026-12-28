-- Removes batches (059-068, 126, 141, 153, 157, 172, 183, 192): a plan of staged parallel tasks run by a board
-- scheduler. Every batch table, function and trigger goes; a task is a thread of ordinary jobs again.
--
-- Decisions:
--   * Jobs stay. A job that belonged to a batch is an ordinary job of an ordinary thread: finished work stays finished
--     and visible in its thread, only the batch rows and the links to them go. A pending task that never got a thread
--     has no job and vanishes with its batch.
--   * A thread still queued or running at the upgrade continues as an ordinary task. The claim read the base branch of
--     a batch task from its frozen batch target, before the root job's own `base_branch` (120), so that branch is copied
--     onto the thread's root job first; a queued job is claimed on the branch it was planned for and a reclaimed
--     running one keeps its checkout's base. Nothing else needs converting: a task's wait, question and PR follow
--     state live on the job, `workflow_wait` and `job_pr`, not on the batch tables. The PR follow (082) skipped threads a
--     batch task backed; once the rows are gone it follows their PRs like any other thread's.
--   * `thread_expiry` rows grouped under a `batch:<id>` unit (153) are regrouped, one `thread:<root>` unit per thread,
--     a review's row joining the thread it reviews, so retention finishes them: a unit already deleting stays deleting.
--   * `job_notification_event()` (192) read `batch_task` to tell a batch task from a plain thread. The batch arms are
--     gone: a head that succeeded is ready, a failed or dead head is blocked and failed, a stopped head is canceled.
--     The head, parked-workflow and replay rules stay. Without this redefinition every job status update would fail
--     once the table is dropped (plpgsql binds late).
--   * Left alone, on purpose: `notification_event.kind` and the subscription kinds (a batch emitted only the ordinary
--     task.* kinds), `audit_event` (no batch-only action is a column constraint), and every row-level-security policy
--     and foreign key of the tables that remain. `job.failure_cause`, `job_question.claim_seq` and `job.base_branch`
--     were added for batches but are read by ordinary jobs. Stored notification events stay.
--
-- This file must contain NO `create extension`, per 005's header.

-- 1. The notification function without a batch_task reference. 192's, minus `plain` and the batch_task.completion_kind
--    clause of task.ready.
create or replace function job_notification_event() returns trigger as $$
declare
    ev record;
begin
    for ev in
        insert into notification_event (org_id, id, kind, job_id, root_job_id, repo, workflow, command, reason, pr_url, occurred_at)
        select j.org_id,
               md5(j.id::text || '/' || e.kind)::uuid,
               e.kind,
               j.id,
               j.root_job_id,
               j.repo,
               j.workflow_name,
               j.command,
               case when e.kind in ('task.blocked', 'task.failed')
                    then coalesce(j.failure_kind || coalesce(':' || j.failure_cause, ''), j.status)
               end,
               case when e.kind = 'task.ready' then p.pr_url end,
               coalesce(j.finished_at, now())
        from job j
        cross join lateral (
            select j.review_of is null
                   and j.done_at is null
                   and not exists (
                       select 1 from job n
                       where n.org_id = j.org_id
                         and n.root_job_id = j.root_job_id
                         and (n.created_at, n.id) > (j.created_at, j.id)
                   ) as head,
                   not exists (
                       select 1 from workflow_round r
                       join workflow_wait w
                         on w.org_id = r.org_id and w.root_job_id = r.root_job_id and w.reason = r.workflow_node
                       where r.org_id = j.org_id
                         and r.root_job_id = j.root_job_id
                         and r.woken_at is null
                         and w.completed_at is null
                         and w.cancelled_at is null
                   ) as unparked
        ) h
        cross join lateral (
            values
                (case when j.status = 'succeeded' and h.head then 'task.ready' end),
                (case when j.status in ('failed', 'dead') and h.head and h.unparked then 'task.blocked' end),
                (case when j.status in ('failed', 'dead') and h.head and h.unparked then 'task.failed' end),
                (case when j.status = 'stopped' and h.head then 'task.canceled' end)
        ) e (kind)
        left join job_pr p on p.org_id = j.org_id and p.root_job_id = j.root_job_id
        where j.org_id = new.org_id
          and j.id = new.id
          and not j.is_replay
          and e.kind is not null
        on conflict (org_id, id) do nothing
        returning org_id, id
    loop
        perform notification_event_fan_out(ev.org_id, ev.id);
    end loop;
    return null;
end;
$$ language plpgsql;

-- 2. The base branch a batch task's thread was frozen on moves onto the thread's root job. Only the root's value is
--    read (120); a target branch the column cannot hold (255) is left to the remote default.
update job r set base_branch = tg.branch
from batch_task t
join batch_target tg on tg.org_id = t.org_id and tg.batch_id = t.batch_id and tg.key = t.target_key
where t.root_job_id is not null
  and r.org_id = t.org_id and r.id = t.root_job_id and r.root_job_id = r.id
  and r.base_branch is distinct from tg.branch
  and char_length(tg.branch) between 1 and 255;

-- 3. Retention units: one per thread. A row is a thread's root or a review of one of its members; a review joins the
--    thread of the job it reviews, and a row whose job is gone (its rows were deleted) takes its own id.
update thread_expiry e set unit = 'thread:' || coalesce(
    (select m.root_job_id from job v join job m on m.org_id = v.org_id and m.id = v.review_of
     where v.org_id = e.org_id and v.id = e.root_job_id and v.review_of is not null),
    e.root_job_id)
where e.unit like 'batch:%';

-- 4. The batch objects, triggers and functions first, children before parents.
drop trigger if exists batch_pr_observation_notification_event on batch_pr_observation;
drop trigger if exists batch_task_notification_event on batch_task;
drop trigger if exists batch_task_root_not_replay on batch_task;

drop table if exists batch_stage_verification;
drop table if exists batch_merge;
drop table if exists batch_pr_observation;
drop table if exists batch_acceptance;
drop table if exists batch_attempt;
drop table if exists batch_decision;
drop table if exists batch_idempotency;
drop table if exists batch_task;
drop table if exists batch_stage;
drop table if exists batch_target;
drop table if exists batch;

drop function if exists batch_pr_observation_notification_event();
drop function if exists batch_task_notification_event();
drop function if exists batch_task_root_not_replay();
drop function if exists batch_guard();
drop function if exists batch_refuse_started_task();
drop function if exists batch_refuse_started_stage();
drop function if exists batch_refuse_started_target();
drop function if exists batch_is_started(text, uuid);
