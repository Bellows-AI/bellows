import { modelKeyRequired } from '@factory-ai/core/contract';
import { createJobStore } from '../../db/jobs/job-store.js';
import { createPrLifecycleStore } from '../../db/pr-lifecycle-store.js';
import type { EnvVarStore } from '../../db/env-var-store.js';
import type { ProviderConnectionStore } from '../../db/provider-connection-store.js';
import type { UserExecutorStore } from '../../db/user-executor-store.js';
import type { OrgStoreContext } from './context.js';

/** The PR lifecycle store: the webhook's fold/cancel sweep targets it, and the verdict records the publication through it. */
export const prStores = ({ sql, orgId, ready }: OrgStoreContext) => ({
    prs: createPrLifecycleStore({ sql, orgId, ready }),
});

/** The job store, over the stores a claim resolves through. */
export const jobStores = (
    { sql, orgId, ready, config, tokens, planReader, claimMetrics, orgKey }: OrgStoreContext,
    {
        envVars,
        userExecutors,
        providerConnections,
        prs,
    }: {
        envVars: EnvVarStore;
        userExecutors: UserExecutorStore;
        providerConnections: ProviderConnectionStore;
        prs: ReturnType<typeof prStores>['prs'];
    }
) => ({
    jobs: createJobStore({
        sql,
        orgId,
        ready,
        env: envVars,
        executorConfig: userExecutors,
        providerConnections,
        // The execution plan is read per claim through the org's installation, at the tip of the
        // thread's base branch — never from a checkout on disk. The code-only `none` arm has no
        // client: with `REPO_CLONE_BASE` it reads the plan from the origin by git instead.
        ...(planReader ? { plan: { readFor: planReader.read } } : {}),
        // The github skill connection: the runner obtains the org's installation token from the
        // board's credential endpoint, so a claim only needs to know the installation exists.
        githubApp: tokens !== undefined,
        // The completion surface records the thread's publication identity in the same
        // transaction as the verdict (and cancel/remove sweep the thread's waits).
        prs,
        admission: config.admission,
        planDefaults: config.planDefaults,
        replayMaxActivePerOrg: config.replayMaxActivePerOrg,
        orchestration: config.orchestration,
        batches: config.batches.enabled,
        deploymentMode: config.deploymentMode,
        cloudSubscriptionOrgIds: config.cloudSubscriptionOrgIds,
        ...(claimMetrics ? { metrics: claimMetrics } : {}),
        ...(orgKey ? { orgKey } : {}),
    }),
    modelRequired: modelKeyRequired(config.deploymentMode),
});
