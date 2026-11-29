import { describe, expect, it } from 'vitest';
import { closureOf, sourceDir, valueImportsOf } from './helpers-reach.js';

/**
 * The value-import edges that keep `vitest related` narrow: type-only imports are
 * stripped before a test runs, so only a value import couples a file to what it imports. Each case
 * names an entry module and the directory its closure of VALUE imports must never reach; a change
 * to the unreachable side then cannot re-run the entry's importers.
 *
 * The second block pins the area boundaries the graph already respects (`scripts/import-graph.mjs` names an area by
 * its first directory under `<pkg>/src/`): a lower area never imports the area built on it, which is also what keeps
 * `auth`, `notifications` and the web `api` out of a cycle with `routes` and `panels`.
 */
const SRC = 'server/src/';

describe('value-import boundaries', () => {
    it.each([
        ['config.ts', ['artifacts/', 'db/', 'routes/']],
        ['config-artifacts.ts', ['artifacts/', 'db/', 'routes/']],
        ['artifacts/keys.ts', ['config', 'db/']],
        ['db/workflows/workflow-blocks/index.ts', ['db/jobs/', 'db/batches/']],
        ['routes/jobs/job-idempotency.ts', ['db/jobs/job-store-rows.ts', 'db/batches/']],
        ['routes/batches/batch-handlers.ts', ['db/jobs/job-store-rows.ts', 'db/batches/batch-store.ts']],
    ])('%s never reaches %j through value imports', (entry, forbidden) => {
        const reached = [...closureOf(`${SRC}${entry}`)].map((file) => file.slice(SRC.length));
        const offending = reached.filter((file) => forbidden.some((prefix) => file.startsWith(prefix)));
        // The entry itself may live under a forbidden prefix (artifacts/keys.ts under artifacts/).
        expect(offending.filter((file) => file !== entry)).toEqual([]);
    });
});

/** The areas a lower area may never import: each is built on it, or beside it as a peer. */
const ROUTE_LAYER = ['routes', 'auth', 'mcp', 'notifications'];
const AREA_BOUNDARIES: [string, string, string[]][] = [
    ['server', 'auth', ['routes', 'notifications']],
    ['server', 'notifications', ['routes']],
    ['server', 'mcp', ['routes']],
    ['server', 'integrations', ['routes', 'notifications']],
    ['server', 'db', ROUTE_LAYER],
    ['server', 'telemetry', ROUTE_LAYER],
    ['server', 'secrets', ROUTE_LAYER],
    ['server', 'artifacts', ROUTE_LAYER],
    ['server', 'github', [...ROUTE_LAYER, 'db']],
    ['server', 'workspace', ROUTE_LAYER],
    ['server', 'skills', ROUTE_LAYER],
    ['web', 'api', ['panels', 'components', 'pages', 'onboarding', 'providers', 'settings']],
    ['web', 'settings', ['panels', 'components', 'pages']],
    ['web', 'charts', ['api', 'panels', 'components', 'pages', 'onboarding', 'providers', 'workspace']],
    ['web', 'workspace', ['api', 'panels', 'components', 'pages', 'onboarding', 'providers']],
];

describe('area boundaries', () => {
    it.each(AREA_BOUNDARIES)('%s/src/%s never value-imports %j', (pkg, area, forbidden) => {
        const files = sourceDir(`${pkg}/src/${area}`).filter((file) => /\.tsx?$/.test(file));
        expect(files.length).toBeGreaterThan(0);
        const crossings = files.flatMap((file) =>
            valueImportsOf(file)
                .filter((target) => forbidden.some((other) => target.startsWith(`${pkg}/src/${other}/`)))
                .map((target) => `${file} -> ${target}`)
        );
        expect(crossings).toEqual([]);
    });
});
