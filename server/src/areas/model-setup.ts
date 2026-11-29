import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { modelSetupRoutes } from '../routes/model-setup.js';
import { modelSetupVerifyRoutes } from '../routes/model-setup-verify.js';
import { providerConnectionRoutes } from '../routes/provider-connections.js';

/**
 * The provider key check (only with `providerKeys`), the model setup it serves, which every board has, and the
 * provider connections whose discovery spends the stored key through it.
 */
export async function registerModelSetupArea(
    app: FastifyInstance,
    { config, orgs, providerKeys, now }: Pick<AppDeps, 'config' | 'orgs' | 'providerKeys' | 'now'>
): Promise<void> {
    const { deploymentMode, cloudSubscriptionOrgIds } = config;
    if (providerKeys) {
        await app.register(modelSetupVerifyRoutes({ providerKeys, deploymentMode, cloudSubscriptionOrgIds, now }));
    }
    await app.register(providerConnectionRoutes({ orgs, deploymentMode, cloudSubscriptionOrgIds, providerKeys, now }));
    await app.register(modelSetupRoutes({ config, orgs }));
}
