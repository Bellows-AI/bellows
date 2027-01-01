import type { Sql } from 'postgres';
import { createAttemptOfLease, createPairMatches } from '../../db/attempt-of-lease.js';
import { createAgentTitle } from '../../db/agent-title.js';
import { liveOAuthConnectionsOf } from '../../db/connection-bindings.js';
import { createOperationReceipts } from '../../db/operation-receipts.js';
import { orgSql } from '../../db/org-sql.js';
import { createTaskCallerOf } from '../../auth/task-caller.js';
import type { AuthStore } from '../../auth/store.js';
import { createAttemptOfGatewayToken } from '../../db/attempt-of-gateway-token.js';
import type { ProviderRegistry } from '../../integrations/provider-registry.js';

/**
 * What a runner's job id, lease token or ingest token resolves to: the org whose attempt it is, on the cross-org pool —
 * the one org-less job query, because the pair's answer IS the org.
 */
export {
    createOrgOfIngest,
    createOrgOfJob,
    createOrgOfLease,
    createOrgOfReclaim,
} from '../../db/jobs/job-store-org-resolvers.js';

type Db = { sql: Sql; ready: Promise<unknown> };

/** A coordinator's or a repository task's gateway token on the MCP endpoint: the attempt on the cross-org pool, then its member. */
export const createTaskCaller = (crossOrg: Db, store: Pick<AuthStore, 'memberCaller'>) =>
    createTaskCallerOf({ attemptOf: createAttemptOfGatewayToken(crossOrg), store });

/**
 * The attempt checks behind the runner credential routes. A lease
 * resolves to its org on the cross-org pool; what follows runs on the request pool under that org.
 */
export const runnerCredentialDeps = (db: Db, crossOrg: Db, apiBaseOf: ProviderRegistry['apiBaseOf']) => ({
    attemptOfLease: createAttemptOfLease(crossOrg),
    pairMatches: createPairMatches(crossOrg),
    operationReceipts: createOperationReceipts(db),
    agentTitle: createAgentTitle(db),
    // The runner helper's connection list: a registered provider's connections, only while it is configured.
    connectionListing: {
        connectionsOf: async (orgId: string, rootJobId: string) => {
            await db.ready;
            return liveOAuthConnectionsOf(orgSql(db.sql, orgId), orgId, rootJobId);
        },
        apiBaseOf,
    },
});
