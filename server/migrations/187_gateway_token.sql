-- The credential gateway's attempt-scoped tokens (docs/gateway.md): one row per claim, holding the sha-256 of the
-- token derived from the claim's lease token. The token itself is never stored. Revocation is derived from the job
-- row at lookup (current claim sequence, running, unfinished, not asked to stop, lease live), so no settle site writes
-- here.
--
-- This file must contain NO `create extension`, per 005's header: metadata-only, so the whole body runs in an
-- implicit transaction.
create table if not exists gateway_token (
    org_id       text not null,
    job_id       uuid not null,
    root_job_id  uuid not null,
    claim_seq    bigint not null,
    token_hash   text not null,
    created_at   timestamptz not null default now(),

    constraint gateway_token_pk primary key (org_id, job_id, claim_seq),
    constraint gateway_token_org_fk foreign key (org_id)
        references organization (id) on update cascade on delete cascade,
    constraint gateway_token_job_fk foreign key (org_id, job_id)
        references job (org_id, id) on delete cascade,
    constraint gateway_token_hash_ck check (token_hash ~ '^[0-9a-f]{64}$')
);

create unique index if not exists gateway_token_hash_uk on gateway_token (token_hash);

alter table gateway_token enable row level security;
drop policy if exists org_isolation on gateway_token;
create policy org_isolation on gateway_token using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));
