import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, request, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/** The OpenCode runner's model relay: loopback `/openai/...` forwarded to the gateway with the current token. */
type Pair = { url: string; token: string } | null;
type GetGateway = () => Promise<Pair>;
const relayModule = createRequire(import.meta.url)(join(ROOT, 'docker/executor-common/model-relay.cjs')) as {
    createRelay: (getGateway: GetGateway, headersTimeoutMs?: number, key?: string) => Server;
    PORT: number;
    KEY_HEADER: string;
    KEY_ENV: string;
};

type Seen = { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string };
type Stub = { server: Server; origin: string; seen: Seen[]; closedEarly: Promise<void> };

const servers: Server[] = [];
const sockets: Socket[] = [];
afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) server.close();
});

async function listen(server: Server): Promise<string> {
    servers.push(server);
    server.on('connection', (socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function startStub(
    handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void
): Promise<Stub> {
    const seen: Seen[] = [];
    let markClosed: () => void = () => undefined;
    const closedEarly = new Promise<void>((resolve) => {
        markClosed = resolve;
    });
    const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            seen.push({
                method: req.method,
                url: req.url,
                headers: req.headers,
                body: Buffer.concat(chunks).toString(),
            });
            res.on('close', () => {
                if (!res.writableFinished) markClosed();
            });
            handler(req, res);
        });
    });
    return { server, origin: await listen(server), seen, closedEarly };
}

const okHandler = (_req: unknown, res: import('node:http').ServerResponse): void => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
};

const RELAY_KEY = 'k-0123456789abcdef';
const keyed = { [relayModule.KEY_HEADER]: RELAY_KEY };

async function startRelay(getGateway: GetGateway, headersTimeoutMs?: number, key: string = RELAY_KEY): Promise<string> {
    return listen(relayModule.createRelay(getGateway, headersTimeoutMs, key));
}

/** A request whose path reaches the relay unnormalised, which `request(url)` would not allow. */
function sendRaw(origin: string, path: string): Promise<Reply> {
    const { port } = new URL(origin);
    return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: keyed }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() })
            );
        });
        req.on('error', reject);
        req.end();
    });
}

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };
function send(
    origin: string,
    path: string,
    options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<Reply> {
    return new Promise((resolve, reject) => {
        const req = request(
            `${origin}${path}`,
            { method: options.method ?? 'GET', headers: { ...keyed, ...options.headers } },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () =>
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString(),
                    })
                );
            }
        );
        req.on('error', reject);
        req.end(options.body);
    });
}

const FORBIDDEN = '{"error":{"message":"This relay call carries no valid key.","type":"forbidden"}}';
const UNAVAILABLE = '{"error":{"message":"The gateway cannot be reached now.","type":"gateway_unavailable"}}';

describe('model relay', () => {
    it('forwards the call with the attempt token and without the client credentials', async () => {
        const stub = await startStub(okHandler);
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }));
        const reply = await send(relay, '/openai/anthropic/messages?beta=1', {
            method: 'POST',
            headers: { authorization: 'Bearer x', 'x-api-key': 'y', 'anthropic-version': '2023-06-01' },
            body: '{"a":1}',
        });
        expect(reply.status).toBe(200);
        const [call] = stub.seen;
        expect(call?.method).toBe('POST');
        expect(call?.url).toBe('/openai/anthropic/messages?beta=1');
        expect(call?.body).toBe('{"a":1}');
        expect(call?.headers['x-factory-gateway-token']).toBe('gwt_A');
        expect(call?.headers['anthropic-version']).toBe('2023-06-01');
        expect(call?.headers.authorization).toBeUndefined();
        expect(call?.headers['x-api-key']).toBeUndefined();
    });

    it('forwards /bellows/ to the gateway with the attempt token', async () => {
        const stub = await startStub(okHandler);
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }));
        const reply = await send(relay, '/bellows/mcp', {
            method: 'POST',
            headers: { authorization: 'Bearer client-secret' },
            body: '{"a":1}',
        });
        expect(reply.status).toBe(200);
        const [call] = stub.seen;
        expect(call?.method).toBe('POST');
        expect(call?.url).toBe('/bellows/mcp');
        expect(call?.headers['x-factory-gateway-token']).toBe('gwt_A');
        expect(call?.headers.authorization).toBeUndefined();
    });

    it('refuses /bellows/ and /openai/ without the key, with a wrong one and with none configured; the gateway is not called', async () => {
        const stub = await startStub(okHandler);
        const pair = async () => ({ url: stub.origin, token: 'gwt_A' });
        const relay = await startRelay(pair);
        const unconfigured = await startRelay(pair, undefined, '');
        for (const path of ['/bellows/mcp', '/openai/anthropic/messages']) {
            const absent = await send(relay, path, { headers: { [relayModule.KEY_HEADER]: '' } });
            const wrong = await send(relay, path, { headers: { [relayModule.KEY_HEADER]: `${RELAY_KEY}x` } });
            const short = await send(relay, path, { headers: { [relayModule.KEY_HEADER]: 'k' } });
            const noneSet = await send(unconfigured, path, { headers: { [relayModule.KEY_HEADER]: '' } });
            for (const reply of [absent, wrong, short, noneSet]) {
                expect(reply.status).toBe(403);
                expect(reply.body).toBe(FORBIDDEN);
            }
        }
        expect(stub.seen).toEqual([]);
    });

    it('does not forward the key', async () => {
        const stub = await startStub(okHandler);
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }));
        for (const path of ['/bellows/mcp', '/openai/x/a']) await send(relay, path);
        expect(stub.seen).toHaveLength(2);
        for (const call of stub.seen) expect(call.headers[relayModule.KEY_HEADER]).toBeUndefined();
    });

    it('names the header and the variable the driver configures', () => {
        expect(relayModule.KEY_HEADER).toBe('x-bellows-relay-key');
        expect(relayModule.KEY_ENV).toBe('BELLOWS_RELAY_KEY');
    });

    it('reads the pair again for each request, so a takeover token is used at once', async () => {
        const stub = await startStub(okHandler);
        const tokens = ['gwt_A', 'gwt_B'];
        const relay = await startRelay(async () => ({ url: stub.origin, token: tokens.shift() ?? 'none' }));
        await send(relay, '/openai/x/a');
        await send(relay, '/openai/x/b');
        expect(stub.seen.map((call) => call.headers['x-factory-gateway-token'])).toEqual(['gwt_A', 'gwt_B']);
    });

    it('answers 503 with retry-after when no gateway pair is reported', async () => {
        const stub = await startStub(okHandler);
        for (const source of [async () => null, async () => Promise.reject(new Error('down'))] as GetGateway[]) {
            const relay = await startRelay(source);
            const reply = await send(relay, '/openai/x/a');
            expect(reply.status).toBe(503);
            expect(reply.body).toBe(UNAVAILABLE);
            expect(reply.headers['retry-after']).toBe('1');
        }
        expect(stub.seen).toEqual([]);
    });

    it('answers 404 for a path outside /openai/ and /bellows/ without calling the gateway', async () => {
        const stub = await startStub(okHandler);
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }));
        expect((await send(relay, '/other')).status).toBe(404);
        expect((await send(relay, '/')).status).toBe(404);
        expect(stub.seen).toEqual([]);
    });

    it('streams the response chunk by chunk', async () => {
        const stub = await startStub((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: 1\n\n');
            setTimeout(() => res.end('data: 2\n\n'), 300);
        });
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }));
        const firstChunkBeforeEnd = await new Promise<boolean>((resolve, reject) => {
            const req = request(`${relay}/openai/x/stream`, { headers: keyed }, (res) => {
                let ended = false;
                res.on('end', () => {
                    ended = true;
                });
                res.once('data', () => resolve(!ended));
            });
            req.on('error', reject);
            req.end();
        });
        expect(firstChunkBeforeEnd).toBe(true);
    });

    it('aborts the gateway call when the client leaves', async () => {
        const stub = await startStub((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: 1\n\n');
        });
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }));
        await new Promise<void>((resolve, reject) => {
            const req = request(`${relay}/openai/x/stream`, { headers: keyed }, (res) => {
                res.once('data', () => {
                    req.destroy();
                    resolve();
                });
            });
            req.on('error', () => undefined);
            req.on('error', reject);
            req.end();
        }).catch(() => undefined);
        await stub.closedEarly;
    });

    it('answers 502 when the gateway does not answer', async () => {
        const closed = await listen(createServer());
        servers.pop()?.close();
        const relay = await startRelay(async () => ({ url: closed, token: 'gwt_A' }));
        const reply = await send(relay, '/openai/x/a');
        expect(reply.status).toBe(502);
        expect(JSON.parse(reply.body).error.type).toBe('gateway_unreachable');
        expect(reply.headers['retry-after']).toBe('1');
    });

    it('refuses a path with a dot-dot segment without calling the gateway', async () => {
        const stub = await startStub(okHandler);
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }));
        for (const path of ['/openai/../x', '/openai/a/%2e%2e/x', '/openai/a/..%2fx', '/openai/a/%2E%2E']) {
            expect((await sendRaw(relay, path)).status, path).toBe(400);
        }
        expect(stub.seen).toEqual([]);
    });

    it('refuses a doubly encoded climb', async () => {
        const stub = await startStub(okHandler);
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }));
        for (const path of ['/openai/x/%252e%252e/y', '/openai/x/%25252e%25252e/y']) {
            expect((await sendRaw(relay, path)).status, path).toBe(400);
        }
        expect(stub.seen).toEqual([]);
    });

    it('answers 502 with retry-after when the gateway sends no response headers in time', async () => {
        const stub = await startStub(() => undefined);
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }), 150);
        const reply = await send(relay, '/openai/x/a');
        expect(reply.status).toBe(502);
        expect(JSON.parse(reply.body).error.type).toBe('gateway_unreachable');
        expect(reply.headers['retry-after']).toBe('1');
    });

    it('does not time out a stream that has started', async () => {
        const stub = await startStub((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: 1\n\n');
            setTimeout(() => res.end('data: 2\n\n'), 400);
        });
        const relay = await startRelay(async () => ({ url: stub.origin, token: 'gwt_A' }), 150);
        const reply = await send(relay, '/openai/x/stream');
        expect(reply.status).toBe(200);
        expect(reply.body).toBe('data: 1\n\ndata: 2\n\n');
    });

    it('listens on the port the claim names', () => {
        expect(relayModule.PORT).toBe(18788);
        expect(readFileSync(join(ROOT, 'core/src/gateway-model-route.ts'), 'utf8')).toContain(
            'MODEL_RELAY_PORT = 18788'
        );
    });

    it('opens no gateway call when the client left while the pair was being read', async () => {
        const stub = await startStub(okHandler);
        let release: (pair: Pair) => void = () => undefined;
        const held = new Promise<Pair>((resolve) => {
            release = resolve;
        });
        const relay = await startRelay(() => held);
        await new Promise<void>((resolve) => {
            const req = request(`${relay}/openai/x/a`, { headers: keyed });
            req.on('error', () => undefined);
            req.end();
            setTimeout(() => {
                req.destroy();
                resolve();
            }, 50);
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        release({ url: stub.origin, token: 'gwt_A' });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(stub.seen).toEqual([]);
    });
});
