import type { FastifyInstance } from 'fastify';
import { createBaseApp } from '../src/app-base.js';
import type { AppDeps } from '../src/app.js';
import { readVersion } from '../src/version.js';
import {
    type BuildWithAuthArgs,
    type HarnessOptions,
    buildWithAuthOver,
    harnessOver,
    telemetryStoreStub,
} from './helpers-harness.js';

/** What every `register<Area>Area` is given: the app's deps with the defaults `buildApp` fills in. */
export type AreaDeps = AppDeps & { version: string; now: () => number };

/** A `register<Area>Area` function from `server/src/areas/`; each reads only the deps it names. */
export type AreaRegistrar = (app: FastifyInstance, deps: AreaDeps) => Promise<void>;

/**
 * The base app `buildApp` starts from plus the areas the suite names, in the order given: a test imports the area
 * modules it drives instead of loading the whole app. A route outside those areas is unmounted and answers 404, so a
 * missing area fails the test rather than being absorbed.
 */
export async function buildAreaApp(deps: AppDeps, areas: readonly AreaRegistrar[]): Promise<FastifyInstance> {
    // Wiring only `buildApp` performs: dropping it silently would let a negative assertion pass on a missing route.
    if (deps.config.webRoot !== null) throw new Error('buildAreaApp does not serve config.webRoot: use buildApp');
    if (deps.notificationConnectors !== undefined) {
        throw new Error('buildAreaApp does not read notificationConnectors: use buildApp');
    }
    const { version = readVersion(), now = Date.now } = deps;
    const app = await createBaseApp({ ...deps, now });
    for (const register of areas) await register(app, { ...deps, version, now });
    return app;
}

/** `harness` over the named areas only (`harness-app.ts` builds the whole app). */
export const areaHarness = (areas: readonly AreaRegistrar[], options?: HarnessOptions) =>
    harnessOver((deps) => buildAreaApp(deps, areas), options);

export { telemetryStoreStub };

/**
 * `buildApp`, `harness` and `buildWithAuth` bound to one suite's areas, so a suite swaps its whole-app builders for
 * these by name and keeps every call site. `buildWithAuth` is the app under `auth`, signed in through `store`, over a
 * static registry built from `parts` with the stub telemetry client; `deps` adds or overrides any buildApp dependency.
 */
export function forAreas(areas: readonly AreaRegistrar[]) {
    return {
        buildApp: (deps: AppDeps) => buildAreaApp(deps, areas),
        harness: (options?: HarnessOptions) => areaHarness(areas, options),
        buildWithAuth: (...args: BuildWithAuthArgs) => buildWithAuthOver((deps) => buildAreaApp(deps, areas), ...args),
    };
}
