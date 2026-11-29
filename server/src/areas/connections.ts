import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { integrationCatalogRoutes } from '../routes/integration-catalog.js';
import { connectionRoutes } from '../routes/connections.js';

/**
 * The provider catalog (on every board; where no OAuth client is wired every OAuth provider reads `unavailable`) and
 * the managed connector connections (list, disconnect).
 */
export async function registerConnectionsArea(
    app: FastifyInstance,
    { orgs, integrations, destroyRevokedSecret }: Pick<AppDeps, 'orgs' | 'integrations' | 'destroyRevokedSecret'>
): Promise<void> {
    await app.register(integrationCatalogRoutes({ orgs, configured: integrations?.configured }));
    await app.register(
        connectionRoutes({
            orgs,
            destroyRevokedSecret: destroyRevokedSecret ?? integrations?.destroyRevokedSecret,
        })
    );
}
