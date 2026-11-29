import type { FastifyInstance } from 'fastify';
import { createBaseApp } from '../src/app-base.js';
import type { AppDeps } from '../src/app.js';
import { readVersion } from '../src/version.js';
import type { GitHubIdentityClient } from '../src/auth/github.js';
import type { AuthStore } from '../src/auth/store.js';
import type { AppConfig, AuthConfig } from '../src/config.js';
import type { EnvVarStore } from '../src/db/env-var-store.js';
import type { UserExecutorStore } from '../src/db/user-executor-store.js';
import type { WorkflowStore } from '../src/db/workflows/workflow-store.js';
import type { OrgRuntime } from '../src/orgs.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { createStatsService } from '../src/stats-service.js';
import type { InstallationRepo } from '../src/github/app-client.js';
import type { TelemetryStore } from '../src/telemetry/store.js';
import { testConfig, testDriverCredentials } from './helpers-config.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient, type TelemetryStub } from './helpers-telemetry.js';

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

/** `harness` over the named areas only (`helpers-harness.ts` builds the whole app). */
const SETTLE_TICKS = 5;

export async function areaHarness(
    areas: readonly AreaRegistrar[],
    {
        config: overrides,
        telemetry: telemetryOption,
        auth,
        identity,
        repos: repoList,
        userExecutors,
        envVars,
        appSlug,
        installationListing,
        orgsFor,
        workflows,
        providerConnections,
    }: {
        config?: Partial<AppConfig>;
        /** Defaults to the fixture stub, so route tests get a populated payload without a database. */
        telemetry?: TelemetryStub;
        /**
         * Absent by default, which builds the app with NO auth at all — no hook, no /api/auth routes.
         *
         * That default is what lets the route-test files written before accounts existed keep driving
         * `app.inject()` with no cookie. A test that is about auth passes a store explicitly.
         */
        auth?: AuthStore;
        identity?: GitHubIdentityClient;
        /** Which repos this org measures. Defaults to the one the fixture PRs are stamped with. */
        repos?: readonly { owner: string; name: string }[];
        /** Absent by default, which leaves the executor routes answering 503. */
        userExecutors?: UserExecutorStore;
        /** Absent by default, which leaves the env routes answering 503. */
        envVars?: EnvVarStore;
        /** The install-page slug, for the callback's 0-installations redirect. Absent offline. */
        appSlug?: () => Promise<string>;
        /**
         * Repos one installation can see, for the onboarding screen's per-org checkboxes.
         * Absent by default, which leaves the screen reporting repo tracking as unavailable — the
         * offline shape, where there is no App client to ask.
         */
        installationListing?: (installationId: string) => Promise<InstallationRepo[] | null>;
        /**
         * Overrides which org ids the registry answers for. Tests are single-org, so the default
         * answers for EVERY id with the same runtime — the honest shape for a harness that has no
         * database: every route reads the org its caller carries, and here every caller resolves.
         */
        orgsFor?: readonly string[];
        /** Absent by default, which leaves the workflow routes answering 503. */
        workflows?: WorkflowStore;
        /** Absent by default, which leaves the connection fields on executor rows null. */
        providerConnections?: OrgRuntime['providerConnections'];
    } = {}
) {
    const config = testConfig(overrides);
    const telemetry = telemetryOption ?? stubTelemetryClient();
    const repos = staticRepoSource(repoList ?? [{ owner: 'Bellows-AI', name: 'bellows.ai' }]);
    let clock = Date.parse('2026-08-21T12:00:00.000Z');
    const service = createStatsService({
        config,
        repos,
        telemetry,
        now: () => clock,
    });
    const executors = userExecutors;
    // The same factory the route tests use directly — one registry shape, not two that drift.
    // `service` rides in so the runtime shares the harness's controllable clock.
    const orgs = staticRegistry({
        config,
        repos,
        telemetry,
        service,
        envVars,
        workflows,
        userExecutors: executors,
        providerConnections,
        ...(orgsFor ? { orgsFor } : {}),
    });
    const app = await buildAreaApp(
        {
            config,
            orgs,
            auth,
            identity,
            appSlug,
            installationListing,
            now: () => clock,
        },
        areas
    );
    return {
        app,
        orgs,
        repos,
        service,
        telemetry,
        executors,
        advance: (ms: number) => {
            clock += ms;
        },
        /** Lets the single-flight refresh promise settle without real timers. */
        settle: async () => {
            for (let i = 0; i < SETTLE_TICKS; i += 1) await new Promise((r) => setImmediate(r));
        },
    };
}

/** A telemetry store that accepts every write and keeps none — for tests that never read it back. */
export const telemetryStoreStub = (): TelemetryStore => ({
    async insertMetrics() {
        return 0;
    },
    async recordBranch() {},
    async claimSessions() {
        return new Set<string>();
    },
});

/**
 * `buildApp`, `harness` and `buildWithAuth` bound to one suite's areas, so a suite swaps its whole-app builders for
 * these by name and keeps every call site. `buildWithAuth` is the app under `auth`, signed in through `store`, over a
 * static registry built from `parts` with the stub telemetry client; `deps` adds or overrides any buildApp dependency.
 */
export function forAreas(areas: readonly AreaRegistrar[]) {
    return {
        buildApp: (deps: AppDeps) => buildAreaApp(deps, areas),
        harness: (options?: Parameters<typeof areaHarness>[1]) => areaHarness(areas, options),
        buildWithAuth: (
            auth: AuthConfig,
            store: AuthStore,
            parts: Omit<NonNullable<Parameters<typeof staticRegistry>[0]>, 'config' | 'telemetry'>,
            deps: Partial<AppDeps> = {}
        ) => {
            const config = testConfig({ auth });
            return buildAreaApp(
                {
                    config,
                    orgs: staticRegistry({ config, telemetry: stubTelemetryClient(), ...parts }),
                    store: telemetryStoreStub(),
                    auth: store,
                    // The worker routes accept TEST_DRIVER_CREDENTIAL as the pool.
                    driverCredentials: testDriverCredentials,
                    ...deps,
                },
                areas
            );
        },
    };
}
