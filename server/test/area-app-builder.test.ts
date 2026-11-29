import { describe, expect, it } from 'vitest';
import { testConfig } from './helpers-config.js';
import { buildAreaApp } from './helpers-harness-area.js';
import { staticRegistry } from './helpers-registry.js';

/**
 * The area app builder refuses wiring only `buildApp` performs. The suites' reach is pinned by
 * `area-reach.offline.test.ts`; the whole-app smoke suites are the only ones that keep `app.ts`.
 */

describe('the area app builder', () => {
    it('buildAreaApp refuses wiring only buildApp performs, so a negative assertion cannot pass on its absence', async () => {
        const config = testConfig({ webRoot: '/tmp' });
        await expect(buildAreaApp({ config, orgs: staticRegistry({ config }) }, [])).rejects.toThrow(/webRoot/);
        const plain = testConfig();
        await expect(
            buildAreaApp(
                { config: plain, orgs: staticRegistry({ config: plain }), notificationConnectors: {} as never },
                []
            )
        ).rejects.toThrow(/notificationConnectors/);
    });
});
