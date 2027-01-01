/**
 * Subtasks (204): a task that has a repository, or a coordinator, starts a read-only run that reads the files of its own
 * thread's volume. Written like a create by a task: its own claim first, then the insert, so a stop above refuses it.
 */

import type { ExecutorScope, JobSubagent } from '@factory-ai/core/contract';
import { beginRetrying, CallerClaimError, callerRootOf, holdCallerClaim, type TaskClaim } from './caller-claim.js';
import type { CreatedRef } from './job-store-action-types.js';
import { type IdempotencyInput, keyOfCaller, replayOf } from './job-store-idempotency.js';
import type { JobStoreContext } from './job-store-context.js';
import { insertJobInTx } from './job-store-thread-actions.js';
import { planLimits } from '../plan-limits.js';

/** What a subtask takes from its caller when the call does not say: the caller's own executor and model, and the repository of its thread. */
export interface SubtaskDefaults {
    repo: string | null;
    executor: string | null;
    executorScope: ExecutorScope | null;
    agentModel: string | null;
    /** The base branch of its thread; null is the repository's default. */
    baseBranch: string | null;
}

export interface SubtaskTarget {
    repo: string | null;
    executor: string | null;
    executorScope: ExecutorScope;
    agentModel: string | null;
    idempotency?: IdempotencyInput | undefined;
    /** The subagent the subtask works as (214); its instructions are already in the command. */
    subagent?: JobSubagent | undefined;
    /** The caller's own claim: a subtask is only ever started by a run. */
    callerClaim: TaskClaim;
}

/** The store half the subtask route calls; `JobStore` extends it. */
export interface SubtaskStore {
    /** The caller run's defaults, or null when the run is not found. A failed read throws: never "no defaults". */
    subtaskDefaultsOf(runId: string): Promise<SubtaskDefaults | null>;
    /**
     * Queues a read-only run of its own thread that reads the caller's thread volume: `orchestrator_root_job_id` and
     * `source_root_job_id` are the caller's thread root and `asked_by_job_id` the caller's run. It counts as a child of
     * the caller's thread and not toward the depth cap (R12). Throws `CallerClaimError` when the caller's claim is not live.
     */
    createSubtask(command: string, createdBy: string | null, target: SubtaskTarget): Promise<CreatedRef>;
    /**
     * The id of the subtask a recorded request with this key made, or null. The route reads a subagent's file before
     * `createSubtask`, and a repeat must answer the first subtask even when that read now fails or the file is gone:
     * this asks the same question `createSubtask` asks first, in the caller's claim, and creates nothing.
     */
    recordedCreateOf(createdBy: string | null, claim: TaskClaim, idempotency: IdempotencyInput): Promise<string | null>;
}

export function subtaskMethods(ctx: JobStoreContext): SubtaskStore {
    const { sql, orgId } = ctx;
    return {
        async subtaskDefaultsOf(runId) {
            const [row] = await sql<
                {
                    repo: string | null;
                    executor: string | null;
                    executor_scope: string | null;
                    agent_model: string | null;
                    base_branch: string | null;
                }[]
            >`
                select r.repo, j.executor, j.executor_scope, j.agent_model, r.base_branch
                from job j join job r on r.org_id = j.org_id and r.id = j.root_job_id
                where j.org_id = ${orgId} and j.id = ${runId}
            `;
            if (row === undefined) return null;
            return {
                repo: row.repo,
                executor: row.executor,
                executorScope: row.executor_scope as ExecutorScope | null,
                agentModel: row.agent_model,
                baseBranch: row.base_branch,
            };
        },

        async recordedCreateOf(createdBy, claim, idempotency) {
            return beginRetrying(sql, async (tx) => {
                await holdCallerClaim(tx, orgId, claim);
                const root = await callerRootOf(tx, orgId, claim);
                if (root === null) throw new CallerClaimError(true);
                return replayOf(tx, orgId, createdBy, keyOfCaller(idempotency, root));
            });
        },

        async createSubtask(command, createdBy, target) {
            const claim = target.callerClaim;
            return beginRetrying(sql, async (tx) => {
                await holdCallerClaim(tx, orgId, claim);
                const root = await callerRootOf(tx, orgId, claim);
                // Held, so a person's call (no claim) cannot reach here; a root that is not confirmed is retryable.
                if (root === null) throw new CallerClaimError(true);
                const { queued, tokens } = await planLimits(tx, orgId, ctx.planDefaults);
                return insertJobInTx(tx, ctx, {
                    command,
                    createdBy,
                    target: {
                        repo: target.repo,
                        executor: target.executor,
                        executorScope: target.executorScope,
                        agentModel: target.agentModel,
                        skills: [],
                        idempotency: target.idempotency,
                        orchestratorRootJobId: root,
                        sourceRootJobId: root,
                        subagent: target.subagent,
                        callerClaim: claim,
                    },
                    queuedCap: queued,
                    tokenAllowance: tokens,
                    deploymentMode: ctx.deploymentMode,
                });
            });
        },
    };
}
