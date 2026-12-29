import { createOrchestrationWakeStore } from '../../orchestration/wake-store.js';
import { createStopCascadeStore } from '../../orchestration/stop-cascade.js';
import type { OrgStoreContext } from './context.js';
import type { jobStores, prStores } from './jobs.js';

/**
 * The org's orchestration stores: a settled child task's follow-up on the task that started it, and the stop of
 * everything below a stopped task. The cascade stops runs through the job store and cancels waits through the PR store.
 */
export const orchestrationStores = (
    { sql, orgId, ready, tokens }: OrgStoreContext,
    { jobs, prs }: { jobs: ReturnType<typeof jobStores>['jobs']; prs: ReturnType<typeof prStores>['prs'] }
) => ({
    orchestrationWakes: createOrchestrationWakeStore({ sql, orgId, ready, githubApp: tokens !== undefined }),
    stopCascade: createStopCascadeStore({
        sql,
        orgId,
        ready,
        stopBelow: (id, stoppedBy) => jobs.stopBelow(id, stoppedBy),
        cancelWaits: (root, reason, stoppedBy) => prs.cancelWaitsForRoot(root, reason, undefined, stoppedBy),
    }),
});
