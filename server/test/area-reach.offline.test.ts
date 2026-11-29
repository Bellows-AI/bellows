import { describe, expect, it } from 'vitest';
import { APP, WHOLE_APP_SMOKE, closureOf, offlineSuites } from './helpers-reach.js';

/**
 * Among the offline server suites only the whole-app smoke set loads `app.ts`; every other suite drives the base app
 * plus the areas it names. The shared helpers are split so a suite loads only what its own imports need: the config
 * defaults carry no telemetry fixture parser and the registry no stats service.
 */

const suites = offlineSuites();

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
