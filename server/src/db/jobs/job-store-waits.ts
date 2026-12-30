import { beginRetrying, type TaskClaim } from './caller-claim.js';
import type { JobStoreContext } from './job-store-context.js';
import { registerWaitInTx, type RegisteredWait, type RegisterWaitInput } from '../task-wait-store.js';

/** The durable waits of a coordinator (210): what it registers. */
export interface JobWaitStore {
    /**
     * Registers a wait under the claim of the run that asks, which the transaction holds live (`CallerClaimError` when it
     * is not): the answers at once when the condition is already met, else the stored wait. `WaitRefusedError` names what
     * was wrong with the request; nothing was written then.
     */
    registerWait(input: Omit<RegisterWaitInput, 'orgId' | 'claim'> & { claim: TaskClaim }): Promise<RegisteredWait>;
}

export function waitMethods(ctx: JobStoreContext): JobWaitStore {
    return {
        // A root above held by a stop in flight is busy: the whole transaction is tried again, then a retryable refusal.
        registerWait: (input) => beginRetrying(ctx.sql, (tx) => registerWaitInTx(tx, { ...input, orgId: ctx.orgId })),
    };
}
