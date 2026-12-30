import {
    readRequestResult,
    type RequestResultRead,
    ResultRefusedError,
    submitResultInTx,
    type SubmittedResult,
} from '../request-result-store.js';
import { beginRetrying, CallerClaimError, type TaskClaim } from './caller-claim.js';
import { leasedRunState } from './job-store-artifacts.js';
import type { JobStoreContext } from './job-store-context.js';

/** The typed results of requests (205): what a run submits, and what a reader gets back. */
export interface JobResultStore {
    /**
     * Stores the submission of the run `claim` names under that claim, which the transaction holds live (`CallerClaimError`
     * when it is not). `ResultRefusedError` names what was wrong with it; nothing was written then.
     */
    submitResult(input: { claim: TaskClaim; schema: string; payload: unknown }): Promise<SubmittedResult>;

    /**
     * The same submission for the runner of job `id`, lease-fenced: `lost` when the lease is not the running attempt's,
     * `stopping` when a stop is recorded for the run, `missing` for an unknown job.
     */
    submitResultLeased(
        id: string,
        leaseToken: string,
        input: { schema: string; payload: unknown }
    ): Promise<LeasedSubmitResult>;

    /** The result of the request whose first run is `id` (`pending`, or the final row); a read that fails throws, never `pending`. */
    requestResult(id: string): Promise<RequestResultRead>;
}

/** A runner's submission under its lease: what was stored, or why the lease does not hold. */
export type LeasedSubmitResult =
    | { result: 'ok'; submitted: SubmittedResult }
    | { result: 'lost' | 'missing' | 'stopping' };

export function resultMethods(ctx: JobStoreContext): JobResultStore {
    const submit = (claim: TaskClaim, input: { schema: string; payload: unknown }) =>
        // A root above held by a stop in flight is busy: the whole transaction is tried again, then a retryable refusal.
        beginRetrying(ctx.sql, (tx) => submitResultInTx(tx, { ...input, orgId: ctx.orgId, claim }));
    return {
        submitResult: ({ claim, ...input }) => submit(claim, input),

        requestResult: (id) => readRequestResult(ctx.sql, ctx.orgId, id),

        async submitResultLeased(id, leaseToken, input) {
            const first = await leasedRunState(ctx, id, leaseToken);
            if (first.result !== 'held') return { result: first.result };
            try {
                return { result: 'ok', submitted: await submit({ jobId: id, claimSeq: first.claimSeq }, input) };
            } catch (e) {
                if (e instanceof ResultRefusedError || !(e instanceof CallerClaimError) || e.retryable) throw e;
                // The claim moved or a stop landed between the read and the lock: say which, from a fresh read.
                const now = await leasedRunState(ctx, id, leaseToken);
                return { result: now.result === 'held' ? 'lost' : now.result };
            }
        },
    };
}
