import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { commerceRoutes } from '../routes/commerce.js';

/** Plans and usage: like the webhook, only when the deployment turned commerce on and the plan push is wired. */
export async function registerCommerceArea(
    app: FastifyInstance,
    { config, orgs, commercePlanWriter: writer }: Pick<AppDeps, 'config' | 'orgs' | 'commercePlanWriter'>
): Promise<void> {
    if (config.commerce.enabled && writer) await app.register(commerceRoutes({ orgs, writer }));
}
