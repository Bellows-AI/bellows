-- A task answers the questions of the tasks below it (211). `answered_by_job_id` is the run of the task that
-- answered; `answered_by` stays null then, because no person answered. `parent_told_at` is when the task that asked
-- for the work was told that this question waits (null: not yet, or it opened again after a takeover);
-- `parent_tried_at` orders the pass that tells it, the least recently tried first.
--
-- No foreign key for `answered_by_job_id`: the answer outlives the run that gave it, as an answer outlives a person
-- who left. Questions open at the upgrade are told once.
-- This file must contain NO `create extension`, per 005's header.

alter table job_question add column if not exists answered_by_job_id uuid;
alter table job_question add column if not exists parent_told_at timestamptz;
alter table job_question add column if not exists parent_tried_at timestamptz;

create index if not exists job_question_parent_untold_idx
    on job_question (org_id, job_id)
    where state = 'pending' and parent_told_at is null;
