import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP, ROOT, closureOf, sourceDir, valueImportsOf } from './helpers-reach.js';

/**
 * The value-import closure of the per-area harnesses: a test for one area must not load the whole app, so none of
 * them may reach `app.ts`, and the jobs one no other area's route modules. The suites are pinned by
 * `area-reach.offline.test.ts`.
 */

const JOBS_ROUTES = 'server/src/routes/jobs/';

const JOBS_AREA_ROUTES = ['server/src/routes/attachments.ts'];

// A route module is one `app.ts` imports from `routes/` or `mcp/` (whatever helper then registers it) or one that
// declares a route itself: shared helpers beside them (the error handler, the guards) are not areas.
const ROUTE_DECLARATION = /\bapp\.(get|post|put|patch|delete|route|all)\(/;
const AREAS = sourceDir('server/src/areas');
const appRouteModules = new Set([
    ...[APP, ...AREAS].flatMap(valueImportsOf).filter((file) => /^server\/src\/(routes|mcp)\//.test(file)),
    ...['server/src/routes', 'server/src/mcp']
        .flatMap(sourceDir)
        .filter((file) => ROUTE_DECLARATION.test(readFileSync(resolve(ROOT, file), 'utf8'))),
]);

describe('per-area harness reach', () => {
    it('the jobs area harness reaches neither app.ts nor another area’s route modules', () => {
        const closure = closureOf('server/test/harness-area.ts');
        expect(closure.has(APP)).toBe(false);
        // Every route module the app registers, however it is reached, but the jobs area's own. One stays, a shared
        // helper living in another area's module (`MAX_AGENT_MODEL_LENGTH`).
        const registered = [...closure].filter((file) => appRouteModules.has(file));
        const foreign = registered.filter((file) => !JOBS_AREA_ROUTES.includes(file) && !file.startsWith(JOBS_ROUTES));
        expect(foreign).toEqual(['server/src/routes/agent-default.ts']);
        expect([...closure].some((file) => file.startsWith(JOBS_ROUTES))).toBe(true);
    });

    const harnesses = sourceDir('server/test').filter(
        (file) => /\/harness-[^/]*\.ts$/.test(file) && !file.endsWith('/harness-app.ts')
    );

    it('finds the per-area harnesses', () => {
        expect(harnesses.length).toBeGreaterThanOrEqual(3);
    });

    it.each(harnesses)('%s does not reach app.ts', (harness) => {
        expect(closureOf(harness).has(APP)).toBe(false);
    });
});

describe('every area registers itself', () => {
    it('app.ts value-imports no route module directly, only areas', () => {
        const direct = valueImportsOf(APP).filter((file) => /^server\/src\/(routes|mcp|oauth)\//.test(file));
        expect(direct).toEqual([]);
        expect(valueImportsOf(APP).filter((file) => file.startsWith('server/src/areas/')).length).toBeGreaterThan(5);
    });

    it('the jobs area no longer reaches the connections routes', () => {
        expect(closureOf('server/src/areas/jobs.ts').has('server/src/routes/connections.ts')).toBe(false);
    });

    it('the helpers re-export barrel is gone', () => {
        expect(existsSync(resolve(ROOT, 'server/test/helpers.ts'))).toBe(false);
    });

    const helpers = sourceDir('server/test').filter(
        (file) => /\/helpers[^/]*\.ts$/.test(file) && !file.endsWith('/helpers-harness.ts')
    );

    it('finds the per-area helpers', () => {
        expect(helpers.length).toBeGreaterThan(10);
    });

    it.each(helpers)('%s does not reach app.ts', (helper) => {
        expect(closureOf(helper).has(APP)).toBe(false);
    });
});
