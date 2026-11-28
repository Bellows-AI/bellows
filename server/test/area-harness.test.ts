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

// A route module is one `app.ts` imports from `routes/` or `mcp/` (whatever helper then registers it) or one that
// declares a route itself: shared helpers beside them (the error handler, the guards) are not areas.
const ROUTE_DECLARATION = /\bapp\.(get|post|put|patch|delete|route|all)\(/;
const sourceDir = (dir: string): string[] =>
    readdirSync(resolve(ROOT, dir), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
        .map((entry) => relative(ROOT, resolve(entry.parentPath, entry.name)));
const appRouteModules = new Set([
    ...importEdges(APP, readFileSync(resolve(ROOT, APP), 'utf8'))
        .filter(({ specifier, typeOnly }) => !typeOnly && /^\.\/(routes|mcp)\//.test(specifier))
        .map(({ specifier }) => resolveSpecifier(APP, specifier)),
    ...['server/src/routes', 'server/src/mcp']
        .flatMap(sourceDir)
        .filter((file) => ROUTE_DECLARATION.test(readFileSync(resolve(ROOT, file), 'utf8'))),
]);

describe('per-area harness reach', () => {
    it('the jobs area harness reaches neither app.ts nor another area’s route modules', () => {
        const closure = closureOf('server/test/harness-area.ts');
        expect(closure.has(APP)).toBe(false);
        // Every route module the app registers, however it is reached, but the jobs area's own. Two stay, both shared
        // helpers living in another area's module (`parseConnectionIds`, `MAX_AGENT_MODEL_LENGTH`) that 579b moves out.
        const registered = [...closure].filter((file) => appRouteModules.has(file));
        const foreign = registered.filter((file) => !JOBS_AREA_ROUTES.includes(file) && !file.startsWith(JOBS_ROUTES));
        expect(foreign).toEqual(['server/src/routes/agent-default.ts', 'server/src/routes/connections.ts']);
        expect([...closure].some((file) => file.startsWith(JOBS_ROUTES))).toBe(true);
    });

    const suites = sourceDir('server/test').filter((file) => /\/routes\.jobs.*\.test\.ts$/.test(file));

    it('finds the routes.jobs suites', () => {
        expect(suites.length).toBeGreaterThanOrEqual(7);
    });

    it.each(suites)('%s does not reach app.ts', (suite) => {
        expect(closureOf(suite).has(APP)).toBe(false);
    });
});
