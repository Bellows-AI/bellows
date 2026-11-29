import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { OAuthStore } from '../src/auth/oauth-store.js';
import type { AgentTitle } from '../src/db/agent-title.js';
import type { OperationReceipts } from '../src/db/operation-receipts.js';
import type { ConnectionListing } from '../src/routes/connection-credential.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { telemetryStoreStub } from './helpers-harness.js';
import { staticRegistry } from './helpers-registry.js';
import { trackApps } from './helpers-http.js';
import { memoryUploadCapabilities } from './helpers-upload-capability.js';

/**
 * Characterization of the route table `buildApp` assembles under the fixed test config: written before the
 * routes were registered per area, it pins that registering by area changes no route.
 */
describe('buildApp route table', () => {
    const track = trackApps();

    it('registers the same routes with no auth and no optional dependency', async () => {
        const config = testConfig();
        const app = track(await buildApp({ config, orgs: staticRegistry({ config }), version: '1.2.3' }));
        await app.ready();
        await expect(app.printRoutes({ commonPrefix: false, includeHooks: true })).toMatchFileSnapshot(
            './__snapshots__/app-routes.bare.txt'
        );
    });

    it('registers the same routes with an auth store', async () => {
        const config = testConfig();
        const app = track(
            await buildApp({ config, orgs: staticRegistry({ config }), auth: memoryAuthStore(), version: '1.2.3' })
        );
        await app.ready();
        await expect(app.printRoutes({ commonPrefix: false, includeHooks: true })).toMatchFileSnapshot(
            './__snapshots__/app-routes.auth.txt'
        );
    });

    it('registers the same routes with every optional route on', async () => {
        const config = testConfig({
            auth: githubAuth(),
            webRoot: tmpdir(),
            webhookSecret: 'webhook-secret',
            mcp: { enabled: true, resource: 'https://board.example.test/api/mcp', trustedOrigins: [] },
            commerce: { enabled: true, url: 'https://commerce.example/', token: 'commerce-token-0123456789abcdef-xyz' },
        });
        const app = track(
            await buildApp({
                config,
                orgs: staticRegistry({ config }),
                store: telemetryStoreStub(),
                auth: memoryAuthStore(),
                oauth: {} as OAuthStore,
                uploadCapabilities: memoryUploadCapabilities().store,
                commercePlanWriter: { put: async () => ({ verdict: 'stored' }) },
                providerKeys: { verify: async () => ({ ok: true }) },
                attemptOfLease: async () => ({ ok: false, pending: false }),
                pairMatches: async () => ({ ok: false, pending: false }),
                integrations: {
                    flowOf: () => ({
                        startAuthorization: async () => ({ ok: false as const, reason: 'unknown-provider' as const }),
                        completeAuthorization: async () => ({
                            ok: false as const,
                            returnTo: '/',
                            failure: 'state-mismatch' as const,
                        }),
                        recoverAuthorization: async () => 'idle' as const,
                    }),
                    resolverOf: () => ({
                        resolveCredential: async () => ({
                            ok: false as const,
                            outcome: { outcome: 'forbidden' as const, reason: 'principal-mismatch' as const },
                        }),
                    }),
                },
                version: '1.2.3',
            })
        );
        await app.ready();
        await expect(app.printRoutes({ commonPrefix: false, includeHooks: true })).toMatchFileSnapshot(
            './__snapshots__/app-routes.optional.txt'
        );
    });

    // Each of these gates a route on one dependency; the snapshots above leave them unset.
    it('registers the runner routes that wait on the receipts, the title write and the connection list', async () => {
        const config = testConfig();
        const app = track(
            await buildApp({
                config,
                orgs: staticRegistry({ config }),
                attemptOfLease: async () => ({ ok: false, pending: false }),
                pairMatches: async () => ({ ok: false, pending: false }),
                operationReceipts: {} as OperationReceipts,
                agentTitle: {} as AgentTitle,
                connectionListing: {} as ConnectionListing,
                integrations: {
                    resolverOf: () => ({
                        resolveCredential: async () => ({
                            ok: false as const,
                            outcome: { outcome: 'forbidden' as const, reason: 'principal-mismatch' as const },
                        }),
                    }),
                },
                version: '1.2.3',
            })
        );
        await app.ready();
        await expect(app.printRoutes({ commonPrefix: false, includeHooks: true })).toMatchFileSnapshot(
            './__snapshots__/app-routes.runner.txt'
        );
    });

    it('registers the MCP endpoint under auth mode none', async () => {
        const config = testConfig({
            mcp: { enabled: true, resource: 'http://127.0.0.1:8080/api/mcp', trustedOrigins: [] },
        });
        const app = track(
            await buildApp({ config, orgs: staticRegistry({ config }), auth: memoryAuthStore(), version: '1.2.3' })
        );
        await app.ready();
        await expect(app.printRoutes({ commonPrefix: false, includeHooks: true })).toMatchFileSnapshot(
            './__snapshots__/app-routes.mcp-none.txt'
        );
    });
});
