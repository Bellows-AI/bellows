import { MAX_ARTIFACT_REQUEST_BYTES, MAX_ARTIFACTS_PER_REQUEST } from '@factory-ai/core/contract';
import type { Sql, TransactionSql } from 'postgres';
import { type ArtifactReader, readableVersionIds, versionIdOf } from './artifact-version-store.js';
import type { ClaimAttachment } from './jobs/job-store-attachments.js';

/**
 * The grants of published versions (202): which request holds which version, written in the transaction that creates the
 * request, read by the claim, and ended with the thread's removal.
 *
 * Lock order (extends `connection-bindings.ts:lockRootRowsInTx`): thread root rows, advisory locks, attempts, THEN version
 * rows, in ascending id, and only through the two statements below. A writer that grants (bind, copy) takes `for key
 * share` on every version it will grant in one ordered statement before the insert (the foreign key would take it anyway,
 * one row at a time); a removal takes `for update` on the versions of ALL the threads of its transaction in one ordered
 * statement. Two transactions therefore never wait on each other's versions in opposite orders.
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
    await lockVersionsInTx(tx, orgId, ids, 'grant');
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
 * leaves no run behind. A retry is not asked to pass the readability check again, whoever asks: it stays in the same thread,
 * which already holds that grant, so nobody gains access to a version (a coordinator that retries a child a person gave a
 * version still cannot read it). A request that names versions itself (create, follow-up) binds them with `bindArtifactsInTx`;
 * a review, wake and workflow step belong to the request they continue and need none.
 */
export async function copyRequestGrantsInTx(
    tx: TransactionSql,
    args: { orgId: string; sourceJobId: string; rootJobId: string; jobId: string }
): Promise<void> {
    const { orgId, sourceJobId, rootJobId, jobId } = args;
    const held = await tx<{ version_id: string }[]>`
        select g.version_id from job s
        join artifact_grant g on g.org_id = s.org_id and g.job_id = coalesce(s.request_job_id, s.id)
        where s.org_id = ${orgId} and s.id = ${sourceJobId}
    `;
    await lockVersionsInTx(
        tx,
        orgId,
        held.map((row) => row.version_id),
        'grant'
    );
    await tx`
        insert into artifact_grant (org_id, version_id, root_job_id, job_id)
        select g.org_id, g.version_id, ${rootJobId}, ${jobId}
        from job s
        join artifact_grant g on g.org_id = s.org_id and g.job_id = coalesce(s.request_job_id, s.id)
        where s.org_id = ${orgId} and s.id = ${sourceJobId}
        on conflict do nothing
    `;
}

/** The version locks, in ascending id, in one statement: the only place a version row is locked (see the lock order above). */
async function lockVersionsInTx(
    tx: TransactionSql,
    orgId: string,
    ids: readonly string[],
    why: 'grant' | 'removal'
): Promise<void> {
    if (ids.length === 0) return;
    const wanted = tx.array([...new Set(ids)].sort());
    await (why === 'grant'
        ? tx`select id from artifact_version where org_id = ${orgId} and id = any(${wanted}::uuid[]) order by id for key share`
        : tx`select id from artifact_version where org_id = ${orgId} and id = any(${wanted}::uuid[]) order by id for update`);
}

/**
 * Runs the removal of `roots` (one or several threads, in the caller's transaction) and then the retention of the versions
 * they touched: those produced by, or granted to, any of the threads, read BEFORE the rows go (the grants leave with the
 * root rows). The versions of all the threads are locked once, `for update` in id order, after the removal has taken its
 * other locks; the deletion of those whose producer thread is gone and that no grant holds is a statement of its own
 * after the lock, which sees what a concurrent removal committed. So two removals at the same moment (the producer's and
 * the last grantee's) decide in turn, and a removal of several threads never locks a version a second time.
 */
export async function removingVersionsInTx<T>(
    tx: TransactionSql,
    orgId: string,
    roots: readonly string[],
    remove: () => Promise<T>
): Promise<T> {
    const rootIds = tx.array([...roots]);
    const touched = await tx<{ id: string }[]>`
        select id from artifact_version where org_id = ${orgId} and producer_root_job_id = any(${rootIds}::uuid[])
        union
        select version_id from artifact_grant where org_id = ${orgId} and root_job_id = any(${rootIds}::uuid[])
    `;
    const removed = await remove();
    const ids = touched.map((row) => row.id);
    if (ids.length === 0) return removed;
    await lockVersionsInTx(tx, orgId, ids, 'removal');
    await tx`
        delete from artifact_version v
        where v.org_id = ${orgId} and v.id = any(${tx.array([...new Set(ids)])}::uuid[])
          and not exists (select 1 from job p where p.org_id = v.org_id and p.id = v.producer_root_job_id)
          and not exists (select 1 from artifact_grant g where g.org_id = v.org_id and g.version_id = v.id)
    `;
    return removed;
}

/** A retry is a request of its own that repeats the head of its thread: it holds a copy of the head's grants. */
export const copyRetryGrantsInTx = (
    tx: TransactionSql,
    orgId: string,
    retry: { id: string; root_job_id: string; head_id: string }
): Promise<void> =>
    copyRequestGrantsInTx(tx, { orgId, sourceJobId: retry.head_id, rootJobId: retry.root_job_id, jobId: retry.id });
