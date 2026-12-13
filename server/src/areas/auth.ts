import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { authRoutes } from '../routes/auth.js';
import { agentTokenRoutes } from '../routes/agent-tokens.js';
import { tokenRoutes } from '../routes/tokens.js';
import { webhookRoutes } from '../routes/webhook.js';

/**
 * Sign-in, the personal tokens and the installation webhook. Present only where there are accounts (`auth`), the route
 * tests' no-auth mode having no /api/auth routes at all.
 */
export async function registerAuthArea(
    app: FastifyInstance,
    {
        config,
        orgs,
        auth,
        identity,
        appSlug,
        installationListing,
        oauth,
    }: Pick<AppDeps, 'config' | 'orgs' | 'auth' | 'identity' | 'appSlug' | 'installationListing' | 'oauth'>
): Promise<void> {
    if (!auth) return;
    await app.register(authRoutes({ config, store: auth, orgs, identity, appSlug, installationListing, oauth }));
    // The mint/list/revoke routes are github-mode only. Under `none` the hook ignores every
    // credential, so a token minted here would be inert at best — and a live personal
    // credential the day the same database flips to `github`. The settings page hides both
    // sections for exactly this reason; the API matches it.
    if (config.auth.mode !== 'none') {
        await app.register(tokenRoutes({ store: auth }));
        await app.register(agentTokenRoutes({ orgs, store: auth }));
    }
    // The installation webhook exists exactly when its secret does — its credential IS the
    // HMAC signature, so without one there is nothing to verify and no route may answer.
    if (config.webhookSecret) {
        await app.register(webhookRoutes({ store: auth, orgs, secret: config.webhookSecret }));
    }
}
