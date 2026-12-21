import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';
import { gatewayOtelEnv, resolveGatewayConfig } from '../src/gateway/gateway-config.js';
import { createGatewayIntegrations } from '../src/gateway/gateway-integrations.js';
import { awaitSchema } from '../src/gateway/gateway-ready.js';
import { logger } from '../src/log.js';
import type { SecretStore } from '../src/secrets/secret-store.js';

const DATABASE_URL = 'postgres://u:p@127.0.0.1:5432/db';
const SLOW_MS = 20;
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs8',
    format: 'pem',
}) as string;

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
    it('reads GATEWAY_BOARD_URL trimmed and without a trailing slash, null when unset', () => {
        expect(resolveGatewayConfig({ DATABASE_URL, GATEWAY_BOARD_URL: ' http://dashboard:8080/ ' }).boardUrl).toBe(
            'http://dashboard:8080'
        );
        expect(resolveGatewayConfig({ DATABASE_URL }).boardUrl).toBeNull();
    });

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

    it('reads the deployment mode, the subscription org list and the platform model credentials', () => {
        const defaults = resolveGatewayConfig({ DATABASE_URL });
        expect(defaults.deploymentMode).toBe('self-hosted');
        expect(defaults.cloudSubscriptionOrgIds).toEqual(new Set());
        expect(defaults.platformCredentials).toEqual({});
        const cloud = resolveGatewayConfig({
            DATABASE_URL,
            DEPLOYMENT_MODE: 'cloud',
            CLOUD_SUBSCRIPTION_ORG_IDS: 'org-a, org-b',
            ANTHROPIC_API_KEY: 'k',
            CLAUDE_CODE_OAUTH_TOKEN: '',
            OPENAI_API_KEY: 'o',
            OPENROUTER_API_KEY: 'r',
        });
        expect(cloud.deploymentMode).toBe('cloud');
        expect(cloud.cloudSubscriptionOrgIds).toEqual(new Set(['org-a', 'org-b']));
        expect(cloud.platformCredentials).toEqual({
            ANTHROPIC_API_KEY: 'k',
            OPENAI_API_KEY: 'o',
            OPENROUTER_API_KEY: 'r',
        });
        expect(() => resolveGatewayConfig({ DATABASE_URL, DEPLOYMENT_MODE: 'moon' })).toThrow(
            'DEPLOYMENT_MODE must be "self-hosted" or "cloud", got "moon"'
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

    it('reads the GitHub App settings and the git base', () => {
        const configured = resolveGatewayConfig({
            DATABASE_URL,
            GITHUB_APP_ID: 'Iv23liEXAMPLE',
            GITHUB_APP_PRIVATE_KEY: PEM,
            GATEWAY_GIT_BASE_URL: 'http://127.0.0.1:9/',
        });
        expect(configured.github).toMatchObject({ mode: 'app', appId: 'Iv23liEXAMPLE' });
        expect(configured.gitBaseUrl).toBe('http://127.0.0.1:9');
        const bare = resolveGatewayConfig({ DATABASE_URL });
        expect(bare.github).toBeNull();
        expect(bare.gitBaseUrl).toBe('https://github.com');
        expect(() => resolveGatewayConfig({ DATABASE_URL, GITHUB_APP_ID: 'Iv23liEXAMPLE' })).toThrow(
            /GITHUB_APP_PRIVATE_KEY is not set/
        );
    });

    it('reads GITHUB_PAT for the demo mode and refuses it on a cloud gateway', () => {
        expect(resolveGatewayConfig({ DATABASE_URL, GITHUB_PAT: 'ghp_demo' }).github).toEqual({
            mode: 'pat',
            token: 'ghp_demo',
            apiUrl: 'https://api.github.com',
        });
        expect(() => resolveGatewayConfig({ DATABASE_URL, GITHUB_PAT: 'ghp_demo', DEPLOYMENT_MODE: 'cloud' })).toThrow(
            /GITHUB_PAT is refused with DEPLOYMENT_MODE=cloud/
        );
    });

    it('reads the private key from a file and refuses an unreadable one', () => {
        const dir = mkdtempSync(join(tmpdir(), 'gateway-config-'));
        const file = join(dir, 'app.pem');
        writeFileSync(file, `${PEM}\n`);
        const read = resolveGatewayConfig({
            DATABASE_URL,
            GITHUB_APP_ID: 'Iv23liEXAMPLE',
            GITHUB_APP_PRIVATE_KEY_FILE: file,
        });
        expect(read.github).toMatchObject({ privateKeyPem: PEM.trim() });
        expect(() =>
            resolveGatewayConfig({
                DATABASE_URL,
                GITHUB_APP_ID: 'Iv23liEXAMPLE',
                GITHUB_APP_PRIVATE_KEY_FILE: join(dir, 'missing.pem'),
            })
        ).toThrow(/could not be read/);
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
