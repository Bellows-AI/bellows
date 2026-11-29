import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { providerConnectionVerifyRoutes } from '../routes/provider-connections-verify.js';
import { providerConnectionRoutes } from '../routes/provider-connections.js';
import { providerSetupRoutes } from '../routes/provider-setup.js';

/**
 * The provider connections, which every board has: their setup command, and the discovery that spends the stored key
 * through the provider key check (the check's own route exists only with `providerKeys`).
 */
export async function registerProviderSetupArea(
    app: FastifyInstance,
    { config, orgs, providerKeys, now }: Pick<AppDeps, 'config' | 'orgs' | 'providerKeys' | 'now'>
): Promise<void> {
    const { deploymentMode, cloudSubscriptionOrgIds } = config;
    if (providerKeys) {
        await app.register(
            providerConnectionVerifyRoutes({ providerKeys, deploymentMode, cloudSubscriptionOrgIds, now })
        );
    }
    await app.register(providerConnectionRoutes({ orgs, deploymentMode, cloudSubscriptionOrgIds, providerKeys, now }));
    await app.register(providerSetupRoutes({ config, orgs }));
}
