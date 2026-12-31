-- What an executor profile is good for, in the words of the person who set it up: read by a person and by a task that
-- chooses an executor (list_executors). Empty when nobody said. The limit is EXECUTOR_DESCRIPTION_LIMIT in
-- core/src/executors.ts.
--
-- Expand only (docs/persistence.md): one column with a default and a check every existing row passes.
-- This file must contain NO `create extension`, per 005's header.

alter table executor_profile add column if not exists description text not null default '';

alter table executor_profile drop constraint if exists executor_profile_description_ck;
alter table executor_profile add constraint executor_profile_description_ck
    check (char_length(description) <= 500);
