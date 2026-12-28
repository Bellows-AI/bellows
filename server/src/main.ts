import type { Sql } from 'postgres';
import type { UploadCapabilityStore } from './attachments/upload-capability-store.js';
import type { OAuthStore } from './auth/oauth-store.js';
import { type AppDeps, buildApp } from './app.js';
import { createAuthStore } from './areas/stores/auth.js';
import { commercePlanWriter } from './areas/stores/commerce.js';
import { mcpStores } from './areas/stores/mcp.js';
import {
    createOrgOfIngest,
    createOrgOfJob,
    createOrgOfLease,
    createOrgOfReclaim,
    createTaskCaller,
    runnerCredentialDeps,
} from './areas/stores/runner-credentials.js';
import { telemetryStore } from './areas/stores/stats.js';
import {
    callbackPath,
    createGitHubIdentityClient,
    GitHubAuthError,
    type GitHubIdentityClient,
    type ReachableInstallations,
} from './auth/github.js';
import { startOAuthSweep } from './auth/oauth-sweep.js';
import { membershipGuardFor } from './auth/membership-guard.js';
import { bootstrappedDriverCredentials } from './auth/driver-credentials.js';
import { orgKeyDeriver } from './auth/org-key.js';
import { type AppConfig, resolveConfig, type GitHubConfig } from './config.js';
import { createProviderKeys } from './provider-keys/verify.js';
import { LOCAL_ORG_ID } from './identifiers.js';
import { crossOrgPool, requestPools } from './db/pool.js';
import { createAppSlugProvider } from './github/app-token.js';
import { createGitIdentityProvider, createPatIdentityProvider } from './github/git-identity.js';
import { PAT_MODE_WARNING } from './github/pat-token.js';
import { startBatchLoops } from './batch-loops.js';
import { type ArtifactBackend, createArtifactBackend, prepareArtifactBackend } from './artifacts/backend.js';
import { admissionOccupancy } from './db/jobs/job-store-admission.js';
import { createServerMetrics, type ServerMetrics } from './metrics.js';
import { createOrgRegistry, type OrgRegistry } from './orgs.js';
import { INVOKE_CHECKS } from './routes/agent-invoke.js';
import { migrate } from './db/migrate.js';
import { recheckAccounts, startAccountRecheck } from './integrations/account-recheck.js';
import {
    createIntegrationRuntime,
    recoverIntegrations,
    startIntegrationRecovery,
} from './integrations/integration-recovery.js';
import { combineRegistrations, type ProviderRegistry } from './integrations/provider-registry.js';
import { jiraProvider } from './integrations/providers/jira.js';
import { linearProvider } from './integrations/providers/linear.js';
import { startTempSweep } from './artifacts/fs-store.js';
import { startAttachmentSweep } from './attachments/attachment-collector.js';
import { startSkillSweep } from './skills/skill-collector.js';
import { startSecretCollector } from './secrets/secret-collector.js';
import { startMetricPointOrgBackfill } from './telemetry/org-backfill.js';
import { startExecutorProviderMigration } from './db/executor-provider-migration.js';
import type { CoordinatedSecretStore } from './secrets/postgres-secret-store.js';
import { startOrgPurge } from './db/org-purge.js';
import { startOrgRetention } from './db/org-retention.js';
import { startCommerceDelivery } from './commerce/commerce-loop.js';
import { startAgentReplyDelivery } from './agent-replies/delivery-loop.js';
import { startOrchestrationWakes } from './orchestration/wake-loop.js';
import { startAgentTriggerRetry } from './agents/comment-trigger.js';
import { startNotificationDelivery } from './notifications/delivery-loop.js';
import { productionConnectors } from './notifications/registry.js';
import { createSecretStore, loadSecretBackend } from './secrets/secret-backend.js';
import type { SecretDiagnostic } from './secrets/secret-store.js';
import { logger, root } from './log.js';
import { createClose, createStopRegistry, type Track } from './shutdown.js';

/** One registry: the subscription routes validate against it and delivery sends through it. */
const connectors = productionConnectors();

/**
 * The outbox deliveries run on every replica: closed claims go to the commerce service, off by default
 * (docs/commerce.md); notification rows go through `connectors`, on whenever a public URL is configured (docs/notifications.md).
 */
function startDeliveries({
    config,
    orgs,
    metrics,
    ready,
    track,
}: {
    config: AppConfig;
    orgs: OrgRegistry;
    metrics: ServerMetrics;
    ready: Promise<unknown>;
    track: Track;
}): void {
    startCommerceDelivery({ commerce: config.commerce, orgs, metrics, ready, track });
    startNotificationDelivery({
        connectors,
        publicUrl: config.integrations.callbackOrigin,
        orgs,
        metrics,
        ready,
        track,
    });
    startAgentReplyDelivery({ publicUrl: config.integrations.callbackOrigin, orgs, metrics, ready, track });
    startAgentTriggerRetry({ orgs, checks: INVOKE_CHECKS, metrics, ready, track });
    startOrchestrationWakes({ orgs, metrics, ready, track });
}

/**
 * The garbage collectors run on every replica: unreferenced secret versions and finished operations; abandoned
 * uploads and the files of a removed task; a deleted organization's purge. Each delete re-checks its own guard. The
 * object sweeps and the purge decide by what no org's row references, so they read on the cross-org pool.
 */
function startCollectors({
    crossOrg,
    secrets,
    secretLog,
    artifacts,
    config,
    metrics,
    oauth,
    uploadCapabilities,
    track,
}: {
    crossOrg: { sql: Sql; ready: Promise<unknown> };
    secrets: CoordinatedSecretStore;
    secretLog: (diagnostic: SecretDiagnostic) => void;
    artifacts: ArtifactBackend;
    config: AppConfig;
    metrics: ServerMetrics;
    oauth: OAuthStore;
    uploadCapabilities: UploadCapabilityStore;
    track: Track;
}): void {
    const { ready } = crossOrg;
    void ready.then(() =>
        track(() =>
            startSecretCollector({ collect: () => metrics.timedPass('secret_collect', () => secrets.collect()) })
        )
    );
    const { sweepTemps } = artifacts;
    if (sweepTemps) track(() => startTempSweep(sweepTemps, { log: (m) => artifactsLog.info(m) }));
    void ready.then(() =>
        track(() => startAttachmentSweep({ ...crossOrg, artifacts, config: config.artifacts, metrics }))
    );
    void ready.then(() =>
        track(() =>
            startSkillSweep({
                ...crossOrg,
                artifacts,
                metrics,
                retentionDays: config.artifacts.retentionDays,
                planDefaults: config.planDefaults,
            })
        )
    );
    // A deleted org's purge: an operator's delete anywhere, GitHub's deletion deadline in cloud mode only.
    void ready.then(() =>
        track(() =>
            startOrgPurge({
                sql: crossOrg.sql,
                secrets,
                objects: artifacts.objects,
                prefix: artifacts.prefix,
                deploymentMode: config.deploymentMode,
            })
        )
    );
    // Each org's retention window (docs/retention.md): deletes settled threads, their objects and old telemetry.
    void ready.then(() =>
        track(() =>
            startOrgRetention({
                sql: crossOrg.sql,
                secrets,
                objects: artifacts.objects,
                prefix: artifacts.prefix,
                planDefaults: config.planDefaults,
            })
        )
    );
    // Executors saved before every one needed a provider connection get one holding their key, or a suspension.
    void ready.then(() =>
        track(() =>
            startExecutorProviderMigration({ sql: crossOrg.sql, secrets, secretLog, subscriptionPolicy: config })
        )
    );
    // Expired codes, consent transactions and grant families; only a board that serves MCP ever writes them.
    if (config.mcp.enabled)
        void ready.then(() =>
            track(() => startOAuthSweep(oauth, metrics.timedPass, undefined, () => uploadCapabilities.purgeExpired()))
        );
}

/**
 * One `migrate()` for every feature sharing the schema: two runners would race each other. It runs as the owner
 * (DATABASE_URL) on a one-connection pool that closes once the migrations settle.
 */
function migrateAsOwner(owner: Sql, config: AppConfig): Promise<void> {
    const ready = migrate(owner, {
        localUser: config.auth.mode === 'none',
        log: (m) => migrateLog.info(m),
    });
    ready.catch((e: Error) => migrateLog.error({ err: e }, 'giving up'));
    void ready.then(
        () => owner.end(),
        () => owner.end()
    );
    return ready;
}

/** The PR-driven batch loops and the adoption of what a lost pod left mid-exchange: every replica, after the migrations. */
function startRecovery({
    config,
    orgs,
    metrics,
    ready,
    integrations,
    registry,
    track,
}: {
    config: AppConfig;
    orgs: OrgRegistry;
    metrics: ServerMetrics;
    ready: Promise<unknown>;
    integrations: ReturnType<typeof createIntegrationRuntime>;
    registry: ProviderRegistry;
    track: Track;
}): void {
    // Dispatch survives a missed callback or a restart: the first pass runs now, then on an interval. The batch
    // loops start only when BATCHES_ENABLED; the single-task PR follower always does (docs/batches.md).
    void ready.then(() =>
        track(() =>
            startBatchLoops({
                batchesEnabled: config.batches.enabled,
                orgs,
                timedPass: (loop, fn) => metrics.timedPass(loop, fn),
            })
        )
    );

    // What a lost board pod left mid-exchange or mid-persistence is adopted on every replica; each row is re-checked.
    void ready.then(() =>
        track(() =>
            startIntegrationRecovery((signal) =>
                metrics.timedPass('integration_recover', () => recoverIntegrations(integrations, { signal }))
            )
        )
    );

    // What each connection's account still reaches is asked of its provider (no provider pushes a revocation): on every
    // replica, one at a time behind a lease.
    void ready.then(() =>
        track(() =>
            startAccountRecheck((signal) =>
                metrics.timedPass('account_recheck', () =>
                    recheckAccounts(integrations, { providers: recheckable(registry), signal })
                )
            )
        )
    );
}

interface StartOptions {
    github?: GitHubConfig;
    /** The offline entry's answer to who may sign in where: it has no App to ask GitHub with. */
    installations?: (auth: GitHubAuthConfig) => ReachableInstallations;
}

const artifactsLog = logger('artifacts');
type GitHubAuthConfig = Extract<AppConfig['auth'], { mode: 'github' }>;

const authLog = logger('auth');
const fetchLog = logger('fetch');
const migrateLog = logger('migrate');
const orgLog = logger('org');

/** Every outbound OAuth provider: Jira by ATLASSIAN_CLIENT_ID/SECRET, Linear by LINEAR_CLIENT_ID/SECRET. */
/** The providers whose hooks can say what an account still reaches (`account-recheck.ts`). */
const recheckable = ({ ids, providers }: ProviderRegistry): string[] =>
    ids.filter((id) => providers(id)?.accessibleResources);

const providerKeysFor = ({ deploymentMode, providerCheckAllowedHosts }: AppConfig) =>
    createProviderKeys({ deploymentMode, allowedHosts: providerCheckAllowedHosts });

const providerRegistry = ({ callbackOrigin, jira, linear }: AppConfig['integrations']): ProviderRegistry =>
    combineRegistrations([jiraProvider(jira, callbackOrigin), linearProvider(linear, callbackOrigin)]);

/** The App's slug and the commit identity built on it; the PAT owner's identity on a PAT board; both absent offline. */
function appIdentity(config: AppConfig): Partial<Pick<AppDeps, 'appSlug' | 'gitIdentity'>> {
    if (config.github.mode === 'pat') {
        return { gitIdentity: createPatIdentityProvider({ token: config.github.token, apiUrl: config.github.apiUrl }) };
    }
    if (config.github.mode !== 'app') return {};
    const slug = createAppSlugProvider({ github: config.github }).slug;
    return { appSlug: slug, gitIdentity: createGitIdentityProvider({ slug, apiUrl: config.github.apiUrl }) };
}

/** The sign-in client, its membership decision made by the App, or by the offline entry's stand-in. */
function identityClient(
    auth: AppConfig['auth'],
    byApp: ReachableInstallations | undefined,
    offline: StartOptions['installations']
): GitHubIdentityClient | undefined {
    if (auth.mode !== 'github') return undefined;
    const unavailable: ReachableInstallations = async () => {
        throw new GitHubAuthError('no GitHub App to list installations with');
    };
    return createGitHubIdentityClient(auth, byApp ?? offline?.(auth) ?? unavailable);
}

/** One boot line naming the GitHub credential, and a loud one when the API host is not api.github.com. */
function logGitHubCredential(github: AppConfig['github']): void {
    if (github.mode === 'none') {
        fetchLog.info('no GitHub credential: serving stored data only, nothing will be fetched or cloned');
        return;
    }
    if (github.mode === 'app') {
        fetchLog.info(`GitHub App ${github.appId}; installation tokens are minted per organization`);
    } else {
        fetchLog.warn(PAT_MODE_WARNING);
    }
    // Loud, for the reason the OAuth authorize URL is: an API host that could be redirected in a
    // file shipping with a deployment is somewhere to send a credential, so the only defence is
    // that using one is impossible to miss in the log.
    if (github.apiUrl !== 'https://api.github.com') {
        fetchLog.warn(`NOT using api.github.com: API URL is ${github.apiUrl}`);
    }
}

/**
 * The whole wiring, from config to `listen`. Every entry is this function plus one decision about
 * GitHub: `index.ts` reads the environment, which can only ever produce the App; `offline.ts`
 * passes the code-only `none` arm for the harnesses that run with no credential and no network.
 */
export async function start(options: StartOptions = {}): Promise<{ close(): Promise<void> }> {
    const stops = createStopRegistry();
    const { config } = resolveConfig({ env: process.env, ...(options.github ? { github: options.github } : {}) });
    // The orgs are the App's installations now — the process is bound to none of them, which
    // is the point. The mode is what a boot should say out loud.
    orgLog.info(
        config.auth.mode === 'github'
            ? 'organizations are GitHub App installations, materialized at sign-in'
            : `${LOCAL_ORG_ID} (local — AUTH_MODE=none)`
    );

    logGitHubCredential(config.github);

    // Required on every boot, offline included: a dashboard that cannot decrypt must not come up and
    // look healthy. The backend (database, aws) is chosen by SECRETS_BACKEND, which has no default. Throws a
    // message naming the variable, never its value. Read here and handed to the store only, so the keys
    // and provider settings never ride the config into the routes (docs/secrets.md).
    const secretBackend = loadSecretBackend(process.env);

    // Requests run as the request role under the org policies; the paths that read across orgs run on the
    // cross-org pool (docs/row-level-security.md). Every statement on every pool is bounded by
    // DB_STATEMENT_TIMEOUT_MS; db/pool.ts names what lifts it.
    const poolOptions = { max: config.dbPoolMax, statementTimeoutMs: config.dbStatementTimeoutMs };
    const { owner: ownerSql, request: sql, secrets: secretSql } = requestPools(config, poolOptions);
    const crossOrgSql = crossOrgPool(config.databaseUrl, poolOptions);
    // NOT awaited. Migrations retry with backoff for the better part of a minute while the database
    // container starts, and blocking here would hold the whole dashboard hostage to it. Every consumer
    // gates its own queries on `ready` and reports unavailable until then.
    //
    // Under AUTH_MODE=none it also seeds the local organization and the stand-in account every
    // request is attributed to. Github mode seeds nothing: sign-in materializes the orgs.
    const ready = migrateAsOwner(ownerSql, config);
    const crossOrg = { sql: crossOrgSql, ready };

    // The store opens its own transactions, and the claim resolves environment secrets while holding one
    // pooled connection of its own: on a shared pool, `dbPoolMax` concurrent claims would each hold the
    // connection another's store call is waiting for. A pool of its own (connections open lazily, so an
    // idle one costs nothing) means a store call never borrows a claim's pool (docs/secrets.md).
    const secretLog = (d: SecretDiagnostic) => logger('secrets').info(d, 'secret store diagnostic');
    const secrets = createSecretStore({
        sql: secretSql,
        ready,
        backend: secretBackend,
        log: secretLog,
    });

    // The ingest route's write side exists whenever there is somewhere to put an export — which is
    // always, unless telemetry is switched off outright. The store takes the org per report from
    // the credential verified at the auth hook — never from the report's repo, which is
    // caller-controlled payload and used to be a cross-tenant write into another installation's
    // telemetry (CWE-862).
    const store = telemetryStore(config, sql);

    logger('persist').info(config.databaseUrl.replace(/\/\/[^@]*@/, '//'));

    // Everything per-org is built lazily from here, on the first request that names an org.
    // The workflow definitions (027) ride the same per-org runtimes, created with the org's id.
    //
    const artifacts = createArtifactBackend(config.artifacts);
    void prepareArtifactBackend(artifacts, (m) => artifactsLog.info(m));
    // OTEL instruments for the board: the claim reports into them, the SDK exports them, and the
    // background loops below are wrapped with `metrics.timedPass`.
    const metrics = createServerMetrics({
        admission: config.admission,
        occupancy: (signal) => admissionOccupancy(sql, { signal }),
    });
    const orgs = createOrgRegistry({
        sql,
        ready,
        config,
        withStores: true,
        secrets,
        secretLog,
        artifacts,
        claimMetrics: metrics.claim,
        orgKeyOf: orgKeyDeriver(secretBackend.keys.fingerprintKey),
    });

    // Unconditional, for the same reason the job store is: the database is mandatory, so there is
    // always somewhere for accounts to live. buildApp's optional `auth` is for the route tests.
    const authStore = createAuthStore(crossOrg);
    // GitHub's membership answer in front of the store: sign-in verdicts, the token-path re-check and its pass.
    const mcp = mcpStores(crossOrg);
    const membership = membershipGuardFor(config, { ...crossOrg, store: authStore, oauth: mcp.oauth });
    const identity = identityClient(config.auth, membership.installations, options.installations);

    if (config.auth.mode === 'github') {
        authLog.info(`GitHub sign-in, callback ${config.auth.publicUrl}${callbackPath}`);
        authLog.info('worker routes take a driver credential (drv_…) the board issued; it keeps only the hash');
        authLog.info('the App setup URL must point at the /api/auth/github/setup route for the install round trip');
        if (!config.auth.cookieSecure) {
            authLog.info('cookie_secure is off: the session cookie will travel over plain http');
        }
        // Loud, because a configurable authorize URL that reached a real deployment would be a phishing
        // vector, and the only defence against that is it being impossible to miss in the log.
        if (config.auth.authorizeUrl !== 'https://github.com/login/oauth/authorize') {
            authLog.warn(`NOT using github.com: authorize URL is ${config.auth.authorizeUrl}`);
        }
    } else {
        // Unconditional and blunt, in the register of the "no GitHub credential" line above:
        // the whole point of AUTH_MODE being an explicit enum is that nobody arrives here by accident,
        // and the line is what makes staying here a choice too.
        authLog.info(
            'AUTH_MODE=none: every route is open to anyone who can reach this port, including POST /api/jobs, which runs shell commands'
        );
    }

    // The outbound OAuth runtime over every provider registration; with none configured it serves only the recovery
    // of rows and the destroy of a revoked grant's secret.
    const registry = providerRegistry(config.integrations);
    const { configured, ids, notConfiguredOf } = registry;
    const integrations = createIntegrationRuntime({
        sql,
        crossOrgSql: crossOrg.sql,
        secrets,
        providers: registry.providers,
        clients: registry.clients,
        callbackOrigin: config.integrations.callbackOrigin,
        log: (d) => logger('integrations').info(d, 'integration diagnostic'),
    });

    const driverCredentials = bootstrappedDriverCredentials(crossOrg, config, (m) => logger('auth').info(m));
    const app = await buildApp({
        config,
        orgs,
        ready,
        notificationConnectors: connectors,
        store,
        secrets,
        integrations: { ...integrations, configured, ids, notConfiguredOf },
        auth: membership.store,
        githubRoster: membership.roster,
        ...mcp,
        // The re-checked store feeds the auth hook (both `mat_` audiences) and the OAuth routes alike.
        oauth: membership.oauth,
        // The branch route's runner credential: the job id + lease token pair a reporter presents
        // resolves to the org whose attempt it is. The worker-route resolvers beside it are the same
        // direction: a driver credential authenticates the driver, and the org a call operates on
        // comes from the row its URL names.
        orgOfLease: createOrgOfLease(crossOrg),
        // The OTLP routes' runner credential: the job id + the ingest token its telemetry config carries.
        orgOfIngest: createOrgOfIngest(crossOrg),
        // A repository-free task's gateway token on the MCP endpoint (auth/task-caller.ts).
        taskCallerOf: createTaskCaller(crossOrg, membership.store),
        orgOfJob: createOrgOfJob(crossOrg),
        orgOfReclaim: createOrgOfReclaim(crossOrg),
        driverCredentials,
        ...runnerCredentialDeps({ sql, ready }, crossOrg, registry.apiBaseOf),
        commercePlanWriter: commercePlanWriter({ sql, ready }),
        identity,
        ...appIdentity(config),
        providerKeys: providerKeysFor(config),
        metrics,
        loggerInstance: root,
    });

    // Warm every known org's cache at boot so the first visitor does not eat the cold read. Fired,
    // not awaited: a cold database must not hold `listen()`.
    void ready.then(() => orgs.warmAll()).catch((e: Error) => logger('orgs').error({ err: e }, 'warm failed'));

    startCollectors({ crossOrg, secrets, secretLog, artifacts, config, metrics, ...mcp, track: stops.add });
    startRecovery({ config, orgs, metrics, ready, integrations, registry, track: stops.add });

    startDeliveries({ config, orgs, metrics, ready, track: stops.add });
    void ready.then(() => stops.add(() => membership.start(metrics.timedPass)));
    // Points stored before they carried an org get the one their session evidence names, a batch at a time.
    void ready.then(() => stops.add(() => startMetricPointOrgBackfill({ sql: crossOrg.sql })));
    await app.listen({ port: config.port, host: config.host });

    return { close: createClose({ app, stops, pools: [sql, secretSql, crossOrgSql, ownerSql] }) };
}
