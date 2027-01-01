/**
 * What the driver reports about a subtask's source volume under the attempt's lease (204): the volume's identity, which
 * says whether it was replaced, and the digest of its files, which says whether they changed while the run read them.
 * Both writes take the thread's root and then the attempt's row `nowait`, all inside `beginRetrying`: a verdict takes
 * the attempt and then waits for the root, so waiting for the attempt while holding the root would deadlock with it.
 */

import type { TransactionSql } from 'postgres';
import { lockThreadInTx, lockThreadRootInTx } from '../connection-bindings.js';
import { beginRetrying, PERSON_TRIES, retryOnBusy } from './caller-claim.js';
import { tryLockRunningAttempt } from './job-store-rows.js';
import type { JobStoreContext } from './job-store-context.js';
import { SubtaskSourceGoneError } from './job-store-orchestration.js';

/** `recorded`: none was stored, or the same one. `replaced`: another one was stored; the run starts fresh on the new source. */
export type SourceVolumeResult =
    | { result: 'ok'; state: 'recorded' | 'replaced' }
    | { result: 'lost' | 'missing'; state?: undefined };

/** `fingerprint` is the value the run holds after the call: the first one it reported, whatever this one said. */
export type SourceFingerprintResult =
    | { result: 'ok'; fingerprint: string }
    | { result: 'lost' | 'missing'; fingerprint?: undefined };

/** The store half the source routes call; `JobStore` extends it. */
export interface SourceStore {
    /** Records the identity of the source volume the run read, once per thread; another one is a replacement. */
    recordSourceVolume(id: string, leaseToken: string, identity: string): Promise<SourceVolumeResult>;
    /** Stores the first digest of the source the run holds and answers the one it holds. */
    recordSourceFingerprint(id: string, leaseToken: string, fingerprint: string): Promise<SourceFingerprintResult>;
}

type Held = { id: string; rootJobId: string; claimSeq: string };

/**
 * The locks both writes take, in the order the thread writers do: the root, then the attempt `nowait`. A run that is no
 * subtask answers `missing`: it has no source volume.
 */
async function holdSubtaskAttempt(
    tx: TransactionSql,
    orgId: string,
    attempt: { id: string; leaseToken: string }
): Promise<Held | { result: 'lost' | 'missing' }> {
    const [named] = await tx<{ root_job_id: string }[]>`
        select root_job_id from job where org_id = ${orgId} and id = ${attempt.id}
    `;
    if (!named) return { result: 'missing' };
    if (!(await lockThreadRootInTx(tx, orgId, named.root_job_id))) return { result: 'missing' };
    const row = await tryLockRunningAttempt(tx, orgId, attempt.id, attempt.leaseToken);
    if ('result' in row) return row;
    const [root] = await tx<{ source: string | null }[]>`
        select source_root_job_id as source from job where org_id = ${orgId} and id = ${row.root_job_id}
    `;
    // A root that cannot be read is not "no subtask": the transaction fails and the driver asks again.
    if (!root) throw new Error('the thread root of the run could not be read');
    if (root.source === null) return { result: 'missing' };
    return { id: attempt.id, rootJobId: row.root_job_id, claimSeq: row.claim_seq };
}

/**
 * Stores the identity of the source volume on the thread's root, or finds it there. Another volume than the stored one is
 * a replacement: the new identity, the replacing attempt, and no checkpoint, session or digest of the old one, in one
 * transaction. The next claim starts a fresh session on the new source.
 */
async function recordIdentity(
    tx: TransactionSql,
    orgId: string,
    held: Held,
    identity: string
): Promise<'recorded' | 'replaced'> {
    const [root] = await tx<{ identity: string | null; replaced_job: string | null; replaced_seq: string | null }[]>`
        select source_identity as identity, source_replaced_job_id::text as replaced_job,
               source_replaced_claim_seq::text as replaced_seq
        from job where org_id = ${orgId} and id = ${held.rootJobId}
    `;
    if (!root) throw new Error('the thread root of the run could not be read');
    // The attempt that reported the replacement is told so every time it asks: a committed replacement whose answer was
    // lost must not read as `recorded` on the repeat, or the run would go on with the old session.
    if (root.replaced_job === held.id && root.replaced_seq === held.claimSeq) return 'replaced';
    if (root.identity === identity) return 'recorded';
    if (root.identity === null) {
        await tx`update job set source_identity = ${identity} where org_id = ${orgId} and id = ${held.rootJobId}`;
        return 'recorded';
    }
    await tx`
        update job set source_identity = ${identity}, source_replaced_job_id = ${held.id}::uuid,
                       source_replaced_claim_seq = ${held.claimSeq}::bigint,
                       checkpoint_job_id = null, checkpoint_claim_seq = null, checkpoint_executor = null,
                       checkpoint_session = null, checkpoint_truncated = null, checkpoint_cause = null,
                       checkpoint_finalized_at = null
        where org_id = ${orgId} and id = ${held.rootJobId}
    `;
    await tx`update job set session_id = null, source_fingerprint = null where org_id = ${orgId} and id = ${held.id}`;
    return 'replaced';
}

export function sourceMethods(ctx: JobStoreContext): SourceStore {
    const { sql, orgId } = ctx;
    return {
        recordSourceVolume(id, leaseToken, identity) {
            return beginRetrying(sql, async (tx): Promise<SourceVolumeResult> => {
                const held = await holdSubtaskAttempt(tx, orgId, { id, leaseToken });
                if ('result' in held) return held;
                return { result: 'ok', state: await recordIdentity(tx, orgId, held, identity) };
            });
        },

        recordSourceFingerprint(id, leaseToken, fingerprint) {
            return beginRetrying(sql, async (tx): Promise<SourceFingerprintResult> => {
                const held = await holdSubtaskAttempt(tx, orgId, { id, leaseToken });
                if ('result' in held) return held;
                // The first value stays, `failed` included: a later attempt compares with what the first one saw.
                const [row] = await tx<{ fingerprint: string | null }[]>`
                    update job set source_fingerprint = coalesce(source_fingerprint, ${fingerprint})
                    where org_id = ${orgId} and id = ${held.id}
                    returning source_fingerprint as fingerprint
                `;
                if (!row?.fingerprint) throw new Error('the fingerprint of the run could not be read back');
                return { result: 'ok', fingerprint: row.fingerprint };
            });
        },
    };
}

/**
 * For a thread that reads another's volume (204): holds the source's root `for share` `nowait`, then its thread lock, and
 * throws `SubtaskSourceGoneError` when the files are gone or on their way out. Called inside the transaction that inserts
 * the new run, after the thread's own root is held: a reclaim of the source takes the same locks, so either it was ordered
 * first (refused here) or it waits and sees the new run, which protects the files from this commit on. The source's root
 * is never waited for, a person's write included: retention takes both roots in ascending order and this caller already
 * holds the subtask's, so a wait could close a cycle. A busy row is `55P03`, and the caller's retry loop
 * (`onTarget`, `retryOnBusy`) tries the whole transaction again. A read that fails throws; it is never "gone" and never "there".
 */
export async function holdSubtaskSource(tx: TransactionSql, orgId: string, threadRootId: string): Promise<void> {
    const [root] = await tx<{ source: string | null }[]>`
        select source_root_job_id as source from job where org_id = ${orgId} and id = ${threadRootId}
    `;
    if (!root) throw new Error('the thread root of a subtask could not be read');
    if (root.source === null) return;
    const source = root.source;
    const held = await tx`select 1 from job where org_id = ${orgId} and id = ${source} for share nowait`;
    if (held.length === 0) throw new SubtaskSourceGoneError();
    await lockThreadInTx(tx, source);
    const [facts] = await tx<{ gone: boolean }[]>`
        select (r.worktree_reclaimed_at is not null
                or exists (select 1 from task_reclaim t where t.org_id = r.org_id and t.root_job_id = r.id)
                or exists (select 1 from thread_expiry e where e.org_id = r.org_id and e.root_job_id = r.id)) as gone
        from job r where r.org_id = ${orgId} and r.id = ${source}
    `;
    if (typeof facts?.gone !== 'boolean') throw new Error('the files of the source of a subtask could not be read');
    if (facts.gone) throw new SubtaskSourceGoneError();
}

/**
 * A person's write on a subtask thread is tried again while the source's root is busy (`holdSubtaskSource` takes it
 * `nowait`); for as long as a person's write on a busy root is everywhere else (`PERSON_TRIES`). A task caller's `onTarget` already retries, and is not wrapped twice.
 */
export const retryForPerson = <T>(claim: unknown, write: () => Promise<T>): Promise<T> =>
    claim === undefined ? retryOnBusy(write, PERSON_TRIES) : write();
