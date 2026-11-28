import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { memoryAuthStore, staticRegistry, testConfig } from './helpers.js';
import { trackApps } from './helpers-http.js';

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
        await expect(app.printRoutes({ commonPrefix: false })).toMatchFileSnapshot(
            './__snapshots__/app-routes.bare.txt'
        );
    });

    it('registers the same routes with an auth store', async () => {
        const config = testConfig();
        const app = track(
            await buildApp({ config, orgs: staticRegistry({ config }), auth: memoryAuthStore(), version: '1.2.3' })
        );
        await app.ready();
        await expect(app.printRoutes({ commonPrefix: false })).toMatchFileSnapshot(
            './__snapshots__/app-routes.auth.txt'
        );
    });
});
