import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Among the offline server suites only the whole-app smoke set loads `app.ts`; every other suite drives the base app
 * plus the areas it names. The shared helpers are split so a suite loads only what its own imports need: the config
 * defaults carry no telemetry fixture parser and the registry no stats service.
 */

const { importEdges } = (await import(new URL('../../scripts/import-edges.mjs', import.meta.url).href)) as {
    importEdges: (path: string, text: string) => { specifier: string; typeOnly: boolean }[];
};

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = 'server/src/app.ts';

/** Route table snapshot, auth applied to every route, the error envelope, and the boot refusal through `start()`. */
const WHOLE_APP_SMOKE = [
    'server/test/app-routes.test.ts',
    'server/test/auth.enforcement.test.ts',
    'server/test/auth.route-role.test.ts',
    'server/test/routes.error-handler.test.ts',
    'server/test/secrets.boot.test.ts',
];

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
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => `server/test/${name}`)
    .filter((file) => !WHOLE_APP_SMOKE.includes(file));

describe('offline server suites reach', () => {
    it('finds the offline suites', () => {
        expect(suites.length).toBeGreaterThanOrEqual(150);
    });

    it.each(suites)('%s does not reach app.ts', (suite) => {
        expect(closureOf(suite).has(APP)).toBe(false);
    });

    it.each(WHOLE_APP_SMOKE)('the whole-app smoke suite %s still reaches the real app', (suite) => {
        expect(closureOf(suite).has(APP)).toBe(true);
    });

    it('the config defaults load no telemetry fixture parser', () => {
        expect(closureOf('server/test/helpers-config.ts').has('server/src/telemetry/fixture-client.ts')).toBe(false);
    });

    it('the lean registry loads no stats service or repo source, the stats registry does', () => {
        const lean = closureOf('server/test/helpers-registry.ts');
        expect(lean.has('server/src/stats-service.ts')).toBe(false);
        expect(lean.has('server/src/github/repo-source.ts')).toBe(false);
        expect(closureOf('server/test/helpers-registry-stats.ts').has('server/src/stats-service.ts')).toBe(true);
    });

    it('the shared harness loads no app: the whole-app builders live in their own module', () => {
        expect(closureOf('server/test/helpers-harness.ts').has(APP)).toBe(false);
        expect(closureOf('server/test/harness-app.ts').has(APP)).toBe(true);
    });
});
