import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { combineRegistrations } from '../integrations/provider-registry.js';
import { agentTitleRoutes } from '../routes/agent-title.js';
import { connectionListRoutes } from '../routes/connection-credential.js';
import { integrationRoutes } from '../routes/integrations.js';
import { operationReceiptRoutes } from '../routes/operation-receipts.js';

/**
 * The routes a runner spends through with its attempt pair: the connection list and the operation receipts, each
 * existing exactly when its per-call check does.
 */
export async function registerRunnerCredentialsArea(
    app: FastifyInstance,
    deps: Pick<
        AppDeps,
        'attemptOfLease' | 'pairMatches' | 'operationReceipts' | 'agentTitle' | 'connectionListing' | 'integrations'
    >
): Promise<void> {
    const { attemptOfLease, pairMatches, operationReceipts, agentTitle, connectionListing, integrations } = deps;
    if (attemptOfLease) {
        if (connectionListing) await app.register(connectionListRoutes({ attemptOfLease, listing: connectionListing }));
        if (pairMatches && operationReceipts) {
            await app.register(operationReceiptRoutes({ attemptOfLease, pairMatches, receipts: operationReceipts }));
        }
        if (agentTitle) await app.register(agentTitleRoutes({ attemptOfLease, agentTitle }));
    }
    // The person-facing connect: a signed-in session, not a lease, so it does not wait for `attemptOfLease`.
    if (integrations?.flowOf) {
        // Absent, no provider is registered: a start is refused as not found and a refusal names the provider alone.
        const none = combineRegistrations([]);
        await app.register(
            integrationRoutes({
                flowOf: integrations.flowOf,
                configured: integrations.configured,
                catalog: integrations.catalog,
                providers: integrations.ids ?? none.ids,
                notConfiguredOf: integrations.notConfiguredOf ?? none.notConfiguredOf,
            })
        );
    }
}
