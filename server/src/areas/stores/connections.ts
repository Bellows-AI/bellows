import { createConnectionGrants } from '../../db/connection-grants.js';
import { createConnectionStore } from '../../db/connection-store.js';
import { createProviderConnectionStore } from '../../db/provider-connection-store.js';
import type { OrgStoreContext } from './context.js';

/** The managed connector connections, their grant lineage and the provider connections. */
export const connectionStores = ({ sql, orgId, ready, secrets, secretLog, config }: OrgStoreContext) => ({
    connections: createConnectionStore({ sql, orgId, ready }),
    connectionGrants: createConnectionGrants({ sql, orgId, ready }),
    providerConnections: createProviderConnectionStore({
        ...{ sql, orgId, ready, secrets, secretLog },
        ...{ deploymentMode: config.deploymentMode, cloudSubscriptionOrgIds: config.cloudSubscriptionOrgIds },
    }),
});
