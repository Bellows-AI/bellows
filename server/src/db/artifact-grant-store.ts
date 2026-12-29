import { MAX_ARTIFACT_REQUEST_BYTES, MAX_ARTIFACTS_PER_REQUEST } from '@factory-ai/core/contract';
import type { Sql, TransactionSql } from 'postgres';
import { type ArtifactReader, readableVersionIds, versionIdOf } from './artifact-version-store.js';
import type { ClaimAttachment } from './jobs/job-store-attachments.js';

/**
 * The grants of published versions (202): which request holds which version, written in the transaction that creates the
 * request, read by the claim, and ended with the thread's removal.
 */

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
    const { orgId, jobId, rootJobId, askedBy } = args;
    const ids = (args.ids ?? []).map(versionIdOf);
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
 * The versions the job's run carries, as the claim lists files: exactly the grants of the run's own REQUEST (the first run
 * of a create, follow-up, retry or replay, which a wake, a workflow step or a review of it continues), each written in the
 * transaction that made the request. Nothing is resolved through another thread, so a second review gets v2 and not v1
 * beside it, and a replay keeps its versions when its source expires. The file is named `<name> v<version>`. An unknown
 * job throws: an unconfirmed read is never "no versions".
 */
export async function effectiveArtifacts(
    sql: Sql | TransactionSql,
    orgId: string,
    jobId: string
): Promise<ClaimAttachment[]> {
    const [run] = await sql<{ request_id: string }[]>`
        select coalesce(request_job_id, id) as request_id from job where org_id = ${orgId} and id = ${jobId}
    `;
    if (!run) throw new Error(`artifact scope: no such job ${jobId}`);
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
        where g.org_id = ${orgId} and g.job_id = ${run.request_id}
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

/**
 * The grants of a run inserted by create or replay, as its own new thread: the versions it names, and for a replay a copy
 * of its source root's.
 */
export async function grantNewRootInTx(
    tx: TransactionSql,
    args: {
        orgId: string;
        jobId: string;
        askedBy: string | null;
        ids: readonly string[] | undefined;
        replayOf?: string | undefined;
    }
): Promise<void> {
    const { orgId, jobId, askedBy, ids, replayOf } = args;
    await bindArtifactsInTx(tx, { orgId, jobId, rootJobId: jobId, askedBy, ids });
    if (replayOf !== undefined)
        await copyRequestGrantsInTx(tx, { orgId, sourceJobId: replayOf, rootJobId: jobId, jobId });
}

/**
 * A new request starts from the grants of the run it repeats or replays: a retry copies those of the head it repeats, a
 * replay those of the source root's own request. Written in the transaction that inserts the run, so a failed copy
 * leaves no run behind. A request that names versions itself (create, follow-up) binds them with `bindArtifactsInTx`;
 * a review, wake and workflow step belong to the request they continue and need none.
 */
export async function copyRequestGrantsInTx(
    tx: TransactionSql,
    args: { orgId: string; sourceJobId: string; rootJobId: string; jobId: string }
): Promise<void> {
    const { orgId, sourceJobId, rootJobId, jobId } = args;
    await tx`
        insert into artifact_grant (org_id, version_id, root_job_id, job_id)
        select g.org_id, g.version_id, ${rootJobId}, ${jobId}
        from job s
        join artifact_grant g on g.org_id = s.org_id and g.job_id = coalesce(s.request_job_id, s.id)
        where s.org_id = ${orgId} and s.id = ${sourceJobId}
        on conflict do nothing
    `;
}

/**
 * The versions a thread's removal touches: the ones it produced and the ones granted to it. Read BEFORE its rows go, for
 * the grants leave with the root row.
 */
export async function versionsTouchedByThreadInTx(
    tx: TransactionSql,
    orgId: string,
    rootJobId: string
): Promise<string[]> {
    const rows = await tx<{ id: string }[]>`
        select id from artifact_version where org_id = ${orgId} and producer_root_job_id = ${rootJobId}
        union
        select version_id from artifact_grant where org_id = ${orgId} and root_job_id = ${rootJobId}
    `;
    return rows.map((row) => row.id);
}

/**
 * The retention step of a removed thread, at the end of its removal in the same transaction: deletes those of `touched`
 * whose producer thread is gone AND that no grant holds. Two removals at the same moment (the producer's and the last
 * grantee's) each still see the other's rows, so they decide one after the other: the touched rows are locked in id
 * order, `for update` (which also holds back a concurrent grant of them), and the decision is a statement of its own
 * after the lock, which sees what the other removal committed. No foreign key points at a version but its grants.
 */
export async function deleteUnreferencedVersionsInTx(
    tx: TransactionSql,
    orgId: string,
    touched: readonly string[]
): Promise<void> {
    if (touched.length === 0) return;
    const ids = tx.array([...touched].sort());
    await tx`select id from artifact_version where org_id = ${orgId} and id = any(${ids}::uuid[]) order by id for update`;
    await tx`
        delete from artifact_version v
        where v.org_id = ${orgId} and v.id = any(${ids}::uuid[])
          and not exists (select 1 from job p where p.org_id = v.org_id and p.id = v.producer_root_job_id)
          and not exists (select 1 from artifact_grant g where g.org_id = v.org_id and g.version_id = v.id)
    `;
}

/** A retry is a request of its own that repeats the head of its thread: it holds a copy of the head's grants. */
export const copyRetryGrantsInTx = (
    tx: TransactionSql,
    orgId: string,
    retry: { id: string; root_job_id: string; head_id: string }
): Promise<void> =>
    copyRequestGrantsInTx(tx, { orgId, sourceJobId: retry.head_id, rootJobId: retry.root_job_id, jobId: retry.id });
