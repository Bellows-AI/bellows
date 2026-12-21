-- A verifier's verdict on a replay (docs/replays.md): one row per (org, replay root, verifier name), upserted by
-- `POST /api/replays/:id/verdicts` and read on `GET /api/replays/:id`. The row goes with its replay.
--
-- This file must contain NO `create extension`, per 005's header: metadata-only, so the whole body runs in an
-- implicit transaction.
create table if not exists replay_verdict (
    org_id       text not null,
    replay_id    uuid not null,
    verifier     text not null,
    status       text not null,
    summary      text not null,
    details_url  text,
    reported_by  uuid,
    created_at   timestamptz not null default now(),
    updated_at   timestamptz not null default now(),

    constraint replay_verdict_pk primary key (org_id, replay_id, verifier),
    constraint replay_verdict_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint replay_verdict_job_fk foreign key (org_id, replay_id)
        references job (org_id, id) on delete cascade,
    constraint replay_verdict_user_fk foreign key (reported_by)
        references app_user (id) on delete set null,
    constraint replay_verdict_verifier_ck check (verifier ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
    constraint replay_verdict_status_ck check (status in ('pending', 'equivalent', 'diverged', 'inconclusive')),
    constraint replay_verdict_summary_ck check (char_length(summary) between 1 and 500),
    constraint replay_verdict_url_ck check (
        details_url is null or (char_length(details_url) <= 2048 and details_url ~ '^https?://[^[:space:]]+$')
    )
);

alter table replay_verdict enable row level security;
drop policy if exists org_isolation on replay_verdict;
create policy org_isolation on replay_verdict using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));
