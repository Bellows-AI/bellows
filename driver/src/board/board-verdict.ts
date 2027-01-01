/**
 * The verdict's two board calls: the staged conclusion and the complete, which send
 * one body — the board fingerprints both alike, so a staged envelope and the verdict it stands for
 * are the same request. Split out of `board.ts` for its line budget; `createBoard` is the only importer.
 */

import type { Board, BoardJob, FailureCause, FailureKind, VerdictEvidence } from './board.js';
import type { ModelUsage } from '../model-usage.js';
import type { SourceChanged } from '../source-scan.js';
import { CONCLUSION_CONFLICT_CODE } from '../http.js';
import { fitCompleteBody } from '../verdict-budget.js';

const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

/** What a verdict reports: the body of `Board.complete` and of the staged conclusion, which carry the same fields. */
export interface CompleteResult {
    status: 'succeeded' | 'failed';
    exitCode: number | null;
    output: string;
    contextTokens?: number | null;
    contextCostUsd?: number | null;
    /** Per-model usage the close-time read lifted; absent when it answered none — never an empty list. */
    modelUsage?: ModelUsage[];
    agentTurns?: number | null;
    /** How long `environment.setup` ran before the agent; absent when none ran. */
    setupMs?: number;
    summary?: string | null;
    /** The whole final message, unless the one-line `summary` says all of it (short, no line break). */
    finalMessage?: string;
    /**
     * The structured terminal reason: why a failed run failed — the timeout
     * kill, a cache loss, a blocked agent, a failed gate, an unlanded publish,
     * or the runner erroring. Absent when the run succeeded, so the board stores null and the
     * row stays queryable as "not a failure".
     */
    failureKind?: FailureKind;
    /** What lies under a `gate` or `publish` kind; null and absent stay off the wire. */
    failureCause?: FailureCause | null;
    /** The revision-bound evidence record; absent when the attempt measured none. */
    evidence?: VerdictEvidence;
    /**
     * What the publish landed, when a publish did: the board's only trusted record of a
     * thread's repository — review traffic and the thread's wait key on it. Omitted when
     * the run published nothing.
     */
    publication?: {
        repo: string;
        prNumber: number;
        prUrl: string;
        headBranch: string;
        baseBranch: string;
    } | null;
    /**
     * Whether the files a subtask read changed while it ran (`sourceChanged`): only a subtask says; a run that reads no
     * source leaves it out. `unknown` only when a check failed.
     */
    sourceChanged?: SourceChanged;
}

/** The board's POST, as `createBoard` builds it: a 409 answered, a 404 too when `allow404`. */
type Post = (path: string, body: unknown, allow404?: boolean) => Promise<Response>;

/**
 * The verdict's POST body: every measured field rides, and absent stays absent — the never-zero
 * contract is the driver's to keep on the wire too. Extracted from `complete` so the client
 * method stays a round trip, not a payload builder.
 */
function completeBody({
    status,
    exitCode,
    output,
    contextTokens,
    contextCostUsd,
    modelUsage,
    agentTurns,
    setupMs,
    summary,
    finalMessage,
    failureKind,
    failureCause,
    evidence,
    publication,
    sourceChanged,
}: CompleteResult): Record<string, unknown> {
    return {
        status,
        exitCode,
        output,
        ...(typeof contextTokens === 'number' ? { contextTokens } : {}),
        ...(typeof contextCostUsd === 'number' ? { contextCostUsd } : {}),
        ...(modelUsage ? { modelUsage } : {}),
        // A number only: null and absent both stay off the wire, and the board stores
        // unmeasured — the never-zero contract is the driver's to keep too.
        ...(typeof agentTurns === 'number' ? { agentTurns } : {}),
        ...(typeof setupMs === 'number' ? { setupMs } : {}),
        ...(summary ? { summary } : {}),
        ...(finalMessage ? { finalMessage } : {}),
        // The structured failure reason, when there is one; absent stays null.
        ...(failureKind ? { failureKind } : {}),
        ...(failureCause ? { failureCause } : {}),
        // What the gates and the review assessed, for the board's completion check.
        ...(evidence ? { evidence } : {}),
        // The identity of what was published, when anything was — the board keys review
        // traffic and the thread's wait on it.
        ...(publication ? { publication } : {}),
        // Only a subtask says whether the files it read changed; any other run leaves the field out.
        ...(sourceChanged ? { sourceChanged } : {}),
    };
}

/** The verdict POST carries the lease token beside the payload, like every worker write, fit to the route's limit. */
const completeWireBody = (job: BoardJob, result: CompleteResult): Record<string, unknown> =>
    fitCompleteBody({ leaseToken: job.leaseToken, ...completeBody(result) });

/** The `code` a 409 body names, read defensively: undefined for a body that names none. */
const conflictCodeOf = async (response: Response): Promise<unknown> =>
    ((await response.json().catch(() => ({}))) as { code?: unknown }).code;

export function verdictCalls(post: Post, leaseSeconds: number): Pick<Board, 'stageConclusion' | 'complete'> {
    return {
        async stageConclusion(job, result) {
            const response = await post(
                `/api/jobs/${job.id}/conclusion`,
                { ...completeWireBody(job, result), leaseSeconds },
                true
            );
            if (response.status === HTTP_NOT_FOUND) return 'removed';
            if (response.status !== HTTP_CONFLICT) return 'held';
            return (await conflictCodeOf(response)) === CONCLUSION_CONFLICT_CODE ? 'conflict' : 'lost';
        },

        async complete(job, result) {
            const response = await post(`/api/jobs/${job.id}/complete`, completeWireBody(job, result));
            // 409 is a verdict, not a failure: the lease is gone and with it any say over the
            // thread — no reclaim was ordered, not an unknown one. The attempt's own staged
            // conclusion refusing a different verdict is the same answer, flagged.
            if (response.status === HTTP_CONFLICT) {
                return (await conflictCodeOf(response)) === CONCLUSION_CONFLICT_CODE
                    ? { state: 'lost', reclaimId: null, conflict: true }
                    : { state: 'lost', reclaimId: null };
            }
            // Read defensively, like every other board field: anything but a non-empty string —
            // absent, null, a body that is not the shape we asked for — means "the user may
            // still want this thread's tree", which is the only safe reading of an unclear answer.
            const body = (await response.json()) as { reclaimId?: unknown };
            const reclaimId = typeof body.reclaimId === 'string' && body.reclaimId !== '' ? body.reclaimId : null;
            return { state: 'held', reclaimId };
        },
    };
}
