import { createHash, randomInt } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import {
    ARTIFACT_MEDIA_TYPES,
    JSON_CONTENT_TYPE,
    ARTIFACT_NAME_PATTERN,
    MAX_ARTIFACT_BYTES,
    MAX_ARTIFACT_REQUEST_BYTES,
    MAX_ARTIFACTS_PER_REQUEST,
    MAX_ARTIFACT_SCHEMA_CHARS,
    MAX_ARTIFACT_SOURCE_REVISIONS,
    type ArtifactMediaType,
    type ArtifactSourceRevision,
    type ArtifactVersion,
    type ArtifactVersionMeta,
} from '@factory-ai/core/contract';
import type { Sql, TransactionSql } from 'postgres';
import { holdCallerClaim, CallerClaimError, type TaskClaim } from './jobs/caller-claim.js';
import { lockThreadInTx } from './connection-bindings.js';
import type { ClaimAttachment } from './jobs/job-store-attachments.js';

/**
 * Published artifact versions (202): immutable documents a task hands to another by version. A version is written once,
 * numbered inside its producer's thread under that thread's lock, and read by a person of the organization or by a task
 * that made it, is above it, or was granted it. The body is data written by another agent; nothing here interprets it.
 */

export type ArtifactRefusal =
    | 'bad-name'
    | 'bad-media-type'
    | 'bad-schema'
    | 'bad-revisions'
    | 'too-large'
    | 'invalid-json'
    | 'invalid-text'
    | 'predecessor-unreadable'
    | 'producer-gone'
    | 'replay';

/** A publish the caller asked for wrongly; nothing was written. */
export class ArtifactRefusedError extends Error {
    constructor(readonly reason: ArtifactRefusal) {
        super(`artifact refused: ${reason}`);
        this.name = 'ArtifactRefusedError';
    }
}

/** Who reads: a person of the organization, or the task whose thread root this is. */
export type ArtifactReader = { person: true } | { person?: false; rootJobId: string };

export interface PublishInput {
    orgId: string;
    /** The run that publishes; its thread is the version's producer thread. */
    producerJobId: string;
    producerClaimSeq?: number | null | undefined;
    name: string;
    mediaType: string;
    schema?: string | null | undefined;
    body: string;
    sourceRevisions?: readonly ArtifactSourceRevision[] | undefined;
    predecessorId?: string | null | undefined;
}

const LOCK_NOT_AVAILABLE = '55P03';
const PUBLISH_DEADLINE_MS = 5_000;
const PUBLISH_RETRY_BASE_MS = 25;
const PUBLISH_RETRY_JITTER_MS = 50;

interface VersionRow {
    id: string;
    name: string;
    version: number;
    predecessor_id: string | null;
    media_type: ArtifactMediaType;
    schema: string | null;
    size_bytes: number;
    sha256: string;
    source_revisions: ArtifactSourceRevision[];
    producer_job_id: string;
    producer_root_job_id: string;
    created_at: string;
}

const META_COLUMNS = (tx: Sql | TransactionSql) => tx`
    v.id, v.name, v.version, v.predecessor_id, v.media_type, v.schema, v.size_bytes, v.sha256, v.source_revisions,
    v.producer_job_id, v.producer_root_job_id, v.created_at::text as created_at
`;

const metaOf = (row: VersionRow): ArtifactVersionMeta => ({
    id: row.id,
    name: row.name,
    version: row.version,
    predecessorId: row.predecessor_id,
    mediaType: row.media_type,
    schema: row.schema,
    size: row.size_bytes,
    sha256: row.sha256,
    sourceRevisions: row.source_revisions,
    producerJobId: row.producer_job_id,
    producerRootJobId: row.producer_root_job_id,
    createdAt: row.created_at,
});

/** The route's and the table's checks, run first so the refusal names the reason. Returns the body's bytes. */
function validate(input: PublishInput): Buffer {
    if (!ARTIFACT_NAME_PATTERN.test(input.name)) throw new ArtifactRefusedError('bad-name');
    if (!(ARTIFACT_MEDIA_TYPES as readonly string[]).includes(input.mediaType)) {
        throw new ArtifactRefusedError('bad-media-type');
    }
    const schema = input.schema ?? null;
    if (schema !== null && (schema.length === 0 || schema.length > MAX_ARTIFACT_SCHEMA_CHARS)) {
        throw new ArtifactRefusedError('bad-schema');
    }
    const revisions = input.sourceRevisions ?? [];
    if (
        revisions.length > MAX_ARTIFACT_SOURCE_REVISIONS ||
        revisions.some((r) => typeof r.repo !== 'string' || typeof r.revision !== 'string')
    ) {
        throw new ArtifactRefusedError('bad-revisions');
    }
    const bytes = Buffer.from(input.body, 'utf8');
    if (bytes.length > MAX_ARTIFACT_BYTES) throw new ArtifactRefusedError('too-large');
    // PostgreSQL text cannot hold NUL; a refusal here names it instead of a database error.
    if (input.body.includes('\u0000')) throw new ArtifactRefusedError('invalid-text');
    if (input.mediaType === JSON_CONTENT_TYPE) {
        try {
            JSON.parse(input.body);
        } catch {
            throw new ArtifactRefusedError('invalid-json');
        }
    }
    return bytes;
}

/**
 * The versions among `ids` that `reader` may read, in one read. A person reads every version of the organization. A task
 * reads one made in its own thread or by a thread below it (the orchestrator links of the producer's root lead to the
 * task's), or one granted to its thread. A failed read throws: never "none readable".
 */
export async function readableVersionIds(
    sql: Sql | TransactionSql,
    orgId: string,
    reader: ArtifactReader,
    ids: readonly string[]
): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const wanted = sql.array([...ids]);
    if (reader.person === true) {
        const rows = await sql<{ id: string }[]>`
            select id from artifact_version where org_id = ${orgId} and id = any(${wanted}::uuid[])
        `;
        return new Set(rows.map((r) => r.id));
    }
    const root = reader.rootJobId;
    const rows = await sql<{ id: string }[]>`
        select v.id from artifact_version v
        where v.org_id = ${orgId} and v.id = any(${wanted}::uuid[])
          and (
              exists (
                  select 1 from artifact_grant g
                  where g.org_id = v.org_id and g.version_id = v.id and g.root_job_id = ${root}
              )
              or exists (
                  with recursive chain (id) as (
                      select v.producer_root_job_id
                      union
                      select j.orchestrator_root_job_id
                      from chain c join job j on j.org_id = v.org_id and j.id = c.id
                      where j.orchestrator_root_job_id is not null
                  )
                  select 1 from chain where id = ${root}
              )
          )
    `;
    return new Set(rows.map((r) => r.id));
}

/**
 * Publishes one version in the caller's transaction: the producer's root row `for no key update nowait`, then the
 * thread lock, then the number (one above the highest of the name in this thread), then the insert. A root in use throws
 * Postgres' `55P03`: `publishArtifactVersion` retries the whole transaction. The predecessor, when named, must be
 * readable by the producer's thread.
 */
export async function publishInTx(tx: TransactionSql, input: PublishInput): Promise<ArtifactVersionMeta> {
    const bytes = validate(input);
    const { orgId } = input;
    const [producer] = await tx<{ root_job_id: string; is_replay: boolean }[]>`
        select root_job_id, is_replay from job where org_id = ${orgId} and id = ${input.producerJobId}
    `;
    if (!producer) throw new ArtifactRefusedError('producer-gone');
    // A replay is sealed: it publishes nothing. A read-only run may: handing a result over changes nothing outside.
    if (producer.is_replay) throw new ArtifactRefusedError('replay');
    const rootJobId = producer.root_job_id;
    const locked = await tx`
        select id from job
        where org_id = ${orgId} and id = ${rootJobId}
          and not exists (select 1 from thread_expiry e where e.org_id = job.org_id and e.root_job_id = job.id)
        for no key update nowait
    `;
    if (locked.length === 0) throw new ArtifactRefusedError('producer-gone');
    await lockThreadInTx(tx, rootJobId);
    const [expiring] = await tx`select 1 from thread_expiry where org_id = ${orgId} and root_job_id = ${rootJobId}`;
    if (expiring) throw new ArtifactRefusedError('producer-gone');
    const predecessorId = input.predecessorId ?? null;
    if (predecessorId !== null) {
        const readable = await readableVersionIds(tx, orgId, { rootJobId }, [predecessorId]);
        if (!readable.has(predecessorId)) throw new ArtifactRefusedError('predecessor-unreadable');
    }
    const [next] = await tx<{ version: number }[]>`
        select coalesce(max(version), 0)::int + 1 as version from artifact_version
        where org_id = ${orgId} and producer_root_job_id = ${rootJobId} and name = ${input.name}
    `;
    const [row] = await tx<VersionRow[]>`
        insert into artifact_version as v (
            org_id, name, version, predecessor_id, media_type, schema, size_bytes, sha256, body, source_revisions,
            producer_job_id, producer_root_job_id, producer_claim_seq
        )
        values (
            ${orgId}, ${input.name}, ${next!.version}, ${predecessorId}, ${input.mediaType}, ${input.schema ?? null},
            ${bytes.length}, ${createHash('sha256').update(bytes).digest('hex')}, ${input.body},
            ${tx.json((input.sourceRevisions ?? []) as never)}, ${input.producerJobId}, ${rootJobId},
            ${input.producerClaimSeq ?? null}
        )
        returning ${META_COLUMNS(tx)}
    `;
    return metaOf(row!);
}

/**
 * `publishInTx` as a transaction of its own, under the producer's claim when a task publishes (`holdCallerClaim`, the
 * transaction's first statement). A root in use rolls everything back and the whole transaction is tried again until a
 * deadline, so two publishes of one thread, which may each hold the root for share through the claim, never wait on
 * each other. Past the deadline: `CallerClaimError` retryable.
 */
export async function publishArtifactVersion(
    sql: Sql,
    input: PublishInput & { claim?: TaskClaim | undefined },
    deadlineMs = PUBLISH_DEADLINE_MS
): Promise<ArtifactVersionMeta> {
    const started = performance.now();
    for (;;) {
        try {
            return await sql.begin(async (tx) => {
                await holdCallerClaim(tx, input.orgId, input.claim);
                return publishInTx(tx, input);
            });
        } catch (e) {
            if ((e as { code?: unknown }).code !== LOCK_NOT_AVAILABLE) throw e;
            if (performance.now() - started >= deadlineMs) throw new CallerClaimError(true, e);
        }
        await setTimeout(PUBLISH_RETRY_BASE_MS + randomInt(PUBLISH_RETRY_JITTER_MS));
    }
}

export type ArtifactRead = { result: 'ok'; version: ArtifactVersion } | { result: 'missing' } | { result: 'forbidden' };

/**
 * One version by id. Judged before the body is read: the organization's rows only (another organization's id is
 * `missing`), then the reader's right. A read that fails throws; it is never `forbidden`.
 */
export async function readArtifactVersion(
    sql: Sql | TransactionSql,
    orgId: string,
    id: string,
    reader: ArtifactReader
): Promise<ArtifactRead> {
    const [known] = await sql<{ id: string }[]>`select id from artifact_version where org_id = ${orgId} and id = ${id}`;
    if (!known) return { result: 'missing' };
    if (!(await readableVersionIds(sql, orgId, reader, [id])).has(id)) return { result: 'forbidden' };
    const [row] = await sql<(VersionRow & { body: string })[]>`
        select ${META_COLUMNS(sql)}, v.body from artifact_version v where v.org_id = ${orgId} and v.id = ${id}
    `;
    if (!row) return { result: 'missing' };
    return { result: 'ok', version: { ...metaOf(row), body: row.body } };
}

export type ArtifactGrantRefusal = 'not-authorized' | 'duplicate' | 'too-many' | 'too-large';

/** The versions a create or follow-up named cannot all be granted; the whole request is refused and nothing is written. */
export class ArtifactGrantRefusedError extends Error {
    constructor(readonly reason: ArtifactGrantRefusal) {
        super(`artifacts refused: ${reason}`);
        this.name = 'ArtifactGrantRefusedError';
    }
}

/**
 * Grants `ids` to thread `rootJobId`, named by the request whose first run is `jobId`, in the transaction that inserts the
 * run. The asker is `askedBy` (the thread root of the task that asks) or, for a person, null; it may grant only what it
 * may read, and one version it cannot read refuses the whole request. A grant takes no lock on the producer's thread.
 */
export async function bindArtifactsInTx(
    tx: TransactionSql,
    args: {
        orgId: string;
        jobId: string;
        rootJobId: string;
        askedBy: string | null;
        ids: readonly string[] | undefined;
    }
): Promise<void> {
    const { orgId, jobId, rootJobId, askedBy, ids = [] } = args;
    if (ids.length === 0) return;
    if (ids.length > MAX_ARTIFACTS_PER_REQUEST) throw new ArtifactGrantRefusedError('too-many');
    if (new Set(ids).size !== ids.length) throw new ArtifactGrantRefusedError('duplicate');
    const reader: ArtifactReader = askedBy === null ? { person: true } : { rootJobId: askedBy };
    const readable = await readableVersionIds(tx, orgId, reader, ids);
    if (ids.some((id) => !readable.has(id))) throw new ArtifactGrantRefusedError('not-authorized');
    const [total] = await tx<{ bytes: number }[]>`
        select coalesce(sum(size_bytes), 0)::float8 as bytes from artifact_version
        where org_id = ${orgId} and id = any(${tx.array([...ids])}::uuid[])
    `;
    if (total!.bytes > MAX_ARTIFACT_REQUEST_BYTES) throw new ArtifactGrantRefusedError('too-large');
    await tx`
        insert into artifact_grant (org_id, version_id, root_job_id, job_id)
        select ${orgId}, id, ${rootJobId}, ${jobId} from unnest(${tx.array([...ids])}::uuid[]) as t(id)
    `;
}

/**
 * The versions the job's run carries, as the claim lists files: the ones granted by the run's own REQUEST (the first run
 * of a create or follow-up, which a wake or workflow step of it continues), so a second review gets v2 and not v1
 * beside it. A review reads the row it reviews; a replay reads its source root's. The file is named `<name> v<version>`.
 * An unknown job, or a review whose reviewed row is gone, throws: an unconfirmed read is never "no versions".
 */
export async function effectiveArtifacts(
    sql: Sql | TransactionSql,
    orgId: string,
    jobId: string
): Promise<ClaimAttachment[]> {
    const [target] = await sql<{ root_job_id: string | null; request_id: string | null; reviewed_missing: boolean }[]>`
        select x.root_job_id, coalesce(x.request_job_id, x.id) as request_id,
               (j.review_of is not null and r.id is null) as reviewed_missing
        from job j
        left join job r on r.org_id = j.org_id and r.id = j.review_of
        cross join lateral (select coalesce(r.id, j.id) as id, coalesce(r.root_job_id, j.root_job_id) as root_job_id) b
        left join job t on t.org_id = j.org_id and t.id = b.root_job_id
        left join job x on x.org_id = j.org_id and x.id = coalesce(t.replay_of, b.id)
        where j.org_id = ${orgId} and j.id = ${jobId}
    `;
    if (!target) throw new Error(`artifact scope: no such job ${jobId}`);
    if (target.reviewed_missing || target.root_job_id === null) {
        throw new Error(`artifact scope: the job ${jobId} reads a row that is gone`);
    }
    const rows = await sql<
        {
            id: string;
            name: string;
            version: number;
            media_type: string;
            size_bytes: number;
            sha256: string;
            job_id: string;
        }[]
    >`
        select v.id, v.name, v.version, v.media_type, v.size_bytes, v.sha256, g.job_id
        from artifact_grant g
        join artifact_version v on v.org_id = g.org_id and v.id = g.version_id
        where g.org_id = ${orgId} and g.root_job_id = ${target.root_job_id} and g.job_id = ${target.request_id}
        order by g.created_at, v.id
    `;
    return rows.map((row) => ({
        id: row.id,
        name: `${row.name} v${row.version}`,
        mediaType: row.media_type,
        size: row.size_bytes,
        sha256: row.sha256,
        originJobId: row.job_id,
    }));
}

/** One version's body and digest for the worker content route, which has already judged that the claim lists it. */
export async function artifactContentOf(
    sql: Sql | TransactionSql,
    orgId: string,
    id: string
): Promise<{ body: string; sha256: string } | null> {
    const [row] = await sql<{ body: string; sha256: string }[]>`
        select body, sha256 from artifact_version where org_id = ${orgId} and id = ${id}
    `;
    return row ?? null;
}

/**
 * The retention step of a removed thread, run at the end of its removal in the same transaction: deletes the
 * organization's versions whose producer thread is gone AND that no grant holds any more. Grants went with the grantee's
 * root row, so this covers both orders: the producer expiring first (its versions wait for the last grant), and the last
 * grantee going first (the version goes with it). No foreign key points at a version but its grants.
 */
export async function deleteUnreferencedVersionsInTx(tx: TransactionSql, orgId: string): Promise<void> {
    await tx`
        delete from artifact_version v
        where v.org_id = ${orgId}
          and not exists (select 1 from job p where p.org_id = v.org_id and p.id = v.producer_root_job_id)
          and not exists (select 1 from artifact_grant g where g.org_id = v.org_id and g.version_id = v.id)
    `;
}
