import { validateResult, type ResultRefusal } from '@factory-ai/core/contract';
import type { TransactionSql } from 'postgres';
import { readableVersionIds, versionIdOf } from './artifact-version-store.js';
import { holdCallerClaim, type TaskClaim } from './jobs/caller-claim.js';

/**
 * What a run submits for the request it answers (205). A submission is staged under the run's CURRENT claim: it is written
 * only while the run is running, unstopped and on that claim (the caller's claim is held for the write, so a settle, a stop
 * or a takeover waits for the commit or is seen here), and the final row of the request reads only the claim the run
 * ended under. A later submission of the same claim replaces it. Nothing here interprets the payload.
 */

export type SubmitRefusal = ResultRefusal | 'artifact-unreadable' | 'producer-gone' | 'replay';

/** A submission the request itself got wrong; nothing was written. `message` says what to fix. */
export class ResultRefusedError extends Error {
    constructor(
        readonly reason: SubmitRefusal,
        message: string
    ) {
        super(message);
        this.name = 'ResultRefusedError';
    }
}

export interface SubmitInput {
    orgId: string;
    /** The run that submits, on the claim it holds; the transaction holds it live (`CallerClaimError` when it is not). */
    claim: TaskClaim;
    schema: string;
    payload: unknown;
}

/** What the board stored. */
export interface SubmittedResult {
    schema: string;
    claimSeq: number;
    size: number;
}

/**
 * Validates and stores one submission in the caller's transaction, whose first statement is the claim hold: a submission
 * is refused before anything is written when the payload is wrong, when the run is sealed (a replay), or when a named
 * artifact version may not be read by the run's thread (the policy of `readableVersionIds`, the one every artifact read uses).
 */
export async function submitResultInTx(tx: TransactionSql, input: SubmitInput): Promise<SubmittedResult> {
    const { orgId, claim } = input;
    const checked = validateResult(input.schema, input.payload);
    if (!checked.ok) throw new ResultRefusedError(checked.reason, checked.message);
    await holdCallerClaim(tx, orgId, claim);
    const [run] = await tx<{ root_job_id: string; is_replay: boolean }[]>`
        select root_job_id, is_replay from job where org_id = ${orgId} and id = ${claim.jobId}
    `;
    if (!run) throw new ResultRefusedError('producer-gone', 'the run is gone');
    if (run.is_replay) throw new ResultRefusedError('replay', 'a replay submits no result');
    const named = (checked.payload.artifacts ?? []).map(versionIdOf);
    if (named.length > 0) {
        const readable = await readableVersionIds(tx, orgId, { rootJobId: run.root_job_id }, named);
        const unreadable = named.filter((id) => !readable.has(id));
        if (unreadable.length > 0) {
            throw new ResultRefusedError(
                'artifact-unreadable',
                `these artifact versions do not exist or this task may not read them: ${unreadable.join(', ')}`
            );
        }
    }
    await tx`
        insert into result_submission (org_id, job_id, claim_seq, schema, payload, size_bytes)
        values (${orgId}, ${claim.jobId}, ${claim.claimSeq}, ${input.schema}, ${tx.json(checked.payload as never)}, ${checked.bytes})
        on conflict (org_id, job_id, claim_seq) do update
            set schema = excluded.schema, payload = excluded.payload, size_bytes = excluded.size_bytes, updated_at = now()
    `;
    return { schema: input.schema, claimSeq: claim.claimSeq, size: checked.bytes };
}
