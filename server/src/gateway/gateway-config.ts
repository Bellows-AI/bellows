import { int, loadDatabaseRequestUrl } from '../config.js';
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

export interface GatewayConfig {
    readonly port: number;
    readonly host: string;
    readonly databaseUrl: string;
    readonly databaseRequestUrl: string | null;
    readonly dbPoolMax: number;
    readonly dbStatementTimeoutMs: number;
    readonly upstreamHeadersTimeoutMs: number;
    readonly upstreamIdleTimeoutMs: number;
    readonly integrations: { readonly jira: JiraOAuthConfig | null; readonly linear: LinearOAuthConfig | null };
}

/** The gateway's environment: the board's database, one port, and the two upstream bounds. */
export function resolveGatewayConfig(env: NodeJS.ProcessEnv): GatewayConfig {
    const databaseUrl = env.DATABASE_URL;
    if (!databaseUrl) {
        throw new Error('DATABASE_URL is required: the gateway resolves tokens and secrets from the board database.');
    }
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
        integrations: { jira: loadJiraOAuth(env), linear: loadLinearOAuth(env) },
    };
}

/** The environment the SDK starts with: the gateway's own service name unless one is set. */
export const gatewayOtelEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    ...env,
    OTEL_SERVICE_NAME: env.OTEL_SERVICE_NAME ?? GATEWAY_SERVICE_NAME,
});
