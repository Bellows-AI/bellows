import type { IntegrationProvider } from '@factory-ai/core/integrations';
import type { FastifyBaseLogger, FastifyInstance, FastifyServerOptions } from 'fastify';
import { createBaseApp } from './app-base.js';
import { registerAuthArea } from './areas/auth.js';
import { registerAgentsArea } from './areas/agents.js';
import { registerBatchesArea } from './areas/batches.js';
import { registerCommerceArea } from './areas/commerce.js';
import { registerConnectionsArea } from './areas/connections.js';
import { registerEnvArea } from './areas/env.js';
import { registerOrgExecutorsArea, registerWorkspaceArea } from './areas/executors.js';
import { registerJobsArea } from './areas/jobs.js';
import { registerMcpArea } from './areas/mcp.js';
import { registerMiscArea } from './areas/misc.js';
import { registerProviderSetupArea } from './areas/provider-setup.js';
import { registerOperatorArea } from './areas/operator.js';
import { registerOrgArea } from './areas/org.js';
import { registerRunnerCredentialsArea } from './areas/runner-credentials.js';
import { registerSkillsArea } from './areas/skills.js';
import { registerStatsArea } from './areas/stats.js';
import { registerTasksArea } from './areas/tasks.js';
import { registerWorkflowsArea } from './areas/workflows.js';
import type { DriverCredentialStore } from './auth/driver-credentials.js';
import type { GitHubIdentityClient } from './auth/github.js';
import type { OAuthStore } from './auth/oauth-store.js';
import type { MembershipReader } from './auth/membership.js';
import type { AuthStore } from './auth/store.js';
import type { AppConfig } from './config.js';
import type { InstallationRepo } from './github/app-client.js';
import type { GitIdentity } from './github/git-identity.js';
import type { ServerMetrics } from './metrics.js';
import type { OrgRegistry } from './orgs.js';
import type { AgentTitle } from './db/agent-title.js';
import type { AttemptOfLease, PairMatches } from './db/attempt-of-lease.js';
import type { IntegrationRuntime } from './integrations/integration-recovery.js';
import type { UploadCapabilityStore } from './attachments/upload-capability-store.js';
import type { DestroyRevokedSecret } from './routes/connections.js';
import type { ConnectionListing } from './routes/connection-credential.js';
import type { OperationReceipts } from './db/operation-receipts.js';
import type { ProviderKeys } from './provider-keys/verify.js';
import type { GithubMint, GithubRevoke } from './routes/github-credential.js';
import { createConnectorRegistry, type ConnectorRegistry } from './notifications/connector.js';
import type { CommercePlanWriter } from './db/commerce-plan-writer.js';
import type { SecretStore } from './secrets/secret-store.js';
import type { TelemetryStore } from './telemetry/store.js';
import { readVersion } from './version.js';

const HTTP_NOT_FOUND = 404;

export interface AppDeps {
    config: AppConfig;
    /**
     * The per-org runtimes: the routes resolve the CALLER's org through it and take the repo
     * source, telemetry and stats service from there. In tests, `orgs.for` answers for any
     * org with the same runtime, which keeps the single-org route tests honest about one thing:
     * every route reads the org the caller carries, never a process constant.
     */
    orgs: OrgRegistry;
    /** Absent unless there is somewhere to write, so the ingest routes simply do not exist. */
    store?: TelemetryStore | undefined;
    /**
     * Absent means no auth at all — no hook, no /api/auth routes, every route open.
     *
     * This is the ROUTE TESTS' mode, not a deployment's: main.ts always supplies one, because the
     * database is mandatory and there is therefore always somewhere for accounts to live. It exists
     * so the seven route-test files that predate accounts keep driving the app with no cookie,
     * and it is the same bargain `store` already makes.
     *
     * A deployment that wants everything open sets AUTH_MODE=none, which is a different thing: the
     * hook still runs and still resolves a caller, so there is one code path rather than two.
     */
    auth?: AuthStore | undefined;
    /**
     * GitHub's member list of an organization, for the members page's invitations (routes/org-members.ts). Present
     * under a GitHub App; absent, the invitation read serves the sign-in link and says the list is unavailable.
     */
    githubRoster?: Pick<MembershipReader, 'roster'> | undefined;
    /**
     * The branch route's lease-pair verifier, threaded through to the auth hook. main.ts builds it
     * from the job store's SQL; the tests that exercise the runner credential stub it.
     */
    orgOfLease?: ((jobId: string, leaseToken: string) => Promise<string | null>) | undefined;
    /** The OTLP routes' runner-credential verifier (job id + ingest token), threaded through to the auth hook. */
    orgOfIngest?: ((jobId: string, ingestToken: string) => Promise<string | null>) | undefined;
    /**
     * The worker routes' org resolvers, threaded through to the auth hook beside `orgOfLease`:
     * where a pool driver credential authenticates a call, the org comes from the row its URL
     * names. main.ts builds both from the job store's SQL.
     */
    orgOfJob?: ((jobId: string) => Promise<string | null>) | undefined;
    orgOfReclaim?: ((reclaimId: string) => Promise<string | null>) | undefined;
    /** Per-driver credentials: the worker routes resolve `drv_` tokens through it; the operator issues them. */
    driverCredentials?: DriverCredentialStore | undefined;
    /**
     * The runner credential routes' per-call check (`createAttemptOfLease`); the GitHub route exists
     * exactly when it does, and the managed-connection broker when `integrations` is present too.
     * `githubMint` replaces the org's installation mint — the lanes'
     * stand-in (`offline-mint.ts`) and the tests' seam; absent, each org's App installation mints.
     */
    attemptOfLease?: AttemptOfLease | undefined;
    /** The revoke route's pair-only match (`createPairMatches`, no liveness); the route exists when it does. */
    pairMatches?: PairMatches | undefined;
    /** The runner's durable operation receipts (099); with `attemptOfLease` and `pairMatches` the receipt routes exist. */
    operationReceipts?: OperationReceipts | undefined;
    /** The running agent's own title write; with `attemptOfLease` the route exists. */
    agentTitle?: AgentTitle | undefined;
    /** The runner helper's connection list (`GET .../credentials/connections`); with `integrations` the route exists. */
    connectionListing?: ConnectionListing | undefined;
    /** The outbound OAuth runtime whose per-org resolver the broker spends through. */
    integrations?:
        | (Pick<IntegrationRuntime, 'resolverOf'> &
              Partial<Pick<IntegrationRuntime, 'destroyRevokedSecret' | 'flowOf'>> & {
                  /** The provider ids with an OAuth client registered here; `GET /api/integrations` reports it as booleans. */
                  configured?: readonly string[] | undefined;
                  /** The catalog `GET /api/integrations` answers for; the tests' seam for a provider not shipped. */
                  catalog?: readonly IntegrationProvider[] | undefined;
                  /** Every registered provider id, configured or not: a start of one unconfigured is refused, not 404. */
                  ids?: readonly string[] | undefined;
                  /** The refusal sentence of an unconfigured provider's start. */
                  notConfiguredOf?: ((provider: string) => string) | undefined;
              })
        | undefined;
    githubMint?: GithubMint | undefined;
    /** Replaces the org's installation revoke, like `githubMint` (the lanes' stand-in, the tests' seam). */
    githubRevoke?: GithubRevoke | undefined;
    /** The commerce service's plan push (095); the routes exist exactly when COMMERCE_ENABLED and this is present. */
    commercePlanWriter?: CommercePlanWriter | undefined;
    /** The delivery channels a subscription may name; absent means none, so every create is UNKNOWN_CONNECTOR. */
    notificationConnectors?: ConnectorRegistry | undefined;
    /** The inbound OAuth store: resolves an MCP access token and backs the authorization server; github mode with MCP on needs it. */
    oauth?: OAuthStore | undefined;
    /** The OAuth exchange. Absent under AUTH_MODE=none, where there is nothing to exchange with. */
    identity?: GitHubIdentityClient | undefined;
    /** The App slug provider — the install-page redirect. Absent offline, where it cannot ask. */
    appSlug?: (() => Promise<string>) | undefined;
    /** The author a claimed task's commits carry (the App's bot). Absent: claims carry none and the driver falls back. */
    gitIdentity?: (() => Promise<GitIdentity>) | undefined;
    /**
     * Repos one installation can see, for the onboarding screen. Absent means the screen
     * reports repo tracking as unavailable — the offline shape, where there is no App client.
     */
    installationListing?: ((installationId: string) => Promise<InstallationRepo[] | null>) | undefined;
    /** The migration run main.ts started — what `/api/ready` reports. Absent in the route tests. */
    ready?: Promise<unknown> | undefined;
    /** What `/api/version` serves. Defaults to `readVersion()`, so a missing or invalid file fails boot. */
    version?: string;
    /** Preset ranges are a lookback from now, so the routes need the same injection point. */
    now?: () => number;
    /**
     * The board's OTEL instruments. With it the request histogram is recorded; without it (the route
     * tests) nothing is. main.ts builds it once.
     */
    metrics?: ServerMetrics | undefined;
    /** The board's root logger (`log.ts`), which main.ts supplies. */
    loggerInstance?: FastifyBaseLogger;
    /** Tests' logging options: a destination object is the capture of every line. Ignored beside `loggerInstance`. */
    logger?: FastifyServerOptions['logger'];
    /** The secret-storage seam (docs/secrets.md). main.ts supplies the PostgreSQL backend; consumers read it. */
    secrets?: SecretStore | undefined;
    /** Destroys the secret of a grant a disconnect revoked; absent, the `integrations` runtime's. */
    destroyRevokedSecret?: DestroyRevokedSecret | undefined;
    /** Uploads one process buffers at once; absent takes the route's default. */
    attachmentMaxInFlight?: number | undefined;
    /** The single-use upload capabilities; with it the upload-request routes and the capability PUT exist. */
    uploadCapabilities?: UploadCapabilityStore | undefined;
    /** The provider key check; with it `POST /api/provider-connections/verify` exists. main.ts builds it for the deployment mode. */
    providerKeys?: ProviderKeys | undefined;
}

/** No `listen` here — that split is what lets the route tests drive the app in-process. */
export async function buildApp({
    config,
    orgs,
    store,
    auth,
    githubRoster,
    orgOfLease,
    orgOfIngest,
    orgOfJob,
    orgOfReclaim,
    driverCredentials,
    attemptOfLease,
    integrations,
    githubMint,
    githubRevoke,
    pairMatches,
    operationReceipts,
    agentTitle,
    connectionListing,
    destroyRevokedSecret,
    attachmentMaxInFlight,
    uploadCapabilities,
    identity,
    appSlug,
    gitIdentity,
    installationListing,
    commercePlanWriter,
    oauth,
    providerKeys,
    notificationConnectors = createConnectorRegistry([]),
    ready,
    version = readVersion(),
    now = Date.now,
    metrics,
    loggerInstance,
    logger = false,
}: AppDeps): Promise<FastifyInstance> {
    const app = await createBaseApp({
        config,
        auth,
        orgOfLease,
        orgOfIngest,
        orgOfJob,
        orgOfReclaim,
        driverCredentials,
        oauth,
        metrics,
        loggerInstance,
        logger,
        now,
    });

    await registerMiscArea(app, { ready, version });
    await registerAuthArea(app, { config, orgs, auth, identity, appSlug, installationListing, oauth });
    await registerMcpArea(app, { config, auth, oauth, version, metrics });
    await registerSkillsArea(app, { orgs, version });
    await registerStatsArea(app, { config, orgs, auth, store, now });
    await registerJobsArea(app, { config, orgs, metrics, attachmentMaxInFlight, uploadCapabilities, gitIdentity });
    await registerTasksArea(app, { orgs });
    await registerWorkflowsArea(app, { orgs });
    await registerAgentsArea(app, { config, orgs });
    await registerBatchesArea(app, { config, orgs });
    await registerEnvArea(app, { config, orgs });
    await registerConnectionsArea(app, { orgs, integrations, destroyRevokedSecret });
    await registerRunnerCredentialsArea(app, {
        orgs,
        attemptOfLease,
        pairMatches,
        operationReceipts,
        agentTitle,
        connectionListing,
        integrations,
        githubMint,
        githubRevoke,
    });
    await registerWorkspaceArea(app, { config, orgs });
    await registerCommerceArea(app, { config, orgs, commercePlanWriter });
    await registerProviderSetupArea(app, { config, orgs, providerKeys, now });
    await registerOrgExecutorsArea(app, { config, orgs });
    await registerOrgArea(app, { config, orgs, connectors: notificationConnectors });
    await registerOperatorArea(app, { config, auth, githubRoster, driverCredentials });

    if (config.webRoot) {
        const { default: fastifyStatic } = await import('@fastify/static');
        await app.register(fastifyStatic, { root: config.webRoot });
        app.setNotFoundHandler(async (request, reply) => {
            if (request.url.startsWith('/api/') || request.url.startsWith('/.well-known/'))
                return reply.code(HTTP_NOT_FOUND).send({ error: 'Not found' });
            return reply.sendFile('index.html');
        });
    }

    return app;
}
