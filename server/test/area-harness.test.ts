import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The value-import closure of the per-area harness and of the jobs suites: a test for one area must not load the
 * whole app, so none of them may reach `app.ts` or another area's route modules.
 */

const { importEdges } = (await import(new URL('../../scripts/import-edges.mjs', import.meta.url).href)) as {
    importEdges: (path: string, text: string) => { specifier: string; typeOnly: boolean }[];
};

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = resolve(SERVER, '..');
const APP = 'server/src/app.ts';
const JOBS_ROUTES = 'server/src/routes/jobs/';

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

const JOBS_AREA_ROUTES = ['server/src/routes/attachments.ts'];

const appRouteModules = importEdges(APP, readFileSync(resolve(ROOT, APP), 'utf8'))
    .filter(({ specifier, typeOnly }) => !typeOnly && specifier.startsWith('./routes/'))
    .map(({ specifier }) => resolveSpecifier(APP, specifier));

const routeModules = (dir: string): string[] =>
    readdirSync(resolve(ROOT, dir), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
        .map((entry) => relative(ROOT, resolve(entry.parentPath, entry.name)));

describe('per-area harness reach', () => {
    it('the jobs area harness reaches neither app.ts nor another area’s route modules', () => {
        const closure = closureOf('server/test/harness-area.ts');
        expect(closure.has(APP)).toBe(false);
        // Every route module the whole app registers, but the jobs area's own. `connections.ts` stays allowed: the
        // job routes parse a connection id list with its `parseConnectionIds`, a helper 579b moves out.
        const registered = [...closure].filter((file) => appRouteModules.includes(file));
        const foreign = registered.filter((file) => !JOBS_AREA_ROUTES.includes(file) && !file.startsWith(JOBS_ROUTES));
        expect(foreign).toEqual(['server/src/routes/connections.ts']);
        expect([...closure].some((file) => file.startsWith(JOBS_ROUTES))).toBe(true);
    });

    const suites = routeModules('server/test').filter((file) => /\/routes\.jobs.*\.test\.ts$/.test(file));

    it('finds the routes.jobs suites', () => {
        expect(suites.length).toBeGreaterThanOrEqual(7);
    });

    it.each(suites)('%s does not reach app.ts', (suite) => {
        expect(closureOf(suite).has(APP)).toBe(false);
    });
});
