/**
 * The job board: task and thread creation, the claim/lease protocol a driver walks a run through,
 * and the read models the dashboard polls. `createJobStore` binds a connection and an org into a
 * `JobStore` whose every method delegates to a free function over a `JobStoreContext`:
 *
 * - `job-store-types.ts` — `JobStore`, the intersection of the per-concern interfaces each file below declares
 *   beside its implementation; `job-store-job-types.ts` (`Job` and its vocabulary), `job-store-claim-types.ts`
 *   (`Claim`) and `job-store-context.ts` (deps, `JobStoreContext` and `createJobStoreContext`) hold the shared shapes, and a concern's own
 *   results and read models sit in its file.
 * - `job-store-rows.ts` — row shapes, mappers and the shared SQL fragments.
 * - `job-store-claim.ts` — the worker's claim and the reclaim claim/ack.
 * - `job-store-worker.ts` — heartbeat, reports, `complete` and the workflow walk.
 * - `job-store-conclusions.ts` — the staged final envelope and the board's commit of it (076).
 * - `job-store-phase-checkpoints.ts` — the post-run phase outcomes an adopter resumes from (080).
 * - `job-store-start-revision.ts` — the start commit of a thread root, written once under the lease (190).
 * - `job-store-thread-actions.ts` — member actions on a thread: create, follow up, retry, done, reopen, remove, and
 *   the wait-control pair; `job-store-run-control.ts` — stop, suspend, interrupt.
 * - `job-store-questions.ts` — the agent's questions (050): ask, expire, answer, and their reads.
 * - `job-store-reads.ts` — get, thread, list, and the task list.
 * - `job-store-org-resolvers.ts` — org-of-lease/job/reclaim.
 *
 * Import from the file that owns a name; there is no barrel. Read docs/jobs.md before touching any
 * of them: the decisions here look simplifiable and mostly are not.
 */

import { claimMethods } from './job-store-claim.js';
import { admissionMethods } from './job-store-admission.js';
import { workerMethods } from './job-store-worker.js';
import { connectionMethods } from './job-store-connections.js';
import { questionMethods } from './job-store-questions.js';
import { replayMethods } from './job-store-replays.js';
import { reviewMethods } from './job-store-reviews.js';
import { conclusionMethods } from './job-store-conclusions.js';
import { phaseCheckpointMethods } from './job-store-phase-checkpoints.js';
import { startRevisionMethods } from './job-store-start-revision.js';
import { sourceMethods } from './job-store-source.js';
import { subtaskMethods } from './job-store-subtasks.js';
import { gateRunMethods } from './job-store-gate-runs.js';
import { finishPassMethods } from './job-store-finish-passes.js';
import { prOperationMethods } from './job-store-pr-operations.js';
import { transcriptToolMethods } from './job-store-transcript-tools.js';
import { reclaimMethods } from './job-store-reclaims.js';
import { mergeMethods } from './job-store-merge.js';
import { agentInvokeMethods } from '../agents/agent-invoke.js';
import { agentThreadMethods } from '../agents/agent-thread.js';
import { replayReadMethods, replayVerdictMethods } from './job-store-replay-reads.js';
import { titleMethods } from './job-store-title.js';
import { activityMethods } from './job-store-activity-records.js';
import { artifactMethods } from './job-store-artifacts.js';
import { resultMethods } from './job-store-results.js';
import { waitMethods } from './job-store-waits.js';
import { readMethods } from './job-store-reads.js';
import { runControlMethods } from './job-store-run-control.js';
import { threadActionMethods } from './job-store-thread-actions.js';
import { createJobStoreContext, type CreateJobStoreDeps } from './job-store-context.js';
import type { JobStore } from './job-store-types.js';

/**
 * The organization is bound at construction: it is a constant for the life of the process, and a
 * per-call parameter is one more thing a write path can forget.
 */
export { LEASE_EXPIRED_REASON, REPEATED_DAEMON_LOSS_NOTE } from './job-store-run-control.js';
export {
    INTERRUPTION_BUDGET,
    INTERRUPTION_WINDOW_MS,
    NODE_LOSS_BUDGET,
    NODE_LOSS_WINDOW_MS,
} from './job-store-interruption-budget.js';
export { CLAIM_PREPARE_SECONDS } from './job-store-claim.js';

/**
 * The whole store, for the composition root and the suites that pin whole-store behaviour: one context, every slice's
 * methods spread over it, the whole waiting for the migrations (`ready`). A suite that calls one slice builds the
 * context itself and spreads only that slice.
 */
export function createJobStore(deps: CreateJobStoreDeps): JobStore {
    const { ready } = deps;
    const gate = async () => {
        if (ready) await ready;
    };
    const ctx = createJobStoreContext(deps);

    return gated(gate, {
        ...claimMethods(ctx),
        ...admissionMethods(ctx),
        ...workerMethods(ctx),
        ...connectionMethods(ctx),
        ...questionMethods(ctx),
        ...reviewMethods(ctx),
        ...replayMethods(ctx),
        ...conclusionMethods(ctx),
        ...phaseCheckpointMethods(ctx),
        ...startRevisionMethods(ctx),
        ...subtaskMethods(ctx),
        ...sourceMethods(ctx),
        ...gateRunMethods(ctx),
        ...finishPassMethods(ctx),
        ...prOperationMethods(ctx),
        ...transcriptToolMethods(ctx),
        ...reclaimMethods(ctx),
        ...mergeMethods(ctx),
        ...titleMethods(ctx),
        ...replayReadMethods(ctx),
        ...replayVerdictMethods(ctx),
        ...agentInvokeMethods(ctx),
        ...agentThreadMethods(ctx),
        ...activityMethods(ctx),
        ...artifactMethods(ctx),
        ...resultMethods(ctx),
        ...waitMethods(ctx),
        ...readMethods(ctx),
        ...runControlMethods(ctx),
        ...threadActionMethods(ctx),
    });
}

type StoreMethod = (...args: never[]) => Promise<unknown>;

/**
 * The store with every method waiting for the migrations (`ready`) first. One wrapper over the typed store, so a new
 * method can never forget the wait: every `JobStore` member is an async method.
 */
function gated(gate: () => Promise<void>, store: JobStore): JobStore {
    const wrapped: Record<string, StoreMethod> = {};
    for (const [name, method] of Object.entries(store) as [string, StoreMethod][]) {
        wrapped[name] = async (...args) => {
            await gate();
            return method(...args);
        };
    }
    return wrapped as unknown as JobStore;
}
