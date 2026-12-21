import { readFileSync } from 'node:fs';
import { CLOUD, DEPLOYMENT_MODES, type DeploymentMode, SELF_HOSTED } from '@factory-ai/core/contract';
import { loadArtifactsConfig, refuseSecondRetentionKnob, type ArtifactsConfig } from './config-artifacts.js';
import { loadCommerceConfig, type CommerceConfig } from './config-commerce.js';
import { type JiraOAuthConfig, type LinearOAuthConfig, loadJiraOAuth, loadLinearOAuth } from './config-integrations.js';
import {
    loadReplayMaxActivePerOrg,
    loadRequestLimits,
    loadStatementTimeoutMs,
    parseTrustedProxies,
    type RequestLimits,
} from './config-limits.js';
import { loadMcpConfig, type McpConfig } from './config-mcp.js';
import { loadRunnerClassOptions, type RunnerClassOption } from './config-runner-classes.js';
import type { TelemetrySource } from './telemetry/client.js';
import type { PlanLimits } from './db/plan-limits.js';
import type { OrchestrationLimits } from './db/jobs/job-store-orchestration.js';

export interface Repo {
    readonly owner: string;
    readonly name: string;
}

/**
 * The credential the repo-read path uses, and the source of the repo list itself.
 *
 * A union for the same reason AuthConfig is one: "half-configured App" is unrepresentable rather
 * than merely rejected. The environment can only ever produce the `app` arm — `loadGitHub`
 * requires the id and the key — so a deployment cannot arrive at "fetches nothing", by forgetting
 * a variable or by any variable at all.
 *
 * This replaced a personal access token. The App is not just a different credential: an installation
 * also *reports* which repositories it can see, which is what removed ORG_REPOS. There is no longer
 * an operator-maintained repo list to drift from what the credential can actually reach.
 */
export type GitHubConfig =
    | {
          /**
           * Nothing is fetched from GitHub and nothing is cloned; whatever is already in the
           * database still renders.
           *
           * Reachable ONLY IN CODE, never from the environment: the offline tooling constructs it
           * directly, because there is no offline way to obtain an App private key. `npm run seed`
           * and the admin CLIs pass it to `resolveConfig`, the route-test harness builds it into
           * its own `AppConfig`, and the env-booted harnesses (`npm run verify:ui`,
           * `npm run test:jobs`) run the compiled offline entry, `server/dist/offline.js`.
           */
          readonly mode: 'none';
          /**
           * The git origin the offline board reads a repo's `.bellows.yaml` plan from, as
           * `<originBase>/<owner>/<name>.git` (REPO_CLONE_BASE, the base the driver clones from).
           * Absent, the board reads no plan. Ignored under the App, which reads through the API.
           */
          readonly originBase?: string;
      }
    | {
          readonly mode: 'app';
          /**
           * A string, not a number. GitHub now issues client ids of the form `Iv23li…` that are
           * accepted as the JWT `iss`, and the numeric form has to survive being one too.
           */
          readonly appId: string;
          /**
           * The PEM itself, never a path — `loadConfig` does no I/O. `GITHUB_APP_PRIVATE_KEY_FILE`
           * is read by `resolveConfig`, which already does every byte of I/O in this system, and
           * merged in before this validator sees it.
           *
           * Only the shape is checked here. `createPrivateKey()` runs when the token provider is
           * constructed, so a well-shaped but invalid key is still fatal at boot rather than at the
           * first fetch.
           */
          readonly privateKeyPem: string;
          readonly apiUrl: string;
      };

/**
 * How a request names its caller.
 *
 * A union rather than a record of optionals, so "half-configured auth" is unrepresentable rather
 * than merely rejected: there is no value of this type that has a client id and no secret, and no
 * call site has to re-check. The mode is also an EXPLICIT enum, never inferred from whether a client
 * id happens to be set — a mode reached by typo is exactly what docs/persistence.md warns about,
 * where "the service used to have a second, silent behaviour reachable by forgetting DATABASE_URL".
 */
export type AuthConfig =
    | {
          /**
           * Every route is open to anyone who can reach the port, as it was before accounts existed.
           * Kept because four things depend on it — `npm run seed`, `npm run verify:ui`,
           * `npm run test:jobs` and the route-test harness — and because there is no offline way to
           * obtain an OAuth client id, so requiring auth would make `git clone && npm run dev`
           * impossible. Same argument docs/configuration.md already makes for GITHUB_TOKEN.
           */
          readonly mode: 'none';
      }
    | {
          readonly mode: 'github';
          readonly clientId: string;
          readonly clientSecret: string;
          /** Signs the session cookie, so rotating it logs everyone out. */
          readonly sessionSecret: string;
          readonly sessionTtlMs: number;
          /**
           * Whether the session cookie carries `Secure`.
           *
           * Configured rather than derived. Hard-coding it breaks every `http://127.0.0.1` boot;
           * relying on the browsers that except loopback is a trap, because Chromium does and Safari
           * does not, so `verify:ui` (which drives Chromium) would pass while a Safari developer
           * cannot sign in; and deriving it from `X-Forwarded-Proto` requires trusting a header from
           * anyone.
           */
          readonly cookieSecure: boolean;
          /**
           * The absolute origin GitHub redirects back to, e.g. `https://factory.example.com`.
           *
           * Explicit, never derived from the `Host` header: an attacker-controlled Host would then
           * choose the `redirect_uri`, which is redirect poisoning.
           */
          readonly publicUrl: string;
          /** Overridable so the browser check can drive a stub. Environment only — see loadAuth. */
          readonly authorizeUrl: string;
          readonly tokenUrl: string;
          readonly userUrl: string;
      };

export interface AppConfig {
    /**
     * There is no `orgId`/`orgName` here any more. The organizations are the GitHub App
     * installations, upserted at sign-in — the org is a property of the caller, resolved
     * from the session or the token on every request, never of the process. AUTH_MODE=none keeps
     * the single `default` org, named by LOCAL_ORG_ID.
     *
     * There is no `repos` here either. The list is whatever the App installation reports, which
     * is a network read and therefore async — see `RepoSource`.
     */
    readonly github: GitHubConfig;
    readonly port: number;
    readonly host: string;
    readonly webRoot: string | null;
    readonly telemetrySource: TelemetrySource;
    /**
     * Required. The database is the only place figures come from, so there is no mode that runs
     * without one, and therefore no `null` to branch on at 30-odd call sites.
     */
    /** The owner's login: migrations, and the cross-org pool under the cross-org role (docs/row-level-security.md). */
    readonly databaseUrl: string;
    /**
     * The request role's own login (DATABASE_REQUEST_URL), to the same database; null, the owner's login takes the
     * role at connection start instead. Never logged.
     */
    readonly databaseRequestUrl: string | null;
    /**
     * Each of the board's three pools (request, secrets, cross-org), per replica (DB_POOL_MAX), beside the one
     * migration connection; the chart divides its budget by the replicas.
     */
    readonly dbPoolMax: number;
    /** One statement's budget on the board's pools (DB_STATEMENT_TIMEOUT_MS); see `db/pool.ts` for what lifts it. */
    readonly dbStatementTimeoutMs: number;
    /** The proxies whose `X-Forwarded-For` names the client (TRUSTED_PROXIES); empty trusts none. */
    readonly trustedProxies: readonly string[];
    /** The human request rate and the MCP stream cap (RATE_LIMIT_*, MCP_STREAMS_PER_ORG). See `config-limits.ts`. */
    readonly requestLimits: RequestLimits;
    readonly telemetryTtlMs: number;
    readonly auth: AuthConfig;
    /**
     * The GitHub App webhook's HMAC secret (GITHUB_WEBHOOK_SECRET), or null — and with it the
     * webhook route that secret enables. Mode-independent, like the route: the deployment that
     * receives webhooks is the github one, but the webhook's credential is the signature it
     * verifies, not the session machinery, so this does not live inside `[auth]`.
     */
    readonly webhookSecret: string | null;
    /** Where task artifacts are stored (070); see `config-artifacts.ts`. */
    readonly artifacts: ArtifactsConfig;
    /**
     * The shared admission budgets every claim enforces: the most rows running at once
     * across every org (ADMISSION_MAX_RUNNING), per org (ADMISSION_MAX_RUNNING_PER_ORG) and per repo
     * (ADMISSION_MAX_RUNNING_PER_REPO). An unset one is unlimited. See `db/jobs/job-store-admission.ts`.
     */
    readonly admission: { readonly global?: number; readonly org?: number; readonly repo?: number };
    /** The orchestration caps (ORCHESTRATION_MAX_DEPTH, ORCHESTRATION_MAX_CHILDREN); see db/jobs/job-store-orchestration.ts. */
    readonly orchestration: OrchestrationLimits;
    /**
     * The most replays one organization may have queued or running at once (REPLAY_MAX_ACTIVE_PER_ORG, default 2).
     * See `db/jobs/job-store-replay-cap.ts`.
     */
    readonly replayMaxActivePerOrg: number;
    /**
     * The plan limits an organization with no pushed plan gets, and each limit a push left null: the Free plan
     * (PLAN_DEFAULT_MAX_RUNNING, PLAN_DEFAULT_MAX_QUEUED, PLAN_DEFAULT_MAX_WALL_SECONDS, PLAN_DEFAULT_MAX_TOKENS,
     * PLAN_DEFAULT_MAX_STORAGE_BYTES, PLAN_DEFAULT_MAX_RETENTION_DAYS). Unset is unlimited, which only a self-hosted
     * board allows: cloud refuses to boot without all six. See `db/plan-limits.ts`, `db/plan-allowances.ts` and
     * `db/org-retention.ts`.
     */
    readonly planDefaults: PlanLimits;
    /**
     * Outbound OAuth. `callbackOrigin` is the origin a provider redirects back to: `PUBLIC_URL`, else the
     * loopback bind's own, else null. Null never fails the boot; starting an authorization then answers
     * `not-configured`.
     */
    readonly integrations: {
        readonly callbackOrigin: string | null;
        /** Jira Cloud OAuth (`ATLASSIAN_*`); null when unset, and starting a Jira authorization then answers `not-configured`. */
        readonly jira: JiraOAuthConfig | null;
        /** Linear OAuth (`LINEAR_*`); null when unset, and starting a Linear authorization then answers `not-configured`. */
        readonly linear: LinearOAuthConfig | null;
    };
    /** The optional commerce service (COMMERCE_*); off by default. See `config-commerce.ts`. */
    readonly commerce: CommerceConfig;
    /** The board-hosted MCP server (MCP_*); off by default. See `config-mcp.ts`. */
    readonly mcp: McpConfig;
    /** Batches (BATCHES_ENABLED); off by default. Off: routes answer 404, MCP tools are unlisted, loops do not start. */
    readonly batches: { readonly enabled: boolean };
    /** The runner classes an org executor profile may name (RUNNER_CLASSES); none when unset. See `config-runner-classes.ts`. */
    readonly runnerClasses: readonly RunnerClassOption[];
    /**
     * Where this board runs (DEPLOYMENT_MODE): `self-hosted` (unset) or `cloud`. Server environment
     * only — no request can change it. Cloud refuses a Claude subscription OAuth token in executor
     * settings, member env and at claim (`forbiddenCredentialIn`), except for `cloudSubscriptionOrgIds`.
     */
    readonly deploymentMode: DeploymentMode;
    /**
     * CLOUD_SUBSCRIPTION_ORG_IDS: the organization ids a cloud board lets configure a Claude subscription token
     * (`subscriptionTokenAllowed`). Empty is none; a self-hosted board ignores it. Read once at boot, so a change
     * needs a restart.
     */
    readonly cloudSubscriptionOrgIds: ReadonlySet<string>;
    /**
     * PROVIDER_CHECK_ALLOWED_HOSTS: hostnames (exact, lower-case) the cloud provider key check may call even when they
     * resolve to a special-use address, such as an operator-run internal gateway. Empty is none; self-hosted ignores it.
     */
    readonly providerCheckAllowedHosts: ReadonlySet<string>;
    /**
     * The board operator (OPERATOR_GITHUB_IDS): the GitHub user ids that may list, suspend, refuse and reactivate
     * every organization (`routes/operator.ts`). Empty is nobody; cloud mode only, since only cloud reads a status.
     */
    readonly operatorGithubIds: readonly number[];
    /**
     * DRIVER_CREDENTIAL_SHA256: the SHA-256 of a pool driver credential the board records at boot, so a deployment
     * with no operator (self-hosted) can start its first driver. Only the hash is ever configured; a credential
     * already recorded under it — revoked or rotated included — is left as it is. Null records none.
     */
    readonly driverCredentialBootstrap: Buffer | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function loadDriverCredentialBootstrap(raw: string | undefined): Buffer | null {
    const value = raw?.trim().toLowerCase() ?? '';
    if (value === '') return null;
    if (!SHA256_HEX.test(value)) {
        throw new Error(
            'DRIVER_CREDENTIAL_SHA256 must be the 64-hex SHA-256 of the driver credential (printf %s "$DRIVER_CREDENTIAL" | sha256sum)'
        );
    }
    return Buffer.from(value, 'hex');
}

const GITHUB_ID = /^[1-9]\d*$/;

function loadOperatorGithubIds(raw: string | undefined, deploymentMode: DeploymentMode): readonly number[] {
    if (raw === undefined || raw.trim() === '') return [];
    const ids = raw.split(',').map((part) => part.trim());
    if (!ids.every((id) => GITHUB_ID.test(id))) {
        throw new Error(`OPERATOR_GITHUB_IDS must be a comma-separated list of GitHub user ids, got "${raw}"`);
    }
    if (deploymentMode !== CLOUD) {
        throw new Error(
            'OPERATOR_GITHUB_IDS needs DEPLOYMENT_MODE=cloud: a self-hosted board reads no organization status'
        );
    }
    return ids.map(Number);
}

const ORG_ID = /^\S+$/;

/** A malformed list refuses a cloud boot without echoing any id; a self-hosted board ignores the list, so never refuses. */
export function loadCloudSubscriptionOrgIds(
    raw: string | undefined,
    deploymentMode: DeploymentMode
): ReadonlySet<string> {
    if (raw === undefined || raw.trim() === '') return new Set();
    const ids = raw.split(',').map((part) => part.trim());
    if (ids.every((id) => ORG_ID.test(id))) return new Set(ids);
    if (deploymentMode !== CLOUD) return new Set();
    throw new Error(
        'CLOUD_SUBSCRIPTION_ORG_IDS must be a comma-separated list of organization ids, none empty or holding whitespace'
    );
}

const BARE_HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

/** A malformed list refuses a cloud boot without echoing any entry; a self-hosted board ignores the list, so never refuses. */
function loadProviderCheckAllowedHosts(raw: string | undefined, deploymentMode: DeploymentMode): ReadonlySet<string> {
    if (raw === undefined || raw.trim() === '') return new Set();
    const hosts = raw.split(',').map((part) => part.trim().toLowerCase());
    if (hosts.every((host) => BARE_HOST.test(host))) return new Set(hosts);
    if (deploymentMode !== CLOUD) return new Set();
    throw new Error(
        'PROVIDER_CHECK_ALLOWED_HOSTS must be a comma-separated list of bare hostnames, none empty and none with a scheme, port, path, wildcard or whitespace'
    );
}

export function loadDeploymentMode(raw: string | undefined): DeploymentMode {
    if (raw === undefined) return SELF_HOSTED;
    if ((DEPLOYMENT_MODES as readonly string[]).includes(raw)) return raw as DeploymentMode;
    throw new Error(`DEPLOYMENT_MODE must be "self-hosted" or "cloud", got "${raw}"`);
}

// A telemetry read is a local query with no quota to protect, so this floor exists only to stop a
// hot loop.
const MIN_TELEMETRY_TTL_SECONDS = 5;
const DEFAULT_TELEMETRY_TTL_SECONDS = 30;

/**
 * A database whose name ends here is disposable — the db suite truncates it, and `npm run seed`
 * fills it with synthetic agent sessions. Either would destroy or counterfeit real history.
 */
const DISPOSABLE_DATABASE = /_(test|seed|synthetic|demo|e2e)$/;

function databaseName(url: string): string | null {
    try {
        return new URL(url).pathname.replace(/^\//, '') || null;
    } catch {
        return null;
    }
}

/** Trimmed, empty meaning unset. A second database would put requests where the migrations never ran. */
export function loadDatabaseRequestUrl(env: NodeJS.ProcessEnv, databaseUrl: string): string | null {
    const url = env.DATABASE_REQUEST_URL?.trim() || null;
    if (url !== null && databaseName(url) !== databaseName(databaseUrl)) {
        throw new Error(
            "DATABASE_REQUEST_URL must name the database DATABASE_URL names: it is the request role's login to the same database."
        );
    }
    return url;
}

export function int(raw: string | undefined, fallback: number, label: string): number {
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`${label} must be a positive integer, got "${raw}"`);
    }
    return value;
}

/** A positive integer, or undefined when unset. */
function optionalInt(raw: string | undefined, label: string): number | undefined {
    return raw === undefined || raw === '' ? undefined : int(raw, 0, label);
}

// config.ts never value-imports db/ (server/test/import-boundaries.test.ts); config.orchestration.test.ts pins these to
// ORCHESTRATION_DEFAULTS.
const DEFAULT_ORCHESTRATION_MAX_DEPTH = 1;
const DEFAULT_ORCHESTRATION_MAX_CHILDREN = 10;

function loadOrchestration(env: NodeJS.ProcessEnv): OrchestrationLimits {
    return {
        maxDepth: int(env.ORCHESTRATION_MAX_DEPTH, DEFAULT_ORCHESTRATION_MAX_DEPTH, 'ORCHESTRATION_MAX_DEPTH'),
        maxChildren: int(
            env.ORCHESTRATION_MAX_CHILDREN,
            DEFAULT_ORCHESTRATION_MAX_CHILDREN,
            'ORCHESTRATION_MAX_CHILDREN'
        ),
    };
}

function loadAdmission(env: NodeJS.ProcessEnv): AppConfig['admission'] {
    const budgets = {
        global: optionalInt(env.ADMISSION_MAX_RUNNING, 'ADMISSION_MAX_RUNNING'),
        org: optionalInt(env.ADMISSION_MAX_RUNNING_PER_ORG, 'ADMISSION_MAX_RUNNING_PER_ORG'),
        repo: optionalInt(env.ADMISSION_MAX_RUNNING_PER_REPO, 'ADMISSION_MAX_RUNNING_PER_REPO'),
    };
    return Object.fromEntries(Object.entries(budgets).filter(([, value]) => value !== undefined));
}

const PLAN_DEFAULT_VARIABLES = {
    running: 'PLAN_DEFAULT_MAX_RUNNING',
    queued: 'PLAN_DEFAULT_MAX_QUEUED',
    wallSeconds: 'PLAN_DEFAULT_MAX_WALL_SECONDS',
    tokens: 'PLAN_DEFAULT_MAX_TOKENS',
    storageBytes: 'PLAN_DEFAULT_MAX_STORAGE_BYTES',
    retentionDays: 'PLAN_DEFAULT_MAX_RETENTION_DAYS',
} as const satisfies Record<keyof PlanLimits, string>;

function loadPlanDefaults(env: NodeJS.ProcessEnv, deploymentMode: DeploymentMode): PlanLimits {
    const limits: Record<string, number> = {};
    for (const [limit, name] of Object.entries(PLAN_DEFAULT_VARIABLES)) {
        const value = optionalInt(env[name], name);
        if (value !== undefined) limits[limit] = value;
        else if (deploymentMode === CLOUD) {
            throw new Error(
                `DEPLOYMENT_MODE=cloud requires ${name}: the Free plan's limit an organization with no pushed plan gets, so no cloud organization is unlimited`
            );
        }
    }
    refuseSecondRetentionKnob(env, deploymentMode, limits.retentionDays);
    return limits;
}

const DEFAULT_PORT = 8080;
const DEFAULT_DB_POOL_MAX = 50;

/**
 * The one GitHub configuration there is: the App, which is what every process reaching the
 * environment builds.
 *
 * Pure, like the rest of loadConfig. In particular the private key arrives here already read:
 * GITHUB_APP_PRIVATE_KEY_FILE is resolved by resolveConfig, so this validator never learns that a
 * file exists — the same rule that keeps `loadConfig({})` meaning one thing on every machine.
 */
export function loadGitHub(env: NodeJS.ProcessEnv): Extract<GitHubConfig, { mode: 'app' }> {
    // Named individually rather than as "the App is incomplete": the operator has one key to fix
    // and should not have to diff the example file to find out which.
    const appId = env.GITHUB_APP_ID?.trim();
    const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
    for (const [label, value] of [
        ['GITHUB_APP_ID', appId],
        ['GITHUB_APP_PRIVATE_KEY', privateKey],
    ] as const) {
        if (!value) {
            throw new Error(
                `${label} is not set. Every deployment fetches through the GitHub App, so the id and the private key are required — a process without them would render an empty dashboard that reads as data loss rather than as a missing credential. See docs/configuration.md.`
            );
        }
    }

    // Base64 is accepted because a PEM is multi-line and both `--env-file` and compose handle a
    // one-line value far better. Discriminated by the header rather than by a flag: a value that
    // already looks like a PEM is one, and there is no third thing it could be.
    let pem = privateKey!;
    if (!pem.includes('-----BEGIN')) {
        pem = Buffer.from(pem, 'base64').toString('utf8').trim();
    }
    if (!pem.startsWith('-----BEGIN') || !pem.includes('PRIVATE KEY-----')) {
        throw new Error(
            'GITHUB_APP_PRIVATE_KEY is not a PEM private key. Paste the contents of the .pem GitHub gave you when you generated the key, or its base64, or point GITHUB_APP_PRIVATE_KEY_FILE at the file.'
        );
    }

    return Object.freeze({
        mode: 'app' as const,
        appId: appId!,
        privateKeyPem: pem,
        // Environment only, and deliberately not a documented variable, for the same reason
        // the three GITHUB_OAUTH_*_URL overrides are: a configurable API host in a file that ships
        // with a deployment is somewhere to send a credential. main.ts logs it when it is set.
        apiUrl: (env.GITHUB_API_URL?.trim() || 'https://api.github.com').replace(/\/+$/, ''),
    });
}

/**
 * Long enough that the cookie signature is not the weak link. Fatal rather than padded: a secret
 * silently stretched to length is a secret nobody chose.
 */
const MIN_SESSION_SECRET_LENGTH = 32;

const HOURS_PER_DAY = 24;
const SESSION_TTL_DEFAULT_DAYS = 14;
const DEFAULT_SESSION_TTL_HOURS = HOURS_PER_DAY * SESSION_TTL_DEFAULT_DAYS;
const SECONDS_PER_HOUR = 3600;
const MS_PER_SECOND = 1000;

/**
 * Addresses that are only reachable from the machine itself, which is the entire access control an
 * `AUTH_MODE=none` deployment has.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function bool(raw: string | undefined, fallback: boolean, label: string): boolean {
    const value = raw?.trim();
    if (value === undefined || value === '') return fallback;
    if (['1', 'true', 'yes'].includes(value)) return true;
    if (['0', 'false', 'no'].includes(value)) return false;
    throw new Error(`${label} must be a boolean ("1"/"true" or "0"/"false"), got "${raw}"`);
}

/**
 * Refusing the pairing is stronger than warning about it: it makes "open to the network"
 * inexpressible rather than merely discouraged, which is more than docs/security.md guaranteed
 * when the bind address was the only protection there was.
 *
 * The hatch is required, not decorative. docker/Dockerfile sets HOST=0.0.0.0, because inside a
 * container that is normal and the isolation is compose's `127.0.0.1:8080:8080` publish —
 * something loadConfig cannot see and must not guess at. Compose pins AUTH_MODE=github instead, so
 * a human who sets the hatch has typed the sentence once.
 */
function assertNoneModeBindable(env: NodeJS.ProcessEnv, host: string): void {
    if (LOOPBACK_HOSTS.has(host) || bool(env.AUTH_ALLOW_PUBLIC_BIND, false, 'AUTH_ALLOW_PUBLIC_BIND')) return;
    throw new Error(
        `AUTH_MODE is "none" but HOST is "${host}", which is reachable from off this machine. With no auth every route is open to anyone who can reach the port, including POST /api/jobs, which runs shell commands. Set AUTH_MODE=github, or bind to 127.0.0.1, or set AUTH_ALLOW_PUBLIC_BIND=1 if something else in front of this port is doing the authenticating.`
    );
}

/**
 * Named individually rather than as "auth is incomplete": the operator has one key to fix and
 * should not have to diff the example file to find out which.
 */
function requireGithubAuthFields(env: NodeJS.ProcessEnv): {
    clientId: string;
    clientSecret: string;
    sessionSecret: string;
} {
    const clientId = env.GITHUB_OAUTH_CLIENT_ID?.trim();
    const clientSecret = env.GITHUB_OAUTH_CLIENT_SECRET?.trim();
    const sessionSecret = env.SESSION_SECRET?.trim();
    for (const [label, value] of [
        ['GITHUB_OAUTH_CLIENT_ID', clientId],
        ['GITHUB_OAUTH_CLIENT_SECRET', clientSecret],
        ['SESSION_SECRET', sessionSecret],
    ] as const) {
        if (!value) {
            throw new Error(
                `AUTH_MODE is "github" but ${label} is not set. Half-configured auth is fatal rather than falling back to an open deployment, which would be the one failure nobody notices.`
            );
        }
    }
    if (sessionSecret!.length < MIN_SESSION_SECRET_LENGTH) {
        throw new Error(
            `SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters, got ${sessionSecret!.length}`
        );
    }
    return { clientId: clientId!, clientSecret: clientSecret!, sessionSecret: sessionSecret! };
}

/**
 * Defaulted only for a loopback bind, where the origin is unambiguous. A deployment reachable from
 * elsewhere has to say what its origin is, because `http://0.0.0.0:8080` is not a URL any browser
 * will ever be redirected back to and a wrong one fails at GitHub with an opaque error.
 */
function publicOriginOrNull(env: NodeJS.ProcessEnv, host: string, port: number): URL | null {
    const urlHost = host.includes(':') ? `[${host}]` : host;
    const publicUrl = env.PUBLIC_URL?.trim() || (LOOPBACK_HOSTS.has(host) ? `http://${urlHost}:${port}` : '');
    if (!publicUrl) return null;
    let origin: URL;
    try {
        origin = new URL(publicUrl);
    } catch {
        throw new Error(`PUBLIC_URL must be an absolute URL, got "${publicUrl}"`);
    }
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') {
        throw new Error(`PUBLIC_URL must be http or https, got "${publicUrl}"`);
    }
    return origin;
}

function resolvePublicOrigin(env: NodeJS.ProcessEnv, host: string, port: number): URL {
    const origin = publicOriginOrNull(env, host, port);
    if (!origin) {
        throw new Error(
            `AUTH_MODE is "github" and HOST is "${host}", so PUBLIC_URL must be set: it is the origin GitHub redirects back to, and it cannot be derived from the request's Host header without letting the caller choose the redirect target.`
        );
    }
    return origin;
}

/**
 * Every key of `[auth]`, or the one field `none` mode has.
 *
 * Pure, like the rest of loadConfig: no I/O, and the GitHub endpoints are read from the environment
 * rather than reached.
 */
function loadAuth(env: NodeJS.ProcessEnv, host: string, port: number): AuthConfig {
    const mode = env.AUTH_MODE?.trim() || 'none';
    if (mode !== 'none' && mode !== 'github') {
        throw new Error(`AUTH_MODE must be "github" or "none", got "${env.AUTH_MODE}"`);
    }

    if (mode === 'none') {
        assertNoneModeBindable(env, host);
        return Object.freeze({ mode });
    }

    const { clientId, clientSecret, sessionSecret } = requireGithubAuthFields(env);
    const origin = resolvePublicOrigin(env, host, port);
    const sessionTtlHours = int(env.SESSION_TTL_HOURS, DEFAULT_SESSION_TTL_HOURS, 'SESSION_TTL_HOURS');

    return Object.freeze({
        mode,
        clientId,
        clientSecret,
        sessionSecret,
        sessionTtlMs: sessionTtlHours * SECONDS_PER_HOUR * MS_PER_SECOND,
        // Follows the public origin's scheme: an https deployment must not ship a cookie that rides plain http.
        cookieSecure: bool(env.COOKIE_SECURE, origin.protocol === 'https:', 'COOKIE_SECURE'),
        publicUrl: origin.origin,
        // Environment only. A configurable authorize URL in a file that ships with a deployment is
        // a phishing vector; as an environment variable it stays a test seam that main.ts logs
        // loudly when it is used.
        authorizeUrl: env.GITHUB_OAUTH_AUTHORIZE_URL?.trim() || 'https://github.com/login/oauth/authorize',
        tokenUrl: env.GITHUB_OAUTH_TOKEN_URL?.trim() || 'https://github.com/login/oauth/access_token',
        userUrl: env.GITHUB_OAUTH_USER_URL?.trim() || 'https://api.github.com/user',
    });
}

/**
 * The second parameter is the code-only injection point: the offline tooling passes the `none`
 * arm here, in code, because the environment must not be able to select it. Defaults to reading
 * the environment, which always yields the App — deliberately evaluated in the body, after the
 * retired-variable refusals.
 */
/**
 * The keys retired variables that must fail loudly rather than be silently ignored — each one used
 * to decide what the page was made of or which organization the process served, so an ignored one
 * boots a deployment whose operator believes it is reading something else. Grouped in one function
 * purely to keep `loadConfig` under the repo's complexity ceiling; the order and the messages are
 * unchanged.
 */
function assertNoRetiredEnvVars(env: NodeJS.ProcessEnv): void {
    // DATA_SOURCE selected between the live API and a replayed 203-PR payload. It is gone, and
    // fatal rather than ignored for the same reason GITHUB_REPOS is: it used to change what the
    // whole page was made of, so an ignored one would boot a dashboard the operator believes is
    // showing something else. Synthetic data now arrives by seeding a disposable database
    // (`npm run seed`), where it is at least visible as rows somebody chose to write.
    if (env.DATA_SOURCE) {
        throw new Error(
            `DATA_SOURCE is no longer supported (got "${env.DATA_SOURCE}"). The database is the only source the dashboard reads. For data without a GitHub token, seed a disposable database: npm run seed.`
        );
    }

    /*
     * The keys the GitHub App replaced, and the keys the pull-request statistics pipeline used.
     *
     * Fatal rather than ignored, like GITHUB_REPOS and CACHE_TTL_SECONDS before them and for the
     * same reason: each one used to decide what the page was made of, so an ignored one boots a
     * dashboard whose operator believes it is reading something else. An empty value is not an
     * override, here as everywhere, or a bare `GITHUB_TOKEN=` left in .env would refuse to boot.
     */
    if (env.GITHUB_TOKEN) {
        throw new Error(
            'GITHUB_TOKEN is no longer supported: the repo-read credential is a GitHub App installation now, which also reports which repositories it can see. Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY (or GITHUB_APP_PRIVATE_KEY_FILE). See docs/configuration.md.'
        );
    }
    if (env.GITHUB_REPOS || env.ORG_REPOS) {
        throw new Error(
            `${env.ORG_REPOS ? 'ORG_REPOS' : 'GITHUB_REPOS'} is no longer supported: the repo list is whatever the GitHub App installation reports, and each member chooses which of those to check out from the dashboard. Remove the line; install the App on the repositories you want measured instead. See GET /api/repos.`
        );
    }
    if (env.GITHUB_OWNER) {
        throw new Error(
            "GITHUB_OWNER is no longer supported: the installation reports each repository with its own owner, and the organizations are the App's installations. Remove the line."
        );
    }
    if (env.SYNC_TTL_SECONDS) {
        throw new Error(
            'SYNC_TTL_SECONDS is no longer supported: the pull-request sync it throttled is gone, and the only cache floor left is TELEMETRY_TTL_SECONDS. Remove the line; rename to TELEMETRY_TTL_SECONDS if you meant the telemetry slot.'
        );
    }
    if (env.BASE_BRANCH) {
        throw new Error(
            'BASE_BRANCH is no longer supported: it parameterised the pull-request statistics, which are removed. Remove the line.'
        );
    }
    if (env.BOTS) {
        throw new Error(
            'BOTS is no longer supported: it classified pull-request authors, which are removed. Remove the line.'
        );
    }

    /*
     * The keys the multi-org sign-in replaced.
     *
     * Same register as the block above: each one used to decide what the process served, so an
     * ignored one boots a deployment that silently reports on the wrong organization — or only
     * one of the organizations it now could.
     */
    if (env.ORG_ID?.trim()) {
        throw new Error(
            'ORG_ID is no longer supported: organizations are the GitHub App installations now — one installation per org, created at sign-in and named after its account. Remove the line.'
        );
    }
    if (env.ORG_NAME?.trim()) {
        throw new Error(
            "ORG_NAME is no longer supported: an organization's name is the installation account's GitHub login, reported at sign-in. Remove the line."
        );
    }
    if (env.GITHUB_APP_INSTALLATION_ID?.trim()) {
        throw new Error(
            'GITHUB_APP_INSTALLATION_ID is no longer supported: installation tokens are minted per organization from organization.installation_id, and the organizations are the installations the App reports at sign-in. Remove the line.'
        );
    }
    if (env.AUTH_AUTO_JOIN_GITHUB_ORG?.trim()) {
        throw new Error(
            'AUTH_AUTO_JOIN_GITHUB_ORG is no longer supported: installation access is membership — anyone who can see an installation signs into its org, and nobody else does. Remove the line.'
        );
    }
    if (env.AUTH_BOOTSTRAP_ADMIN?.trim()) {
        throw new Error(
            'AUTH_BOOTSTRAP_ADMIN is no longer supported: there is no first-admin problem when membership comes from GitHub — the first person who can see the installation signs in. Remove the line.'
        );
    }
}

/** REPO_CLONE_BASE, trailing slashes stripped, read only under the code-only `none` arm. */
function withOriginBase(github: GitHubConfig, env: NodeJS.ProcessEnv): GitHubConfig {
    if (github.mode !== 'none') return github;
    const base = env.REPO_CLONE_BASE?.trim().replace(/\/+$/, '');
    return base ? { ...github, originBase: base } : github;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, injectedGitHub?: GitHubConfig): AppConfig {
    assertNoRetiredEnvVars(env);

    // CACHE_TTL_SECONDS used to floor the PR slot at 300s per repo, then SYNC_TTL_SECONDS at
    // 60s; both slots are gone with the pipeline they throttled. Fatal rather than ignored: a
    // deployment that had raised one to protect its quota would otherwise silently drop to the
    // 5s telemetry floor.
    if (env.CACHE_TTL_SECONDS) {
        throw new Error(
            'CACHE_TTL_SECONDS is no longer supported: the pull-request sync it throttled is gone. Rename it to TELEMETRY_TTL_SECONDS if you meant the telemetry slot.'
        );
    }

    const telemetrySource = (env.TELEMETRY_SOURCE ?? 'postgres') as TelemetrySource;
    if (!['postgres', 'fixture', 'off'].includes(telemetrySource)) {
        throw new Error(`TELEMETRY_SOURCE must be "postgres", "fixture", or "off", got "${env.TELEMETRY_SOURCE}"`);
    }

    const telemetryTtlSeconds = int(env.TELEMETRY_TTL_SECONDS, DEFAULT_TELEMETRY_TTL_SECONDS, 'TELEMETRY_TTL_SECONDS');
    if (telemetryTtlSeconds < MIN_TELEMETRY_TTL_SECONDS) {
        throw new Error(`TELEMETRY_TTL_SECONDS must be at least ${MIN_TELEMETRY_TTL_SECONDS}`);
    }

    const databaseUrl = env.DATABASE_URL;
    if (!databaseUrl) {
        throw new Error(
            'DATABASE_URL is required: the database is the only source the dashboard reads. Start one with `docker compose up -d postgres`, then let it sync from GitHub, or fill a disposable one with `npm run seed`.'
        );
    }

    const databaseRequestUrl = loadDatabaseRequestUrl(env, databaseUrl);

    // Trimmed, empty meaning unset. Unset, the installation webhook route
    // does not exist and a GitHub-side removal waits for the removed account's next sign-in.
    const webhookSecret = env.GITHUB_WEBHOOK_SECRET?.trim() || null;
    // The secret IS the webhook's credential — its HMAC decides whose memberships get deleted —
    // so a short one is an enumerable credential however constant-time the comparison is. The
    // same floor SESSION_SECRET sits behind, and the same reason.
    if (webhookSecret !== null && webhookSecret.length < MIN_SESSION_SECRET_LENGTH) {
        throw new Error(
            `GITHUB_WEBHOOK_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters, got ${webhookSecret.length}. Generate one with: openssl rand -hex 32.`
        );
    }

    // The App, unless the caller injected the code-only none arm — the offline tooling's seam.
    const github = withOriginBase(injectedGitHub ?? loadGitHub(env), env);

    /*
     * The disposable-database guard.
     *
     * Every process that reaches the environment fetches — the App is the only configuration
     * there is — so the pairing below is simply refused. A disposable database is one that
     * `npm run test:db` truncates and `npm run seed` fills with invented sessions; pointing a
     * fetching process at one means real history is either destroyed on the next test run or
     * interleaved with synthetic rows that no later query can tell apart. The offline tooling is
     * exempt by construction, because it never reaches here: its config carries the code-only
     * `none` arm, which is what "this process does not fetch" means now.
     */
    const name = databaseName(databaseUrl) ?? '';
    if (github.mode === 'app' && DISPOSABLE_DATABASE.test(name)) {
        throw new Error(
            `DATABASE_URL points at "${name}", which is disposable: the db suite truncates it and \`npm run seed\` writes synthetic sessions into it. Refusing to persist real fetched history there. Use a database without a _test/_seed/_synthetic/_demo/_e2e suffix.`
        );
    }

    // Bound before the return because loadAuth reads both: whether a deployment is reachable from
    // off the machine is what decides if running without auth is allowed at all.
    const port = int(env.PORT, DEFAULT_PORT, 'PORT');
    const host = env.HOST ?? '127.0.0.1';
    const dbPoolMax = int(env.DB_POOL_MAX, DEFAULT_DB_POOL_MAX, 'DB_POOL_MAX');
    const deploymentMode = loadDeploymentMode(env.DEPLOYMENT_MODE);

    return Object.freeze({
        github,
        port,
        host,
        webRoot: env.WEB_ROOT ?? null,
        telemetrySource,
        databaseUrl,
        databaseRequestUrl,
        dbPoolMax,
        dbStatementTimeoutMs: loadStatementTimeoutMs(env),
        trustedProxies: parseTrustedProxies(env.TRUSTED_PROXIES),
        requestLimits: loadRequestLimits(env),
        telemetryTtlMs: telemetryTtlSeconds * MS_PER_SECOND,
        auth: loadAuth(env, host, port),
        webhookSecret,
        artifacts: loadArtifactsConfig(env),
        admission: loadAdmission(env),
        replayMaxActivePerOrg: loadReplayMaxActivePerOrg(env),
        orchestration: loadOrchestration(env),
        planDefaults: loadPlanDefaults(env, deploymentMode),
        integrations: {
            callbackOrigin: publicOriginOrNull(env, host, port)?.origin ?? null,
            jira: loadJiraOAuth(env),
            linear: loadLinearOAuth(env),
        },
        commerce: loadCommerceConfig(env),
        batches: { enabled: bool(env.BATCHES_ENABLED, false, 'BATCHES_ENABLED') },
        runnerClasses: loadRunnerClassOptions(env.RUNNER_CLASSES),
        deploymentMode,
        cloudSubscriptionOrgIds: loadCloudSubscriptionOrgIds(env.CLOUD_SUBSCRIPTION_ORG_IDS, deploymentMode),
        providerCheckAllowedHosts: loadProviderCheckAllowedHosts(env.PROVIDER_CHECK_ALLOWED_HOSTS, deploymentMode),
        operatorGithubIds: loadOperatorGithubIds(env.OPERATOR_GITHUB_IDS, deploymentMode),
        driverCredentialBootstrap: loadDriverCredentialBootstrap(env.DRIVER_CREDENTIAL_SHA256),
        mcp: loadMcpConfig(
            env,
            bool(env.MCP_ENABLED, false, 'MCP_ENABLED'),
            publicOriginOrNull(env, host, port),
            LOOPBACK_HOSTS.has(host)
        ),
    });
}

/** `env` with `GITHUB_APP_PRIVATE_KEY` filled from `GITHUB_APP_PRIVATE_KEY_FILE` when only the file is named. */
export function envWithPrivateKey(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const path = env.GITHUB_APP_PRIVATE_KEY_FILE?.trim();
    if (!path || env.GITHUB_APP_PRIVATE_KEY) return env;
    try {
        return { ...env, GITHUB_APP_PRIVATE_KEY: readFileSync(path, 'utf8').trim() };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        throw new Error(
            `GITHUB_APP_PRIVATE_KEY_FILE points at ${path}, which could not be read (${code ?? 'unknown error'})`
        );
    }
}

/**
 * The entry point every process uses. Environment only: there is no config file, so what reaches
 * the validator is the process environment.
 *
 * The one piece of I/O allowed here is GITHUB_APP_PRIVATE_KEY_FILE, read into
 * GITHUB_APP_PRIVATE_KEY before the validator runs — so `loadConfig` stays a pure function of its
 * argument and never learns that a file exists. An inline key wins over a FILE path, and an
 * explicit path that cannot be read is fatal and says why; the usual cause is a host file at mode
 * 600 bind-mounted into a container running as `node`.
 *
 * `github` is the tooling's injection point: the offline CLIs pass the code-only `none` arm so
 * they never need a credential and never trip the disposable-database guard. Nothing env-reachable
 * can produce it.
 */
export function resolveConfig(options: { env?: NodeJS.ProcessEnv; github?: GitHubConfig } = {}): {
    readonly config: AppConfig;
} {
    const env = options.env ?? process.env;
    if (options.github) return { config: loadConfig(env, options.github) };
    return { config: loadConfig(envWithPrivateKey(env)) };
}
