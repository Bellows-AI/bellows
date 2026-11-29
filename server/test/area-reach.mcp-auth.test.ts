import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { testConfig } from './helpers-config.js';
import { buildAreaApp } from './helpers-harness-area.js';
import { staticRegistry } from './helpers-registry.js';

/**
 * The MCP, auth and OAuth suites drive the base app plus the areas they name, never the whole `buildApp`: the value
 * closure of each excludes `app.ts`. The whole-app smoke suites below are the only ones that keep it, and they are
 * what pins the real wiring (every route registered, auth applied, the error envelope).
 */

const { importEdges } = (await import(new URL('../../scripts/import-edges.mjs', import.meta.url).href)) as {
    importEdges: (path: string, text: string) => { specifier: string; typeOnly: boolean }[];
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = 'server/src/app.ts';

/** Route table snapshot, auth applied to every route, the error envelope through the real routes. */
const WHOLE_APP_SMOKE = [
    'server/test/app-routes.test.ts',
    'server/test/auth.enforcement.test.ts',
    'server/test/auth.route-role.test.ts',
    'server/test/routes.error-handler.test.ts',
];

const CONVERTED = /^(mcp\.|auth\.|routes\.oauth-|otel\.scrub|metrics|request-limits|secrets\.boundary).*\.test\.ts$/;

function resolveSpecifier(from: string, specifier: string): string | null {
    const base = resolve(ROOT, dirname(from), specifier.replace(/\.js$/, ''));
    for (const candidate of [`${base}.ts`, `${base}.tsx`, resolve(base, 'index.ts')]) {
        if (existsSync(candidate)) return relative(ROOT, candidate);
    }
    return null;
}

function closureOf(entry: string): Set<string> {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
        const file = queue.pop()!;
        if (seen.has(file)) continue;
        seen.add(file);
        for (const { specifier, typeOnly } of importEdges(file, readFileSync(resolve(ROOT, file), 'utf8'))) {
            if (typeOnly || !specifier.startsWith('.')) continue;
            const target = resolveSpecifier(file, specifier);
            if (target) queue.push(target);
        }
    }
    return seen;
}

const suites = readdirSync(resolve(ROOT, 'server/test'))
    .filter((name) => CONVERTED.test(name))
    .map((name) => `server/test/${name}`)
    .filter((file) => !WHOLE_APP_SMOKE.includes(file));

describe('MCP, auth and OAuth suites reach', () => {
    it('finds the converted suites', () => {
        expect(suites.length).toBeGreaterThanOrEqual(30);
    });

    it.each(suites)('%s does not reach app.ts', (suite) => {
        expect(closureOf(suite).has(APP)).toBe(false);
    });

    it.each(WHOLE_APP_SMOKE)('the whole-app smoke suite %s still builds the real app', (suite) => {
        expect(closureOf(suite).has(APP)).toBe(true);
    });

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
