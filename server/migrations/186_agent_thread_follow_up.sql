-- Linked follow-ups (186): a thread's links close in the transaction that closes the thread. The several invocations
-- of one thread (non-unique agent_invocation_job_idx, 180) and the newest-invocation reply trigger (183) are upstream.
--
-- This file must contain NO `create extension`, per 005's header.
create or replace function agent_thread_link_release() returns trigger as $$
begin
    update agent_thread_link
       set closed_at = now()
     where org_id = new.org_id and root_job_id = new.root_job_id and closed_at is null;
    return null;
end;
$$ language plpgsql;

drop trigger if exists agent_thread_link_release on job;
create trigger agent_thread_link_release
    after update of done_at, archived_at on job
    for each row
    when ((new.done_at is not null and old.done_at is null) or (new.archived_at is not null and old.archived_at is null))
    execute function agent_thread_link_release();
