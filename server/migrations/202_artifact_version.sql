-- 202: immutable Markdown and JSON documents a task publishes, and the explicit grants that let another thread read one.
--   artifact_version: one published version of a named document. Never updated: a trigger refuses it. The body is text in
--     the row (at most 256 KiB, counted in bytes), so a version, its grants and the task commit together.
--     producer_job_id, producer_root_job_id and predecessor_id are plain uuids with no foreign key: a version outlives the
--     thread that made it while a grant exists, and an `on delete set null` would update a row the trigger protects.
--   artifact_grant: the thread (root_job_id) a version was granted to, and the run (job_id) whose request named it. It goes
--     with the grantee's root row.
-- Expand only (docs/persistence.md): new tables. This file must contain NO `create extension`, per 005's header.
create table if not exists artifact_version (
    org_id               text        not null,
    id                   uuid        not null default gen_random_uuid(),
    name                 text        not null,
    version              integer     not null,
    predecessor_id       uuid,
    media_type           text        not null,
    schema               text,
    size_bytes           integer     not null,
    sha256               text        not null,
    body                 text        not null,
    source_revisions     jsonb       not null default '[]'::jsonb,
    producer_job_id      uuid        not null,
    producer_root_job_id uuid        not null,
    producer_claim_seq   integer,
    created_at           timestamptz not null default now(),

    constraint artifact_version_pk primary key (org_id, id),
    constraint artifact_version_org_fk foreign key (org_id) references organization (id)
        on update cascade on delete cascade,
    constraint artifact_version_name_ck check (name ~ '^[A-Za-z0-9._-]{1,128}$'),
    constraint artifact_version_number_ck check (version >= 1),
    constraint artifact_version_media_ck check (media_type in ('text/markdown', 'application/json')),
    constraint artifact_version_schema_ck check (schema is null or char_length(schema) between 1 and 200),
    constraint artifact_version_size_ck check (size_bytes = octet_length(body) and size_bytes <= 262144),
    constraint artifact_version_revisions_ck check (jsonb_typeof(source_revisions) = 'array'),
    constraint artifact_version_number_uk unique (org_id, producer_root_job_id, name, version)
);

create index if not exists artifact_version_producer_idx on artifact_version (org_id, producer_root_job_id);

create or replace function artifact_version_immutable() returns trigger language plpgsql as $$
begin
    raise exception 'artifact_version rows are immutable' using errcode = 'restrict_violation';
end;
$$;

drop trigger if exists artifact_version_immutable on artifact_version;
create trigger artifact_version_immutable before update on artifact_version
    for each row execute function artifact_version_immutable();

alter table artifact_version enable row level security;
drop policy if exists org_isolation on artifact_version;
create policy org_isolation on artifact_version using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));

create table if not exists artifact_grant (
    org_id       text not null,
    version_id   uuid not null,
    root_job_id  uuid not null,
    job_id       uuid not null,
    created_at   timestamptz not null default now(),

    constraint artifact_grant_pk primary key (org_id, version_id, root_job_id, job_id),
    constraint artifact_grant_org_fk foreign key (org_id) references organization (id)
        on update cascade on delete cascade,
    constraint artifact_grant_version_fk foreign key (org_id, version_id) references artifact_version (org_id, id),
    constraint artifact_grant_root_fk foreign key (org_id, root_job_id) references job (org_id, id)
        on delete cascade
);

create index if not exists artifact_grant_root_idx on artifact_grant (org_id, root_job_id);
create index if not exists artifact_grant_job_idx on artifact_grant (org_id, job_id);

alter table artifact_grant enable row level security;
drop policy if exists org_isolation on artifact_grant;
create policy org_isolation on artifact_grant using (org_id = current_setting('app.org_id', true))
    with check (org_id = current_setting('app.org_id', true));
