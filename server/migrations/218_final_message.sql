-- The whole final message of a run (218). `job.summary` (028) is one line cut for the lists; a task that reads the answer
-- of another task needs all of it. Written with the verdict, only when the summary is a cut of it: null says that the
-- summary is the whole message, that the run left none, or that it ended before this column.
--
-- Lock: `add column` without a default takes a brief lock on `job` and rewrites no row.
-- This file must contain NO `create extension`, per 005's header.
alter table job add column if not exists final_message text;
