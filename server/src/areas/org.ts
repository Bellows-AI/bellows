import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { notificationSubscriptionRoutes } from '../routes/notification-subscriptions.js';
import { orgDelegationRoutes } from '../routes/org-delegation.js';
import { orgExportRoutes } from '../routes/org-export.js';
import type { ConnectorRegistry } from '../notifications/connector.js';

/**
 * The organization's export archive (an admin read over every org table and object) and its notification
 * subscriptions: the org's settings for who hears about a task verdict.
 */
export async function registerOrgArea(
    app: FastifyInstance,
    { config, orgs, connectors }: Pick<AppDeps, 'config' | 'orgs'> & { connectors: ConnectorRegistry }
): Promise<void> {
    await app.register(orgExportRoutes({ orgs }));
    await app.register(orgDelegationRoutes({ orgs }));
    await app.register(
        notificationSubscriptionRoutes({
            orgs,
            connectors,
            publicUrl: config.integrations.callbackOrigin,
        })
    );
}
