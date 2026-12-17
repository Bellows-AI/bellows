import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/**
 * The kind lane's stand-in for OpenCode's provider call (scripts/lane-opencode-call.cjs): a streaming
 * Messages request to the provider block's baseURL (the model relay in a pod), retried on what a lost
 * gateway looks like from the relay.
 */
type Env = Record<string, string | undefined>;
const lane = createRequire(import.meta.url)(join(ROOT, 'scripts/lane-opencode-call.cjs')) as {
    callModel: (
        env: Env,
        options?: { deadlineMs?: number; retryMs?: number; print?: (line: string) => void }
    ) => Promise<number>;
};

const STREAM = 'event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n';
type Handler = (request: IncomingMessage, response: ServerResponse) => void;

const servers: Server[] = [];
afterEach(() => {
    for (const server of servers.splice(0)) {
        server.close();
        server.closeAllConnections();
    }
});

/** A real local HTTP server standing in for the relay: request n takes handler n (the last handler repeats). */
const relay = async (...handlers: Handler[]) => {
    const seen: { url: string; key: string | undefined }[] = [];
    const server = createServer((request, response) => {
        seen.push({ url: request.url ?? '', key: request.headers['x-api-key'] as string | undefined });
        request.resume();
        handlers[Math.min(seen.length - 1, handlers.length - 1)]?.(request, response);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    return { seen, base: `http://127.0.0.1:${port}/openai/anthropic` };
};

const good: Handler = (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(STREAM);
};
const status =
    (code: number): Handler =>
    (_request, response) => {
        response.writeHead(code);
        response.end('no');
    };
const broken: Handler = (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('event: message_start\ndata: {}\n\n');
    setTimeout(() => response.destroy(), 20);
};

const config = (base: string): Env => ({
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
        provider: { anthropic: { options: { baseURL: base, apiKey: 'gateway' } } },
    }),
});

const call = async (env: Env, deadlineMs = 5000) => {
    const lines: string[] = [];
    const code = await lane.callModel(env, { deadlineMs, retryMs: 10, print: (line) => lines.push(line) });
    return { code, lines };
};

describe('the kind lane OpenCode call client', () => {
    it('posts a streaming messages call to the provider baseURL with the config key and prints ok', async () => {
        const { base, seen } = await relay(good);
        expect(await call(config(base))).toEqual({ code: 0, lines: ['model-call ok attempts=1'] });
        expect(seen).toEqual([{ url: '/openai/anthropic/messages', key: 'gateway' }]);
    });

    it('retries a 503 and succeeds on the next answer', async () => {
        const { base } = await relay(status(503), good);
        expect(await call(config(base))).toEqual({ code: 0, lines: ['model-call ok attempts=2'] });
    });

    it('retries a stream that breaks before message_stop', async () => {
        const { base } = await relay(broken, good);
        expect(await call(config(base))).toEqual({ code: 0, lines: ['model-call ok attempts=2'] });
    });

    it('fails at once on a 404 without retrying', async () => {
        const { base, seen } = await relay(status(404), good);
        expect(await call(config(base))).toEqual({ code: 1, lines: ['model-call failed status=404'] });
        expect(seen).toHaveLength(1);
    });

    it('fails when the config names no anthropic provider block', async () => {
        expect(await call({ OPENCODE_CONFIG_CONTENT: '{}' })).toEqual({
            code: 1,
            lines: ['model-call failed: no provider block'],
        });
    });

    it('gives up when the deadline passes', async () => {
        const { base } = await relay(status(503));
        expect(await call(config(base), 100)).toEqual({
            code: 1,
            lines: ['model-call failed: no answer in 100 ms'],
        });
    });
});
