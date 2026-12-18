import { type DeploymentMode, subscriptionTokenAllowed } from '@factory-ai/core/contract';
import type { GatewayAttempt } from '../db/attempt-of-gateway-token.js';
import { createEnvVarStore } from '../db/env-var-store.js';
import { type ResolvedClaimExecutor, resolveClaimExecutor } from '../db/jobs/job-store-claim-executor.js';
import { orgSql } from '../db/org-sql.js';
import { createProviderConnectionStore } from '../db/provider-connection-store.js';
import { createUserExecutorStore } from '../db/user-executor-store.js';
import type { GatewayRouteDeps } from './gateway-route.js';

interface AttemptRow {
    agent_model: string | null;
    repo: string | null;
    executor: string | null;
    executor_scope: string | null;
    review_spec: { connections: readonly string[] } | null;
    run_as: string | null;
}

/**
 * What the claim would resolve for this attempt right now: the same code, over the same stores, on a transaction
 * bound to the attempt's organization. Reads only; a failed read throws (the pipeline answers 503).
 */
export async function resolveAttemptExecutor(
    deps: GatewayRouteDeps,
    attempt: GatewayAttempt
): Promise<ResolvedClaimExecutor> {
    const { config, secrets, log } = deps;
    const sql = orgSql(deps.sql, attempt.orgId);
    const ready = Promise.resolve();
    const secretLog = (diagnostic: unknown) => log.info({ diagnostic }, 'secret store diagnostic');
    const subscriptionAllowed = subscriptionTokenAllowed(config, attempt.orgId);
    const env = createEnvVarStore({ sql, orgId: attempt.orgId, ready, secrets, secretLog });
    const executorConfig = createUserExecutorStore({
        sql,
        orgId: attempt.orgId,
        ready,
        secrets,
        secretLog,
        subscriptionAllowed,
    });
    const providerConnections = createProviderConnectionStore({
        sql,
        orgId: attempt.orgId,
        ready,
        secrets,
        secretLog,
        deploymentMode: config.deploymentMode,
        cloudSubscriptionOrgIds: config.cloudSubscriptionOrgIds,
    });
    return sql.begin(async (tx) => {
        const [row] = await tx<AttemptRow[]>`
            select agent_model, repo, executor, executor_scope, review_spec,
                   case when review_of is null
                        then (select r.execution_user_id from job r where r.org_id = job.org_id and r.id = job.root_job_id)
                        else execution_user_id end as run_as
            from job where org_id = ${attempt.orgId} and id = ${attempt.jobId}
        `;
        if (row === undefined) throw new Error('the attempt row is gone');
        return resolveClaimExecutor(
            tx,
            {
                orgId: attempt.orgId,
                env,
                executorConfig,
                providerConnections,
                deploymentMode: config.deploymentMode as DeploymentMode,
                cloudSubscriptionOrgIds: config.cloudSubscriptionOrgIds,
                ...(attempt.review && row.review_spec !== null ? { grant: row.review_spec.connections } : {}),
            },
            row
        );
    });
}
