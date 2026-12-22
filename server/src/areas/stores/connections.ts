import { JIRA_API_ORIGIN } from '@factory-ai/core/integrations';
import { createConnectionGrants } from '../../db/connection-grants.js';
import { createConnectionStore } from '../../db/connection-store.js';
import { createOrgConnectionStore } from '../../db/org-connections.js';
import { createProviderConnectionStore } from '../../db/provider-connection-store.js';
import { createJiraServiceAccountProbe } from '../../integrations/jira-service-account.js';
import { jiraSiteHost } from '../../integrations/providers/jira.js';
import type { OrgStoreContext } from './context.js';

/** The managed connector connections, their grant lineage and the provider connections. */
export const connectionStores = ({ sql, orgId, ready, secrets, secretLog, config }: OrgStoreContext) => ({
    connections: createConnectionStore({ sql, orgId, ready }),
    orgConnections: createOrgConnectionStore({
        ...{ sql, orgId, ready, secrets, secretLog },
        siteHostOf: jiraSiteHost,
        probe: createJiraServiceAccountProbe({ apiOrigin: config.integrations.jira?.apiOrigin ?? JIRA_API_ORIGIN }),
    }),
    connectionGrants: createConnectionGrants({ sql, orgId, ready }),
    providerConnections: createProviderConnectionStore({
        ...{ sql, orgId, ready, secrets, secretLog },
        ...{ deploymentMode: config.deploymentMode, cloudSubscriptionOrgIds: config.cloudSubscriptionOrgIds },
    }),
});
