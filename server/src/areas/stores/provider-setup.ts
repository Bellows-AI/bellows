import { subscriptionTokenAllowed } from '@factory-ai/core/contract';
import { createProviderSetupStore } from '../../db/provider-setup-store.js';
import { MAX_EXECUTORS_PER_ORG, MAX_EXECUTORS_PER_USER } from '../../routes/executor-fields.js';
import type { OrgStoreContext } from './context.js';

/** The provider setup command: a connection, its executor and the default in one transaction. */
export const providerSetupStores = ({ sql, orgId, ready, secrets, secretLog, config }: OrgStoreContext) => ({
    providerSetup: createProviderSetupStore({
        ...{ sql, orgId, ready, secrets, secretLog },
        subscriptionAllowed: subscriptionTokenAllowed(config, orgId),
        executorLimits: { org: MAX_EXECUTORS_PER_ORG, personal: MAX_EXECUTORS_PER_USER },
    }),
});
