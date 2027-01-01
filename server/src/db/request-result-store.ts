import { validateResult, type RequestResultAnswer, type ResultRefusal } from '@factory-ai/core/contract';
import type { Sql, TransactionSql } from 'postgres';
import { readableVersionIds, versionIdOf } from './artifact-version-store.js';
import { holdCallerClaim, type TaskClaim } from './jobs/caller-claim.js';
import { stoppedWhileWaiting } from './task-wait-store.js';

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

/** What a read of a request's result found. */
export type RequestResultRead =
    /** `finalMessage`: the whole message behind `answer.summary`; null when the summary says all of it. */
    | { result: 'ok'; answer: RequestResultAnswer; finalMessage: string | null }
    | { result: 'missing' }
    /** The id is a run that continues the request `requestId`: only a request's first run names it. */
    | { result: 'not-first'; requestId: string };

interface ResultRow {
    job_id: string;
    claim_seq: number;
    status: RequestResultAnswer['status'];
    state: Exclude<RequestResultAnswer['state'], 'pending'>;
    reason: RequestResultAnswer['reason'];
    schema: string | null;
    payload: RequestResultAnswer['payload'];
    created_at: string;
    summary: string | null;
    final_message: string | null;
}

/**
 * The result of the request whose first run is `id`: the final row, or `pending` while it is not over. Each answer is the
 * request's own, whatever came after it (a follow-up is a request of its own). A read that fails throws; it is never `pending`.
 */
export async function readRequestResult(
    sql: Sql | TransactionSql,
    orgId: string,
    id: string
): Promise<RequestResultRead> {
    const [run] = await sql<{ request_job_id: string | null }[]>`
        select request_job_id from job where org_id = ${orgId} and id = ${id}
    `;
    if (!run) return { result: 'missing' };
    if (run.request_job_id !== null) return { result: 'not-first', requestId: run.request_job_id };
    const [row] = await sql<ResultRow[]>`
        select q.job_id, q.claim_seq::int as claim_seq,
               -- No run changed its status when a wait was cancelled as stopped: the row says what the last run did.
               case when ${stoppedWhileWaiting(sql, 'q.org_id', 'q.request_job_id')} then 'stopped' else q.status end as status,
               q.state, q.reason, q.schema, q.payload,
               q.created_at::text as created_at, j.summary, j.final_message
        from request_result q
        -- The summary is the newest agent run's (the rule the submission follows); the status stays the last run's.
        left join job j on j.org_id = q.org_id and j.id = request_result_agent_run(q.org_id, q.request_job_id)
        where q.org_id = ${orgId} and q.request_job_id = ${id}
    `;
    if (!row) {
        const none = {
            submitted: false,
            summary: null,
            jobId: null,
            claimSeq: null,
            status: null,
            reason: null,
            schema: null,
            payload: null,
            createdAt: null,
        };
        return { result: 'ok', answer: { requestId: id, state: 'pending', ...none }, finalMessage: null };
    }
    return {
        result: 'ok',
        answer: {
            requestId: id,
            state: row.state,
            submitted: row.state === 'submitted',
            jobId: row.job_id,
            claimSeq: row.claim_seq,
            status: row.status,
            reason: row.reason,
            schema: row.schema,
            payload: row.payload,
            // Of the newest run that has an agent, read now, never part of the row; an answer that was submitted has its own.
            summary: row.state === 'submitted' ? null : row.summary,
            createdAt: row.created_at,
        },
        finalMessage: row.state === 'submitted' ? null : row.final_message,
    };
}
