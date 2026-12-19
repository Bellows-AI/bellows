import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGatewayApp } from '../src/gateway/gateway-app.js';
import type { GatewayRoute, GatewayRouteId } from '../src/gateway/gateway-route.js';
import {
    attemptsFor,
    GATEWAY_TEST_CREDENTIAL,
    GATEWAY_TEST_TOKEN,
    type GatewayHarness,
    startGatewayApp,
    startUpstream,
    type TestUpstream,
    testRoute,
} from './helpers-gateway.js';
import { captureLogs } from './helpers-log.js';

const TOKEN_HEADER = { 'x-factory-gateway-token': GATEWAY_TEST_TOKEN };
const SECOND_MS = 1000;
const SHORT_MS = 100;
const BOUND_MS = 150;
const OVERSIZE = 1_048_577;

const opened: { close(): Promise<void> }[] = [];
const track = <T extends { close(): Promise<void> }>(thing: T): T => {
    opened.push(thing);
    return thing;
};
const gateway = async (options: Parameters<typeof startGatewayApp>[0]): Promise<GatewayHarness> =>
    track(await startGatewayApp(options));
const upstreamOf = async (...args: Parameters<typeof startUpstream>): Promise<TestUpstream> =>
    track(await startUpstream(...args));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const within = async (promise: Promise<unknown>, ms: number): Promise<'settled' | 'pending'> =>
    Promise.race([promise.then(() => 'settled' as const), sleep(ms).then(() => 'pending' as const)]);

afterEach(async () => {
    await Promise.all(opened.splice(0).map((thing) => thing.close()));
});

describe('gateway pipeline', () => {
    it('answers 502 saying the upstream could not be reached on a connect failure', async () => {
        const closed = await new Promise<number>((resolve) => {
            const probe = createServer();
            probe.listen(0, '127.0.0.1', () => {
                const { port } = probe.address() as AddressInfo;
                probe.close(() => resolve(port));
            });
        });
        const harness = await gateway({ routes: [testRoute('anthropic', `http://127.0.0.1:${closed}`)] });
        const response = await fetch(`${harness.url}/anthropic/v1/messages`, {
            method: 'POST',
            headers: TOKEN_HEADER,
            body: '{}',
        });
        expect(response.status).toBe(502);
        expect(await response.text()).toContain('could not be reached');
    });

    it('answers 502 saying the upstream could not be reached on a POST to a closed localhost port', async () => {
        const closed = await new Promise<number>((resolve) => {
            const probe = createServer();
            probe.listen(0, '127.0.0.1', () => {
                const { port } = probe.address() as AddressInfo;
                probe.close(() => resolve(port));
            });
        });
        const harness = await gateway({ routes: [testRoute('anthropic', `http://localhost:${closed}`)] });
        const response = await fetch(`${harness.url}/anthropic/v1/messages`, {
            method: 'POST',
            headers: TOKEN_HEADER,
            body: '{}',
        });
        expect(response.status).toBe(502);
        expect(await response.text()).toContain('could not be reached');
    });

    it.each([
        ['destroys the socket', (socket: Socket) => socket.destroy()],
        ['resets the connection', (socket: Socket) => socket.resetAndDestroy()],
    ])('answers 502 saying the body was not accepted when the upstream %s mid-body', async (_how, close) => {
        const sockets = new Set<Socket>();
        const server = createServer((socket) => {
            sockets.add(socket);
            socket.on('error', () => {});
            let answered = false;
            socket.on('data', () => {
                if (answered) return;
                answered = true;
                const text = '{"error":{"message":"early"}}';
                socket.write(
                    `HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: ${text.length}\r\nconnection: close\r\n\r\n${text}`,
                    () => close(socket)
                );
            });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        track({
            close: async () => {
                for (const socket of sockets) socket.destroy();
                await new Promise<void>((resolve) => server.close(() => resolve()));
            },
        });
        const { port } = server.address() as AddressInfo;
        const harness = await gateway({ routes: [testRoute('anthropic', `http://127.0.0.1:${port}`)] });
        // The gateway answers before the client finished uploading: drop that connection so teardown cannot wait on it.
        track({ close: async () => harness.app.server.closeAllConnections() });
        const response = await fetch(`${harness.url}/anthropic/v1/messages`, {
            method: 'POST',
            headers: { ...TOKEN_HEADER, 'content-type': 'application/octet-stream' },
            body: Buffer.alloc(8 * 1024 * 1024),
        });
        expect(response.status).toBe(502);
        expect(await response.text()).toContain('did not accept the request body');
    });

    it('answers 401 and calls no upstream when no gateway token is presented', async () => {
        const upstream = await upstreamOf((_req, res) => res.end('x'));
        const harness = await gateway({ routes: [testRoute('anthropic', upstream.url)] });
        const bare = await fetch(`${harness.url}/anthropic/v1/messages`);
        const wrong = await fetch(`${harness.url}/anthropic/v1/messages`, {
            headers: { authorization: 'Bearer not-a-gateway-token' },
        });
        for (const response of [bare, wrong]) {
            expect(response.status).toBe(401);
            expect(((await response.json()) as { code: string }).code).toBe('UNAUTHENTICATED');
        }
        expect(upstream.requests).toHaveLength(0);
    });

    it('challenges a 401 with a Basic realm so git sends its credential', async () => {
        const upstream = await upstreamOf((_req, res) => res.end('x'));
        const harness = await gateway({ routes: [testRoute('git', upstream.url)] });
        const bare = await fetch(`${harness.url}/git/info`);
        const unknown = await fetch(`${harness.url}/git/info`, {
            headers: { 'x-factory-gateway-token': `gwt_${'C'.repeat(43)}` },
        });
        for (const response of [bare, unknown]) {
            expect(response.status).toBe(401);
            expect(response.headers.get('www-authenticate')).toBe('Basic realm="bellows-gateway"');
        }
        const pendingToken = `gwt_${'P'.repeat(43)}`;
        const pending = await gateway({
            routes: [testRoute('git', upstream.url)],
            attemptOfGatewayToken: attemptsFor({ [pendingToken]: { ok: false, pending: true } }),
        });
        const waiting = await fetch(`${pending.url}/git/info`, {
            headers: { 'x-factory-gateway-token': pendingToken },
        });
        expect(waiting.status).toBe(503);
        expect(waiting.headers.get('www-authenticate')).toBeNull();
    });

    it('answers 401 for a refused token and 503 LEASE_PENDING with retry-after for a pending one', async () => {
        const upstream = await upstreamOf((_req, res) => res.end('x'));
        const pendingToken = `gwt_${'P'.repeat(43)}`;
        const harness = await gateway({
            routes: [testRoute('anthropic', upstream.url)],
            attemptOfGatewayToken: attemptsFor({ [pendingToken]: { ok: false, pending: true } }),
        });
        const unknown = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        expect(unknown.status).toBe(401);
        expect(((await unknown.json()) as { code: string }).code).toBe('UNAUTHENTICATED');
        const pending = await fetch(`${harness.url}/anthropic/v1`, {
            headers: { 'x-factory-gateway-token': pendingToken },
        });
        expect(pending.status).toBe(503);
        expect(pending.headers.get('retry-after')).toBe('1');
        expect(((await pending.json()) as { code: string }).code).toBe('LEASE_PENDING');
        expect(upstream.requests).toHaveLength(0);
    });

    it('answers 503 UNAVAILABLE, never 401, when the token lookup fails', async () => {
        const upstream = await upstreamOf((_req, res) => res.end('x'));
        const harness = await gateway({
            routes: [testRoute('anthropic', upstream.url)],
            attemptOfGatewayToken: async () => {
                throw new Error('down');
            },
        });
        const response = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        const text = await response.text();
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('1');
        expect(JSON.parse(text).code).toBe('UNAVAILABLE');
        expect(text).not.toContain('down');
        expect(upstream.requests).toHaveLength(0);
    });

    it('serves health with no route registered and answers 404 for an unregistered prefix', async () => {
        const harness = await gateway({ routes: [] });
        const health = await fetch(`${harness.url}/healthz`);
        expect(health.status).toBe(200);
        expect(await health.json()).toEqual({ status: 'ok' });
        const missing = await fetch(`${harness.url}/anthropic/v1/messages`, { headers: TOKEN_HEADER });
        expect(missing.status).toBe(404);
        expect(((await missing.json()) as { code: string }).code).toBe('NOT_FOUND');
    });

    it('relays method, path, query and body to the route upstream with its credential and streams the answer back', async () => {
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const upstream = await upstreamOf((_req, res) => {
            res.writeHead(201, { 'x-upstream': 'kept' });
            res.write('one');
            void held.then(() => res.end('two'));
        });
        const harness = await gateway({ routes: [testRoute('anthropic', upstream.url)] });
        const response = await fetch(`${harness.url}/anthropic/v1/messages?beta=true`, {
            method: 'POST',
            headers: { ...TOKEN_HEADER, 'content-type': 'text/plain' },
            body: '{"ping":1}',
        });
        expect(response.status).toBe(201);
        expect(response.headers.get('x-upstream')).toBe('kept');
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        const firstChunk = await reader.read();
        expect(decoder.decode(firstChunk.value)).toBe('one');
        release();
        let rest = '';
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
            rest += decoder.decode(part.value);
        }
        expect(rest).toBe('two');
        const seen = upstream.requests[0];
        expect(seen?.method).toBe('POST');
        expect(seen?.url).toBe('/v1/messages?beta=true');
        expect(seen?.body).toBe('{"ping":1}');
        expect(seen?.headers['x-test-credential']).toBe(GATEWAY_TEST_CREDENTIAL);
    });

    it('refuses to build with a route id registered twice', async () => {
        const logs = captureLogs();
        try {
            await expect(
                buildGatewayApp({
                    routes: [testRoute('git', 'http://127.0.0.1:1'), testRoute('git', 'http://127.0.0.1:2')],
                    attemptOfGatewayToken: attemptsFor({}),
                    routeDeps: {} as never,
                    ready: Promise.resolve(),
                    relay: { headersTimeoutMs: 1, idleTimeoutMs: 1, fetchImpl: fetch },
                    loggerInstance: logs.logger,
                })
            ).rejects.toThrow('gateway route "git" is registered twice');
        } finally {
            logs.stop();
        }
    });

    it('relays a route refusal with its status, code and message and calls no upstream', async () => {
        const upstream = await upstreamOf((_req, res) => res.end('x'));
        const refusing: GatewayRoute = {
            id: 'anthropic',
            resolve: async () => ({
                refused: true,
                status: 403,
                code: 'FORBIDDEN',
                message: 'No connection for this task.',
            }),
        };
        const harness = await gateway({ routes: [refusing] });
        const response = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'No connection for this task.', code: 'FORBIDDEN' });
        expect(upstream.requests).toHaveLength(0);
    });

    it('answers 503 UNAVAILABLE when a route fails to resolve', async () => {
        const upstream = await upstreamOf((_req, res) => res.end('x'));
        const failing: GatewayRoute = {
            id: 'anthropic',
            resolve: async () => {
                throw new Error('secret store down');
            },
        };
        const harness = await gateway({ routes: [failing] });
        const response = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        const text = await response.text();
        expect(response.status).toBe(503);
        expect(response.headers.get('retry-after')).toBe('1');
        expect(JSON.parse(text).code).toBe('UNAVAILABLE');
        expect(text).not.toContain('secret store down');
        expect(upstream.requests).toHaveLength(0);
    });

    it('drops the gateway token and client credentials on the way out and credential headers on the way back', async () => {
        const upstream = await upstreamOf((_req, res) => {
            res.writeHead(200, {
                'set-cookie': 's=1',
                'www-authenticate': 'Bearer realm=x',
                'x-test-credential': GATEWAY_TEST_CREDENTIAL,
                'x-upstream': 'kept',
            });
            res.end('ok');
        });
        const harness = await gateway({ routes: [testRoute('anthropic', upstream.url)] });
        const response = await fetch(`${harness.url}/anthropic/v1`, {
            headers: {
                ...TOKEN_HEADER,
                authorization: `Bearer ${GATEWAY_TEST_TOKEN}`,
                'x-api-key': 'client-key',
                cookie: 'a=b',
                'x-forwarded-for': '10.0.0.1',
            },
        });
        expect(response.status).toBe(200);
        const seen = upstream.requests[0]?.headers ?? {};
        for (const name of ['x-factory-gateway-token', 'authorization', 'x-api-key', 'cookie', 'x-forwarded-for']) {
            expect(seen[name]).toBeUndefined();
        }
        expect(seen['x-test-credential']).toBe(GATEWAY_TEST_CREDENTIAL);
        expect(response.headers.get('x-upstream')).toBe('kept');
        for (const name of ['set-cookie', 'www-authenticate', 'x-test-credential']) {
            expect(response.headers.get(name)).toBeNull();
        }
    });

    it('scrubs the route credential from an upstream error body', async () => {
        const upstream = await upstreamOf((_req, res) => {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(`{"error":"bad key ${GATEWAY_TEST_CREDENTIAL}"}`);
        });
        const harness = await gateway({ routes: [testRoute('anthropic', upstream.url)] });
        const response = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        expect(response.status).toBe(401);
        expect(await response.text()).toBe('{"error":"bad key [redacted]"}');

        const short = await upstreamOf((_req, res) => {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end('{"error":"bad k3y"}');
        });
        const shortHarness = await gateway({
            routes: [testRoute('anthropic', short.url, { 'x-test-credential': 'k3y' })],
        });
        const second = await fetch(`${shortHarness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        expect(await second.text()).toBe('{"error":"bad [redacted]"}');
    });

    it('writes neither the gateway token nor the route credential to any log record', async () => {
        const upstream = await upstreamOf((req, res) => {
            if (req.url === '/boom') {
                res.writeHead(500);
                res.end(`failed with ${GATEWAY_TEST_CREDENTIAL}`);
                return;
            }
            res.end('ok');
        });
        const harness = await gateway({ routes: [testRoute('anthropic', upstream.url)] });
        await fetch(`${harness.url}/anthropic/fine`, { headers: TOKEN_HEADER });
        await fetch(`${harness.url}/anthropic/fine`, { headers: { 'x-api-key': `gwt_${'Z'.repeat(43)}` } });
        await fetch(`${harness.url}/anthropic/boom`, { headers: TOKEN_HEADER });
        const text = harness.logs.everything();
        expect(text).not.toContain(GATEWAY_TEST_TOKEN);
        expect(text).not.toContain(GATEWAY_TEST_CREDENTIAL);
    });

    it('relays an upstream redirect and does not follow it', async () => {
        const second = await upstreamOf((_req, res) => res.end('second'));
        const upstream = await upstreamOf((_req, res) => {
            res.writeHead(302, { location: `${second.url}/landing` });
            res.end();
        });
        const harness = await gateway({ routes: [testRoute('anthropic', upstream.url)] });
        const response = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER, redirect: 'manual' });
        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe(`${second.url}/landing`);
        expect(second.requests).toHaveLength(0);
    });

    it('answers 502 UPSTREAM_UNAVAILABLE when the upstream refuses the connection', async () => {
        const gone = await startUpstream((_req, res) => res.end());
        const base = gone.url;
        await gone.close();
        const harness = await gateway({ routes: [testRoute('anthropic', base)] });
        const response = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        const text = await response.text();
        expect(response.status).toBe(502);
        expect(JSON.parse(text).code).toBe('UPSTREAM_UNAVAILABLE');
        expect(text).not.toContain('127.0.0.1');
        expect(text).not.toContain('ECONNREFUSED');
    });

    it('answers 504 UPSTREAM_TIMEOUT and aborts the upstream request when no header arrives in time', async () => {
        const upstream = await upstreamOf(() => {});
        const harness = await gateway({
            routes: [testRoute('anthropic', upstream.url)],
            headersTimeoutMs: BOUND_MS,
        });
        const response = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        expect(response.status).toBe(504);
        expect(((await response.json()) as { code: string }).code).toBe('UPSTREAM_TIMEOUT');
        expect(await within(upstream.aborted, SECOND_MS)).toBe('settled');
    });

    it('aborts the upstream request when the client goes away mid-stream', async () => {
        const upstream = await upstreamOf((_req, res) => {
            res.writeHead(200);
            res.write('first');
        });
        const harness = await gateway({ routes: [testRoute('anthropic', upstream.url)] });
        const controller = new AbortController();
        const response = await fetch(`${harness.url}/anthropic/v1`, {
            headers: TOKEN_HEADER,
            signal: controller.signal,
        });
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        await reader.read();
        expect(await within(upstream.aborted, SHORT_MS)).toBe('pending');
        controller.abort();
        await reader.read().catch(() => undefined);
        expect(await within(upstream.aborted, SECOND_MS)).toBe('settled');
    });

    it('destroys the response when the upstream body stalls past the idle bound', async () => {
        const upstream = await upstreamOf((_req, res) => {
            res.writeHead(200);
            res.write('first');
        });
        const harness = await gateway({ routes: [testRoute('anthropic', upstream.url)], idleTimeoutMs: BOUND_MS });
        const response = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        const outcome = await Promise.race([
            response.text().then(
                () => 'resolved',
                () => 'rejected'
            ),
            sleep(SECOND_MS).then(() => 'timeout'),
        ]);
        expect(outcome).toBe('rejected');
    });

    it('answers 502 UPSTREAM_ERROR_TOO_LARGE for an upstream error body over 1 MiB', async () => {
        const upstream = await upstreamOf((_req, res) => {
            res.writeHead(500);
            res.end(Buffer.alloc(OVERSIZE, 'a'));
        });
        const harness = await gateway({ routes: [testRoute('anthropic', upstream.url)] });
        const response = await fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER });
        expect(response.status).toBe(502);
        expect(((await response.json()) as { code: string }).code).toBe('UPSTREAM_ERROR_TOO_LARGE');
    });

    it('does not call the upstream when the client left during route resolution', async () => {
        const upstream = await upstreamOf((_req, res) => res.end('x'));
        let open: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
            open = resolve;
        });
        const slow: GatewayRoute = {
            id: 'anthropic',
            resolve: () => gate.then(() => ({ url: new URL(upstream.url), headers: {} })),
        };
        const harness = await gateway({ routes: [slow] });
        const controller = new AbortController();
        const pending = fetch(`${harness.url}/anthropic/v1`, { headers: TOKEN_HEADER, signal: controller.signal });
        pending.catch(() => undefined);
        await sleep(SHORT_MS);
        controller.abort();
        await sleep(SHORT_MS);
        open();
        await sleep(SHORT_MS);
        expect(upstream.requests).toHaveLength(0);
    });

    it('answers /healthz without waiting and /readyz 503 until ready resolves', async () => {
        let done: () => void = () => {};
        const ready = new Promise<void>((resolve) => {
            done = resolve;
        });
        const harness = await gateway({ routes: [], ready });
        expect((await fetch(`${harness.url}/healthz`)).status).toBe(200);
        expect((await fetch(`${harness.url}/readyz`)).status).toBe(503);
        done();
        await sleep(SHORT_MS);
        expect((await fetch(`${harness.url}/healthz`)).status).toBe(200);
        expect((await fetch(`${harness.url}/readyz`)).status).toBe(200);
    });
});

/**
 * One row per (route, provider or client) the gateway serves: the headers that client really sends. Each must reach
 * the upstream through the real pipeline (the allowlist is keyed by route id, so a test route stands in for each),
 * while a header outside every list and a cookie never do. The `openai` route is multiprovider (OpenCode's built-in anthropic, openai and openrouter providers, and any custom block), so it
 * has a row for each.
 */
const STAINLESS_HEADERS = {
    'x-stainless-lang': 'js',
    'x-stainless-package-version': '0.60.0',
    'x-stainless-os': 'Linux',
    'x-stainless-retry-count': '0',
};
const BASIC_HEADERS = { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'client/1.0' };

interface MatrixRow {
    name: string;
    route: GatewayRouteId;
    path: string;
    headers: Record<string, string>;
}

const MATRIX_ROWS: MatrixRow[] = [
    {
        name: 'anthropic / Claude Code',
        route: 'anthropic',
        path: '/anthropic/v1/messages',
        headers: {
            ...BASIC_HEADERS,
            ...STAINLESS_HEADERS,
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14',
            'anthropic-dangerous-direct-browser-access': 'true',
            'x-app': 'cli',
            'x-claude-code-session-id': 'session',
            'accept-language': '*',
        },
    },
    {
        name: 'openai / anthropic provider (OpenCode, review model calls)',
        route: 'openai',
        path: '/openai/anthropic/messages',
        headers: {
            'content-type': 'application/json',
            'user-agent': 'ai-sdk/anthropic/2.0',
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'interleaved-thinking-2025-05-14',
            'anthropic-dangerous-direct-browser-access': 'true',
        },
    },
    {
        name: 'openai / openai provider (OpenCode)',
        route: 'openai',
        path: '/openai/openai/chat/completions',
        headers: {
            'content-type': 'application/json',
            'user-agent': 'ai-sdk/openai/2.0',
            'openai-organization': 'org',
            'openai-project': 'proj',
        },
    },
    {
        name: 'openai / openrouter provider (OpenCode)',
        route: 'openai',
        path: '/openai/openrouter/chat/completions',
        headers: {
            'content-type': 'application/json',
            'user-agent': 'ai-sdk/openrouter/1.0',
            'http-referer': 'https://opencode.ai/',
            'x-title': 'opencode',
        },
    },
    {
        name: 'openai / custom OpenAI-compatible provider (OpenCode)',
        route: 'openai',
        path: '/openai/acme/chat/completions',
        headers: { ...BASIC_HEADERS, 'user-agent': 'ai-sdk/openai-compatible/1.0' },
    },
    {
        name: 'git / smart-HTTP fetch and push',
        route: 'git',
        path: '/git/acme/widgets.git/git-receive-pack',
        headers: {
            accept: 'application/x-git-receive-pack-result',
            'content-type': 'application/x-git-receive-pack-request',
            'user-agent': 'git/2.45.0',
            'git-protocol': 'version=2',
            pragma: 'no-cache',
            'content-encoding': 'gzip',
        },
    },
    {
        name: 'github / gh REST and GraphQL',
        route: 'github',
        path: '/github/api/graphql',
        headers: {
            ...BASIC_HEADERS,
            'user-agent': 'GitHub CLI 2.50.0',
            'x-github-api-version': '2022-11-28',
            'x-github-next-global-id': '1',
            'graphql-features': 'merge_queue',
            'time-zone': 'UTC',
        },
    },
    {
        name: 'jira / helper',
        route: 'jira',
        path: '/jira/conn/rest/api/3/issue',
        headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-factory-operation': 'issue.read',
        },
    },
    {
        name: 'linear / helper',
        route: 'linear',
        path: '/linear/conn/graphql',
        headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-factory-operation': 'issue.read',
        },
    },
];

describe('what each route forwards for the clients that really use it', () => {
    it.each(MATRIX_ROWS)('forwards $name headers and drops an unlisted one and a cookie', async (row) => {
        const upstream = await upstreamOf((_request, response) => void response.end('{}'));
        const harness = await gateway({
            routes: [testRoute(row.route, upstream.url)],
        });
        await fetch(`${harness.url}${row.path}`, {
            method: 'POST',
            headers: {
                ...row.headers,
                'x-factory-gateway-token': GATEWAY_TEST_TOKEN,
                'x-unlisted': '1',
                cookie: 'a=b',
            },
            body: '{}',
        });
        const [seen] = upstream.requests;
        expect(seen, 'the upstream was called').toBeDefined();
        for (const [name, value] of Object.entries(row.headers)) expect(seen?.headers[name], name).toBe(value);
        expect(seen?.headers['x-unlisted']).toBeUndefined();
        expect(seen?.headers.cookie).toBeUndefined();
        expect(seen?.headers['x-factory-gateway-token']).toBeUndefined();
    });
});
