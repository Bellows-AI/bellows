import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../src/app.js';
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
import { statsRegistry } from './helpers-registry-stats.js';
import { stubTelemetryClient, type TelemetryStub } from './helpers-telemetry.js';

const SETTLE_TICKS = 5;

/** Builds the app a harness drives: `buildApp` (`harness-app.ts`) or `buildAreaApp` over a suite's areas. */
export type BuildApp = (deps: AppDeps) => Promise<FastifyInstance>;

export interface HarnessOptions {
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
}

/** The harness over whichever app `build` makes: the one body `harness` and `areaHarness` both are. */
export async function harnessOver(
    build: BuildApp,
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
    }: HarnessOptions = {}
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
    const app = await build({
        config,
        orgs,
        auth,
        identity,
        appSlug,
        installationListing,
        now: () => clock,
    });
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

/** What `buildWithAuth` takes after the builder: the auth config, the sign-in store, registry parts, dep overrides. */
export type BuildWithAuthArgs = [
    auth: AuthConfig,
    store: AuthStore,
    parts: Omit<NonNullable<Parameters<typeof staticRegistry>[0]>, 'config' | 'telemetry'>,
    deps?: Partial<AppDeps>,
];

/**
 * The app `build` makes under `auth`, signed in through `store`, over a static registry built from `parts` with
 * the stub telemetry client; `deps` adds or overrides any buildApp dependency.
 */
export function buildWithAuthOver(build: BuildApp, ...[auth, store, parts, deps = {}]: BuildWithAuthArgs) {
    const config = testConfig({ auth });
    return build({
        config,
        orgs: statsRegistry({ config, telemetry: stubTelemetryClient(), ...parts }),
        store: telemetryStoreStub(),
        auth: store,
        // The worker routes accept TEST_DRIVER_CREDENTIAL as the pool.
        driverCredentials: testDriverCredentials,
        ...deps,
    });
}

export { jobStoreSlice, staticRegistry } from './helpers-registry.js';
