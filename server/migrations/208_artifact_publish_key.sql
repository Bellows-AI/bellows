-- 208: the key a run's publish carries, so a repeat of one whose answer was lost returns the same version.
--   publish_key: chosen by the runner's helper once per publish; null for a version published without one. It is part of
--     the insert (the immutability trigger refuses updates only). Unique per producing run, so a repeat is found, never
--     written twice.
-- Expand only (docs/persistence.md): a nullable column and a partial unique index. No `create extension`, per 005's header.
alter table artifact_version add column if not exists publish_key text;

alter table artifact_version drop constraint if exists artifact_version_publish_key_ck;
alter table artifact_version add constraint artifact_version_publish_key_ck
    check (publish_key is null or publish_key ~ '^[A-Za-z0-9_-]{1,64}$');

create unique index if not exists artifact_version_publish_key_uk
    on artifact_version (org_id, producer_job_id, publish_key) where publish_key is not null;
