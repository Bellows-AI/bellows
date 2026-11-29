import { subscriptionTokenAllowed } from '@factory-ai/core/contract';
import { createUserExecutorStore } from '../../db/user-executor-store.js';
import type { OrgStoreContext } from './context.js';

/** The org's and its members' executors. */
export const executorStores = ({ sql, orgId, ready, secrets, secretLog, config }: OrgStoreContext) => ({
    userExecutors: createUserExecutorStore({
        ...{ sql, orgId, ready, secrets, secretLog },
        subscriptionAllowed: subscriptionTokenAllowed(config, orgId),
    }),
});
