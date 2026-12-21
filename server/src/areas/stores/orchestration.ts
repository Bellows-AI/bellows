import { createOrchestrationWakeStore } from '../../orchestration/wake-store.js';
import type { OrgStoreContext } from './context.js';

/** The org's orchestration wakes: a settled child task's follow-up on the task that started it. */
export const orchestrationStores = ({ sql, orgId, ready, tokens }: OrgStoreContext) => ({
    orchestrationWakes: createOrchestrationWakeStore({ sql, orgId, ready, githubApp: tokens !== undefined }),
});
