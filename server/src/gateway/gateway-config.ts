import type { DeploymentMode } from '@factory-ai/core/contract';
import {
    assertPatAllowed,
    envWithPat,
    envWithPrivateKey,
    int,
    loadCloudSubscriptionOrgIds,
    loadDatabaseRequestUrl,
    loadDeploymentMode,
    loadGitHub,
    type FetchingGitHubConfig,
} from '../config.js';
import {
    type JiraOAuthConfig,
    type LinearOAuthConfig,
    loadJiraOAuth,
    loadLinearOAuth,
} from '../config-integrations.js';
import { loadStatementTimeoutMs } from '../config-limits.js';

export const GATEWAY_SERVICE_NAME = 'bellows-gateway';
const DEFAULT_PORT = 8081;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_DB_POOL_MAX = 10;
const DEFAULT_HEADERS_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_GIT_BASE_URL = 'https://github.com';
const GITHUB_VARIABLES = [
    'GITHUB_APP_ID',
    'GITHUB_APP_PRIVATE_KEY',
    'GITHUB_APP_PRIVATE_KEY_FILE',
    'GITHUB_PAT',
    'GITHUB_PAT_FILE',
] as const;

export const PLATFORM_MODEL_CREDENTIAL_NAMES = [
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
] as const;

export interface GatewayConfig {
    readonly port: number;
    readonly host: string;
    readonly databaseUrl: string;
    readonly databaseRequestUrl: string | null;
    readonly dbPoolMax: number;
    readonly dbStatementTimeoutMs: number;
    readonly upstreamHeadersTimeoutMs: number;
    readonly upstreamIdleTimeoutMs: number;
    readonly github: FetchingGitHubConfig | null;
    readonly gitBaseUrl: string;
    readonly deploymentMode: DeploymentMode;
    readonly cloudSubscriptionOrgIds: ReadonlySet<string>;
    readonly platformCredentials: Readonly<Record<string, string>>;
    /** The board's base URL, for the bellows route; null when unset. */
    readonly boardUrl: string | null;
    readonly integrations: { readonly jira: JiraOAuthConfig | null; readonly linear: LinearOAuthConfig | null };
}

/** The gateway's environment: the board's database, one port, and the two upstream bounds. */
export function resolveGatewayConfig(env: NodeJS.ProcessEnv): GatewayConfig {
    const databaseUrl = env.DATABASE_URL;
    if (!databaseUrl) {
        throw new Error('DATABASE_URL is required: the gateway resolves tokens and secrets from the board database.');
    }
    const deploymentMode = loadDeploymentMode(env.DEPLOYMENT_MODE);
    const github = GITHUB_VARIABLES.some((name) => env[name]?.trim())
        ? loadGitHub(envWithPat(envWithPrivateKey(env)))
        : null;
    assertPatAllowed(github, deploymentMode);
    return {
        port: int(env.PORT, DEFAULT_PORT, 'PORT'),
        host: env.HOST ?? DEFAULT_HOST,
        databaseUrl,
        databaseRequestUrl: loadDatabaseRequestUrl(env, databaseUrl),
        dbPoolMax: int(env.DB_POOL_MAX, DEFAULT_DB_POOL_MAX, 'DB_POOL_MAX'),
        dbStatementTimeoutMs: loadStatementTimeoutMs(env),
        upstreamHeadersTimeoutMs: int(
            env.GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS,
            DEFAULT_HEADERS_TIMEOUT_MS,
            'GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS'
        ),
        upstreamIdleTimeoutMs: int(
            env.GATEWAY_UPSTREAM_IDLE_TIMEOUT_MS,
            DEFAULT_IDLE_TIMEOUT_MS,
            'GATEWAY_UPSTREAM_IDLE_TIMEOUT_MS'
        ),
        github,
        gitBaseUrl: (env.GATEWAY_GIT_BASE_URL?.trim() || DEFAULT_GIT_BASE_URL).replace(/\/+$/, ''),
        deploymentMode,
        cloudSubscriptionOrgIds: loadCloudSubscriptionOrgIds(env.CLOUD_SUBSCRIPTION_ORG_IDS, deploymentMode),
        platformCredentials: Object.fromEntries(
            PLATFORM_MODEL_CREDENTIAL_NAMES.flatMap((name) => (env[name] ? [[name, env[name]]] : []))
        ),
        boardUrl: env.GATEWAY_BOARD_URL?.trim().replace(/\/+$/, '') || null,
        integrations: { jira: loadJiraOAuth(env), linear: loadLinearOAuth(env) },
    };
}

/** The environment the SDK starts with: the gateway's own service name unless one is set. */
export const gatewayOtelEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    ...env,
    OTEL_SERVICE_NAME: env.OTEL_SERVICE_NAME ?? GATEWAY_SERVICE_NAME,
});
