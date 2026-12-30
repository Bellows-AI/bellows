import { createRequestResultStore } from '../../orchestration/result-pass.js';
import { createOrchestrationWakeStore } from '../../orchestration/wake-store.js';
import { createStopCascadeStore } from '../../orchestration/stop-cascade.js';
import type { OrgStoreContext } from './context.js';
import type { jobStores } from './jobs.js';

/**
 * The org's orchestration stores: a settled child task's follow-up on the task that started it, and the stop of
 * everything below a stopped task. The cascade stops runs through the job store.
 */
export const orchestrationStores = (
    { sql, orgId, ready, tokens }: OrgStoreContext,
    { jobs }: { jobs: ReturnType<typeof jobStores>['jobs'] }
) => ({
    orchestrationWakes: createOrchestrationWakeStore({ sql, orgId, ready, githubApp: tokens !== undefined }),
    requestResults: createRequestResultStore({ sql, orgId, ready }),
    stopCascade: createStopCascadeStore({
        sql,
        orgId,
        ready,
        stopBelow: (id, stoppedBy) => jobs.stopBelow(id, stoppedBy),
    }),
});
