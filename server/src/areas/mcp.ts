import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../app.js';
import { mcpRoutes } from '../mcp/routes.js';
import { createCimdFetcher } from '../oauth/cimd-fetch.js';
import { createClientResolver } from '../oauth/client-resolver.js';
import { oauthRoutes } from '../routes/oauth.js';

/**
 * The MCP endpoint exists exactly when MCP_ENABLED, and only behind the auth hook: github mode resolves its bearer
 * through the OAuth store, so enabling it without one is a wiring fault, not a quiet 404.
 */
export async function registerMcpArea(
    app: FastifyInstance,
    {
        config,
        auth,
        oauth,
        version,
        metrics,
    }: Pick<AppDeps, 'config' | 'auth' | 'oauth' | 'metrics'> & { version: string }
): Promise<void> {
    if (!auth || !config.mcp.enabled) return;
    if (config.auth.mode === 'github' && !oauth) throw new Error('MCP_ENABLED needs the OAuth store');
    // Discovery, authorize, consent, token and revoke exist only where there are accounts to authorize.
    if (config.auth.mode === 'github' && oauth) {
        // A board on http loopback is a dev board: its clients may be too (the config refuses http anywhere else).
        const fetcher = createCimdFetcher({ allowLoopback: new URL(config.mcp.resource).protocol === 'http:' });
        const resolveClient = createClientResolver({ oauth, fetcher, log: app.log });
        await app.register(oauthRoutes({ config, auth, oauth, resolveClient }));
    }
    await app.register(mcpRoutes, {
        version,
        batches: config.batches.enabled,
        origin: new URL(config.mcp.resource).origin,
        metrics,
        streamsPerOrg: config.requestLimits.streamsPerOrg,
    });
}
