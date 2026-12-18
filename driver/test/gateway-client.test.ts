import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/**
 * The gateway pair a runner's helpers present, shipped in both executor images: the URL and token the
 * supervisor relays, and nothing from the environment. Driven against a real unix socket.
 */
const MODULE = join(ROOT, 'docker/executor-common/gateway-client.cjs');
const client = createRequire(import.meta.url)(MODULE) as {
    currentGateway: (
        env: Record<string, string | undefined>,
        options?: { socket?: string; deadlineMs?: number }
    ) => Promise<{ url: string; token: string } | null>;
};

const PAIR = { url: 'http://gateway:8081', token: 'gwt_tok' };
const ENV = { SUPERVISOR_GATEWAY_TOKEN: 'env-token-1', FACTORY_GATEWAY_TOKEN: 'env-token-2' };

const servers: Server[] = [];
const sockets: Socket[] = [];
const dirs: string[] = [];
afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) server.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function relay(answer: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'gateway-client-'));
    dirs.push(dir);
    const socket = join(dir, 'control.sock');
    const server = createServer(answer);
    server.on('connection', (connection) => sockets.push(connection));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    return socket;
}

const json = (status: number, body: string) => (_request: IncomingMessage, response: ServerResponse) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(body);
};

const command = (args: string[], socket: string) =>
    new Promise<{ stdout: string; code: number }>((resolve) => {
        execFile(
            process.execPath,
            [MODULE, ...args],
            { env: { PATH: process.env.PATH ?? '', ...ENV, FACTORY_CONTROL_SOCKET: socket } },
            (error, stdout) => resolve({ stdout, code: error ? 1 : 0 })
        );
    });

describe('the gateway client', () => {
    it('reads the relayed gateway pair and never answers one it was not told', async () => {
        const good = await relay(json(200, JSON.stringify(PAIR)));
        expect(await client.currentGateway(ENV, { socket: good, deadlineMs: 500 })).toEqual(PAIR);
        expect(await command(['token'], good)).toEqual({ stdout: 'gwt_tok\n', code: 0 });
        expect(await command(['url'], good)).toEqual({ stdout: 'http://gateway:8081\n', code: 0 });
        expect(await command([], good)).toEqual({ stdout: '', code: 1 });

        const refusals: [string, (request: IncomingMessage, response: ServerResponse) => void][] = [
            ['a 404', json(404, '')],
            ['a body over 1 KiB', json(200, JSON.stringify({ ...PAIR, pad: 'x'.repeat(2048) }))],
            ['a hang-up', (_request, response) => response.destroy()],
        ];
        for (const [, answer] of refusals) {
            const socket = await relay(answer);
            expect(await client.currentGateway(ENV, { socket, deadlineMs: 500 })).toBeNull();
            expect(await command(['token'], socket)).toEqual({ stdout: '', code: 1 });
        }
        const missing = join(tmpdir(), 'no-such-gateway-relay.sock');
        expect(await client.currentGateway(ENV, { socket: missing, deadlineMs: 500 })).toBeNull();
    });
});

describe('the pair a review step names', () => {
    const nobody = { socket: join(tmpdir(), 'no-gateway-listens-here.sock'), deadlineMs: 500 };
    const named = { FACTORY_REVIEW_GATEWAY_URL: 'http://gateway:8081', FACTORY_REVIEW_GATEWAY_TOKEN: 'gwt_review' };

    it("answers the review step's own pair from its two names, and from nothing else", async () => {
        expect(await client.currentGateway(named, nobody)).toEqual({ url: 'http://gateway:8081', token: 'gwt_review' });
        const refused = [
            { FACTORY_REVIEW_GATEWAY_URL: named.FACTORY_REVIEW_GATEWAY_URL },
            { FACTORY_REVIEW_GATEWAY_TOKEN: named.FACTORY_REVIEW_GATEWAY_TOKEN },
            { ...named, FACTORY_REVIEW_GATEWAY_TOKEN: 'two words' },
            { ...named, FACTORY_REVIEW_GATEWAY_URL: 'ftp://gateway' },
            {
                SUPERVISOR_GATEWAY_TOKEN: 'gwt_a',
                FACTORY_GATEWAY_TOKEN: 'gwt_b',
                FACTORY_GATEWAY_URL: 'http://gateway:8081',
            },
        ];
        for (const env of refused) expect(await client.currentGateway(env, nobody)).toBeNull();
    });

    it("prints the review step's token and URL as a command", async () => {
        const run = (field: string) =>
            promisify(execFile)('node', [MODULE, field], { env: { ...process.env, ...named } });
        expect((await run('token')).stdout).toBe('gwt_review\n');
        expect((await run('url')).stdout).toBe('http://gateway:8081\n');
    });
});
