-- The commit a task's first starting claim began from (188), on the thread ROOT row only. The driver
-- reports `head` (the tree's HEAD after the startup sync) and `base` (the sha of origin/<base branch>); the
-- board writes both in one statement, once, and never overwrites them (job-store-start-revision.ts).
--
-- start_revision  the commit the tree stood on after the first starting sync.
-- base_revision   the commit of the base branch the sync resolved.
--
-- This file must contain NO `create extension`, per 005's header.

alter table job
    add column if not exists start_revision text,
    add column if not exists base_revision text;
