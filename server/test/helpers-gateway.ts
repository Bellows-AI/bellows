import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import type { AttemptOfGatewayToken, GatewayAttempt, GatewayAttemptCheck } from '../src/db/attempt-of-gateway-token.js';
import { buildGatewayApp } from '../src/gateway/gateway-app.js';
import type { GatewayIntegrations } from '../src/gateway/gateway-integrations.js';
import type { GatewayConfig } from '../src/gateway/gateway-config.js';
import {
    type GatewayRoute,
    type GatewayRouteDeps,
    type GatewayRouteId,
    upstreamUrl,
} from '../src/gateway/gateway-route.js';
import type { SecretStore } from '../src/secrets/secret-store.js';
import { captureLogs } from './helpers-log.js';

export const GATEWAY_TEST_TOKEN = `gwt_${'B'.repeat(43)}`;
/** The route credential the test route adds. */
export const GATEWAY_TEST_CREDENTIAL = 'upstream-secret-1234';

export const GATEWAY_TEST_ATTEMPT: GatewayAttempt = {
    ok: true,
    orgId: 'org-gateway-test',
    jobId: '22222222-2222-4222-8222-222222222222',
    rootJobId: '22222222-2222-4222-8222-222222222222',
    repo: null,
    rootRepo: null,
    executionUserId: null,
    claimSeq: 1,
    review: false,
    isReplay: false,
    readOnlyRun: false,
    agent: false,
    subtask: false,
    delegation: true,
};

export interface RecordedRequest {
    method: string;
    url: string;
    headers: IncomingHttpHeaders;
    body: string;
}

export interface TestUpstream {
    url: string;
    requests: RecordedRequest[];
    /** Resolves once an upstream response was closed before it finished: the gateway dropped the call. */
    aborted: Promise<void>;
    close(): Promise<void>;
}

/** A real local HTTP server: the outermost boundary of every gateway test. */
export async function startUpstream(
    handler: (request: IncomingMessage, response: ServerResponse, record: RecordedRequest) => void
): Promise<TestUpstream> {
    const requests: RecordedRequest[] = [];
    let markAborted: () => void = () => {};
    const aborted = new Promise<void>((resolve) => {
        markAborted = resolve;
    });
    const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('close', () => {
            if (!response.writableFinished) markAborted();
        });
        request.on('end', () => {
            const record = {
                method: request.method ?? '',
                url: request.url ?? '',
                headers: request.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            };
            requests.push(record);
            handler(request, response, record);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        aborted,
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}

/** A verifier stub: a table of answers by token, every other token unknown. */
export const attemptsFor =
    (table: Record<string, GatewayAttemptCheck>): AttemptOfGatewayToken =>
    async (token) =>
        table[token] ?? { ok: false, pending: false };

/** A route that sends every request to `base` with `credential` as its headers. */
export const testRoute = (
    id: GatewayRouteId,
    base: string,
    credential: Record<string, string> = { 'x-test-credential': GATEWAY_TEST_CREDENTIAL }
): GatewayRoute => ({
    id,
    resolve: async (request) => {
        const url = upstreamUrl(base, request);
        return url
            ? { url, headers: credential }
            : { refused: true, status: 400, code: 'BAD_PATH', message: 'The path is not allowed.' };
    },
});

export interface GatewayHarness {
    /** `http://127.0.0.1:<port>` of the listening gateway app. */
    url: string;
    app: FastifyInstance;
    logs: ReturnType<typeof captureLogs>;
    close(): Promise<void>;
}

export interface GatewayHarnessOptions {
    routes: readonly GatewayRoute[];
    attemptOfGatewayToken?: AttemptOfGatewayToken;
    ready?: Promise<unknown>;
    headersTimeoutMs?: number;
    idleTimeoutMs?: number;
    integrations?: GatewayIntegrations;
    routeDeps?: Partial<GatewayRouteDeps>;
    config?: GatewayConfig;
}

export const GATEWAY_TEST_CONFIG: GatewayConfig = {
    port: 0,
    host: '127.0.0.1',
    databaseUrl: 'postgres://u:p@127.0.0.1:5432/db',
    databaseRequestUrl: null,
    dbPoolMax: 1,
    dbStatementTimeoutMs: 1000,
    upstreamHeadersTimeoutMs: 2000,
    upstreamIdleTimeoutMs: 2000,
    deploymentMode: 'self-hosted',
    cloudSubscriptionOrgIds: new Set(),
    platformCredentials: {},
    github: null,
    gitBaseUrl: 'https://github.com',
    boardUrl: null,
    integrations: { jira: null, linear: null },
};

/** Route deps for a route that never resolves a connection credential. */
export const GATEWAY_TEST_INTEGRATIONS = {} as GatewayIntegrations;

const STUB_DEPS = (log: Logger, config: GatewayConfig, integrations?: GatewayIntegrations): GatewayRouteDeps => ({
    sql: {} as Sql,
    secrets: {} as SecretStore,
    log,
    config,
    integrations: integrations ?? GATEWAY_TEST_INTEGRATIONS,
});
const DEFAULT_TIMEOUT_MS = 2000;

/** The real gateway app on a free local port, with the verifier stubbed at the database boundary. */
export async function startGatewayApp(options: GatewayHarnessOptions): Promise<GatewayHarness> {
    const logs = captureLogs();
    const app = await buildGatewayApp({
        routes: options.routes,
        attemptOfGatewayToken:
            options.attemptOfGatewayToken ?? attemptsFor({ [GATEWAY_TEST_TOKEN]: GATEWAY_TEST_ATTEMPT }),
        routeDeps: {
            ...STUB_DEPS(logs.logger, options.config ?? GATEWAY_TEST_CONFIG, options.integrations),
            ...options.routeDeps,
        },
        ready: options.ready ?? Promise.resolve(),
        relay: {
            headersTimeoutMs: options.headersTimeoutMs ?? DEFAULT_TIMEOUT_MS,
            idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_TIMEOUT_MS,
            fetchImpl: fetch,
        },
        loggerInstance: logs.logger,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}`,
        app,
        logs,
        close: async () => {
            await app.close();
            logs.stop();
        },
    };
}
