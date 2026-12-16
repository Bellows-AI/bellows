import { boardPool, crossOrgPool } from '../db/pool.js';
import { orgSql, REQUEST_ROLE } from '../db/org-sql.js';
import { createAttemptOfGatewayToken } from '../db/attempt-of-gateway-token.js';
import { logger, root } from '../log.js';
import { createSecretStore, loadSecretBackend } from '../secrets/secret-backend.js';
import { createClose, createStopRegistry } from '../shutdown.js';
import { buildGatewayApp } from './gateway-app.js';
import { resolveGatewayConfig } from './gateway-config.js';
import { createGatewayIntegrations } from './gateway-integrations.js';
import { awaitSchema } from './gateway-ready.js';
import type { GatewayRoute } from './gateway-route.js';
import { createGatewayGithubMint, installationIdOf } from './github-mint.js';

const log = logger('gateway');

/**
 * The whole wiring, from environment to `listen`: the request-role pool and the secrets pool (as the board's), the
 * cross-org pool for the token lookup alone, the secret store, and the app over `routes`. `env` is a parameter so a
 * test boots the real process without touching `process.env`.
 */
export async function startGateway({
    env = process.env,
    routes,
}: {
    env?: NodeJS.ProcessEnv;
    routes: readonly GatewayRoute[];
}): Promise<{ close(): Promise<void> }> {
    const config = resolveGatewayConfig(env);
    const secretBackend = loadSecretBackend(env);
    const poolOptions = { max: config.dbPoolMax, statementTimeoutMs: config.dbStatementTimeoutMs };
    const requestUrl = config.databaseRequestUrl ?? config.databaseUrl;
    const sql = boardPool(requestUrl, { ...poolOptions, role: REQUEST_ROLE });
    const secretSql = boardPool(requestUrl, { ...poolOptions, role: REQUEST_ROLE });
    const crossOrgSql = crossOrgPool(config.databaseUrl, poolOptions);
    const schema = awaitSchema(crossOrgSql, {
        onRetry: (error) => log.warn({ err: error }, 'the gateway is waiting for the board schema'),
    });
    const stops = createStopRegistry();
    stops.add(() => schema.stop);
    const secrets = createSecretStore({
        sql: secretSql,
        ready: schema.ready,
        backend: secretBackend,
        log: (diagnostic) => logger('gateway-secrets').info(diagnostic, 'secret store diagnostic'),
    });
    const crossOrg = { sql: crossOrgSql, ready: schema.ready };
    const app = await buildGatewayApp({
        routes,
        attemptOfGatewayToken: createAttemptOfGatewayToken(crossOrg),
        routeDeps: {
            sql,
            secrets,
            log,
            config,
            ...(config.github
                ? {
                      github: {
                          gitBaseUrl: config.gitBaseUrl,
                          apiBaseUrl: config.github.apiUrl,
                          mint: createGatewayGithubMint({
                              github: config.github,
                              installationOf: async (orgId) => {
                                  const rows = await orgSql(sql, orgId)<{ installation_id: string | null }[]>`
                                      select installation_id::text as installation_id from organization where id = ${orgId}
                                  `;
                                  return installationIdOf(rows);
                              },
                          }),
                      },
                  }
                : {}),
            integrations: createGatewayIntegrations({ sql, crossOrgSql, secrets, config: config.integrations, log }),
        },
        ready: schema.ready,
        relay: {
            headersTimeoutMs: config.upstreamHeadersTimeoutMs,
            idleTimeoutMs: config.upstreamIdleTimeoutMs,
            fetchImpl: fetch,
        },
        loggerInstance: root,
    });
    await app.listen({ port: config.port, host: config.host });
    return { close: createClose({ app, stops, pools: [sql, secretSql, crossOrgSql] }) };
}
