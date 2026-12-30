import { createRequestResultStore } from '../../orchestration/result-pass.js';
import { createOrchestrationWakeStore } from '../../orchestration/wake-store.js';
import { createArchiveCascadeStore } from '../../orchestration/archive-cascade.js';
import { createAskerCascadeStore } from '../../orchestration/asker-cascade.js';
import { createStopCascadeStore } from '../../orchestration/stop-cascade.js';
import { createTaskWaitStore } from '../../orchestration/wait-pass.js';
import type { OrgStoreContext } from './context.js';
import type { jobStores } from './jobs.js';

/**
 * The org's orchestration stores: a settled child task's follow-up on the task that started it, the stop of
 * everything below a stopped task, the archive of everything below an archived one, and the end of a subtask with the
 * run that asked for it. The cascades work through the job store.
 */
export const orchestrationStores = (
    { sql, orgId, ready, tokens }: OrgStoreContext,
    { jobs }: { jobs: ReturnType<typeof jobStores>['jobs'] }
) => ({
    orchestrationWakes: createOrchestrationWakeStore({ sql, orgId, ready, githubApp: tokens !== undefined }),
    taskWaits: createTaskWaitStore({ sql, orgId, ready, githubApp: tokens !== undefined }),
    requestResults: createRequestResultStore({ sql, orgId, ready }),
    stopCascade: createStopCascadeStore({
        sql,
        orgId,
        ready,
        stopBelow: (id, stoppedBy) => jobs.stopBelow(id, stoppedBy),
    }),
    archiveCascade: createArchiveCascadeStore({
        sql,
        orgId,
        ready,
        followArchive: (rootJobId) => jobs.followArchive(rootJobId),
    }),
    askerCascade: createAskerCascadeStore({
        sql,
        orgId,
        ready,
        stopBelow: (id, stoppedBy) => jobs.stopBelow(id, stoppedBy),
    }),
});
