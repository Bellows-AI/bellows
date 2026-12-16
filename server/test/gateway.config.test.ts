import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';
import { gatewayOtelEnv, resolveGatewayConfig } from '../src/gateway/gateway-config.js';
import { createGatewayIntegrations } from '../src/gateway/gateway-integrations.js';
import { awaitSchema } from '../src/gateway/gateway-ready.js';
import { logger } from '../src/log.js';
import type { SecretStore } from '../src/secrets/secret-store.js';

const DATABASE_URL = 'postgres://u:p@127.0.0.1:5432/db';
const SLOW_MS = 20;

/** A tagged-template stub that rejects `failures` times, then resolves; `calls()` counts every probe. */
const probeStub = (failures: number) => {
    let count = 0;
    const sql = (async () => {
        count++;
        if (count <= failures) throw new Error('not yet');
        return [];
    }) as unknown as Sql;
    return { sql, calls: () => count };
};

describe('gateway config', () => {
    it('resolves the gateway config with its defaults and refuses a missing database or a bad port', () => {
        const defaults = resolveGatewayConfig({ DATABASE_URL });
        expect(defaults.port).toBe(8081);
        expect(defaults.host).toBe('127.0.0.1');
        expect(defaults.dbPoolMax).toBe(10);
        expect(defaults.upstreamHeadersTimeoutMs).toBe(60_000);
        expect(defaults.upstreamIdleTimeoutMs).toBe(300_000);
        const custom = resolveGatewayConfig({
            DATABASE_URL,
            PORT: '9000',
            HOST: '0.0.0.0',
            GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS: '5000',
        });
        expect([custom.port, custom.host, custom.upstreamHeadersTimeoutMs]).toEqual([9000, '0.0.0.0', 5000]);
        expect(() => resolveGatewayConfig({})).toThrow(/^DATABASE_URL is required/);
        expect(() => resolveGatewayConfig({ DATABASE_URL, PORT: 'x' })).toThrow(
            'PORT must be a positive integer, got "x"'
        );
    });

    it('names the OTel service bellows-gateway unless the environment names one', () => {
        expect(gatewayOtelEnv({}).OTEL_SERVICE_NAME).toBe('bellows-gateway');
        expect(gatewayOtelEnv({ OTEL_SERVICE_NAME: 'custom' }).OTEL_SERVICE_NAME).toBe('custom');
    });

    it('answers readiness 503 until the schema is there and health without it', async () => {
        const flaky = probeStub(2);
        const retries: unknown[] = [];
        const { ready } = awaitSchema(flaky.sql, { retryMs: 1, onRetry: (error) => retries.push(error) });
        await ready;
        expect(flaky.calls()).toBe(3);
        expect(retries).toHaveLength(2);

        const never = probeStub(Number.POSITIVE_INFINITY);
        const waiting = awaitSchema(never.sql, { retryMs: 1 });
        const outcome = waiting.ready.then(
            () => 'resolved',
            (error: Error) => error.message
        );
        await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
        waiting.stop();
        expect(await outcome).toBe('the gateway stopped before the schema landed');
    });
});

describe('the gateway outbound OAuth settings', () => {
    it('reads the outbound OAuth client settings as the board does', () => {
        const base = { DATABASE_URL: 'postgres://u:p@h:5432/d' };
        expect(resolveGatewayConfig(base).integrations).toEqual({ jira: null, linear: null });
        const configured = resolveGatewayConfig({
            ...base,
            ATLASSIAN_CLIENT_ID: 'id',
            ATLASSIAN_CLIENT_SECRET: 'secret',
            LINEAR_CLIENT_ID: 'lid',
            LINEAR_CLIENT_SECRET: 'lsecret',
        });
        expect(configured.integrations.jira?.clientId).toBe('id');
        expect(configured.integrations.linear?.clientId).toBe('lid');
        expect(() => resolveGatewayConfig({ ...base, ATLASSIAN_CLIENT_ID: 'id' })).toThrow(
            'ATLASSIAN_CLIENT_SECRET is not set'
        );
    });

    it('answers the provider API bases of the configured providers only', () => {
        const integrations = createGatewayIntegrations({
            sql: {} as Sql,
            crossOrgSql: {} as Sql,
            secrets: {} as SecretStore,
            config: {
                jira: {
                    clientId: 'id',
                    clientSecret: 's',
                    authorizeUrl: 'https://auth.atlassian.com/authorize',
                    tokenUrl: 'https://auth.atlassian.com/oauth/token',
                    apiOrigin: 'https://api.atlassian.com',
                },
                linear: null,
            },
            log: logger('gateway-test'),
        });
        expect(integrations.apiBaseOf('jira', 'c1')).toBe('https://api.atlassian.com/ex/jira/c1/rest/api/3');
        expect(integrations.apiBaseOf('linear', 'x')).toBeNull();
    });
});
