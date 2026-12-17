import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
    createServer,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/**
 * The gh relay shipped in both executor images (docs/connections.md): a per-call loopback https listener that
 * carries the real gh's calls to the gateway. Driven as a real process against a real gateway stub, a real unix
 * control socket and stand-ins for gh.
 */
const RELAY = join(ROOT, 'docker/executor-common/gh-relay.cjs');
const TOKEN_A = `gwt_${'A'.repeat(43)}`;
const TOKEN_B = `gwt_${'B'.repeat(43)}`;
const GATEWAY_HEADER = 'x-factory-gateway-token';
const EXIT_NOT_RUN = 1;
const EXIT_STAND_IN = 7;
const HTTP_UNAVAILABLE = 503;
const HTTP_NOT_FOUND = 404;
const WAIT_MS = 5000;
const POLL_MS = 25;

interface Recorded {
    method: string;
    url: string;
    headers: IncomingHttpHeaders;
    body: string;
}
interface Stub {
    url: string;
    requests: Recorded[];
}
interface Answer {
    status: number;
    json: unknown;
}

const servers: Server[] = [];
const sockets: Socket[] = [];
const dirs: string[] = [];
afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) server.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-relay-test-'));
    dirs.push(dir);
    return dir;
};

const listen = (server: Server, where: string | number, host?: string) =>
    new Promise<void>((resolve) => {
        server.on('connection', (connection) => sockets.push(connection));
        servers.push(server);
        if (host === undefined) server.listen(where as never, resolve);
        else server.listen(where as number, host, resolve);
    });

async function startStub(
    handler: (request: IncomingMessage, response: ServerResponse, record: Recorded) => void = (_req, res) =>
        void res.end('stub-body')
): Promise<Stub> {
    const requests: Recorded[] = [];
    const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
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
    await listen(server, 0, '127.0.0.1');
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return { url: `http://127.0.0.1:${port}`, requests };
}

/** A control socket answering `GET /gateway` with `answer(callNumber)`, the number counting its calls from 1. */
async function startSocket(answer: (call: number) => Answer): Promise<string> {
    const socket = join(scratch(), 'control.sock');
    let calls = 0;
    const server = createServer((_request, response) => {
        calls += 1;
        const { status, json } = answer(calls);
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(json));
    });
    await listen(server, socket);
    return socket;
}

const pairOf = (stub: Stub, token: string): Answer => ({ status: 200, json: { url: stub.url, token } });

/** A stand-in for gh: a node script that starts with a shebang. */
function standIn(dir: string, source: string): string {
    const file = join(dir, 'gh.cjs');
    writeFileSync(file, `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 });
    return file;
}

interface Run {
    code: number;
    stdout: string;
    stderr: string;
}
const runRelay = (options: { gh: string; args?: string[]; env: Record<string, string>; cwd?: string }): Promise<Run> =>
    new Promise((resolve) => {
        execFile(
            process.execPath,
            [RELAY, options.gh, ...(options.args ?? [])],
            { cwd: options.cwd, env: { PATH: process.env.PATH, ...options.env } },
            (error, stdout, stderr) => {
                const code = error ? ((error as { code?: number }).code ?? EXIT_NOT_RUN) : 0;
                resolve({ code: typeof code === 'number' ? code : EXIT_NOT_RUN, stdout, stderr });
            }
        );
    });

/** The stand-in that makes each request of `requests` (`[method, path, body?]`) over https like gh does. */
const requesting = (requests: [string, string, string?][]): string => `
const fs = require('node:fs');
const https = require('node:https');
const [host, port] = process.env.GH_HOST.split(':');
const ca = fs.readFileSync(process.env.SSL_CERT_FILE);
const one = ([method, path, body]) => new Promise((resolve) => {
    const req = https.request({ host, port, ca, method, path, headers: { authorization: 'token ' + process.env.GH_ENTERPRISE_TOKEN } }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => { console.log(res.statusCode + ' ' + Buffer.concat(chunks).toString()); resolve(); });
    });
    req.on('error', (error) => { console.log('error ' + error.message); resolve(); });
    req.end(body);
});
(async () => { for (const r of ${JSON.stringify(requests)}) await one(r); })();
`;

describe('the gh relay', () => {
    it('forwards a REST call to the gateway with the gateway token and no client credential', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const gh = standIn(scratch(), requesting([['GET', '/api/v3/repos/acme/widgets/pulls?state=open']]));
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        expect(run.code).toBe(0);
        expect(stub.requests).toHaveLength(1);
        expect(stub.requests[0]?.method).toBe('GET');
        expect(stub.requests[0]?.url).toBe('/github/api/v3/repos/acme/widgets/pulls?state=open');
        expect(stub.requests[0]?.headers[GATEWAY_HEADER]).toBe(TOKEN_A);
        expect(stub.requests[0]?.headers.authorization).toBeUndefined();
        expect(run.stdout.trim()).toBe('200 stub-body');
    });

    it('streams a GraphQL body through to the gateway', async () => {
        const stub = await startStub((_req, res, record) => void res.end(`echo:${record.body}`));
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const body = '{"query":"{viewer{login}}"}';
        const gh = standIn(scratch(), requesting([['POST', '/api/graphql', body]]));
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        expect(stub.requests).toHaveLength(1);
        expect(stub.requests[0]?.method).toBe('POST');
        expect(stub.requests[0]?.url).toBe('/github/api/graphql');
        expect(stub.requests[0]?.body).toBe(body);
        expect(run.stdout.trim()).toBe(`200 echo:${body}`);
    });

    it('reads the gateway pair again for every request', async () => {
        const stub = await startStub();
        const socket = await startSocket((call) => pairOf(stub, call <= 2 ? TOKEN_A : TOKEN_B));
        const gh = standIn(
            scratch(),
            requesting([
                ['GET', '/api/v3/repos/acme/widgets/pulls'],
                ['GET', '/api/v3/repos/acme/widgets/issues'],
            ])
        );
        await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        expect(stub.requests.map((r) => r.headers[GATEWAY_HEADER])).toEqual([TOKEN_A, TOKEN_B]);
    });

    it('answers 503 and forwards nothing when the gateway stops answering', async () => {
        const stub = await startStub();
        const socket = await startSocket((call) => (call === 1 ? pairOf(stub, TOKEN_A) : { status: 404, json: {} }));
        const gh = standIn(scratch(), requesting([['GET', '/api/v3/repos/acme/widgets/pulls']]));
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        const [status, ...rest] = run.stdout.trim().split(' ');
        expect(status).toBe(String(HTTP_UNAVAILABLE));
        expect((JSON.parse(rest.join(' ')) as { message: string }).message).toContain('gateway');
        expect(stub.requests).toHaveLength(0);
    });

    it('answers 404 for a path gh does not use', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const gh = standIn(scratch(), requesting([['GET', '/other']]));
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        expect(run.stdout.trim().split(' ')[0]).toBe(String(HTTP_NOT_FOUND));
        expect(stub.requests).toHaveLength(0);
    });

    it('runs gh as an enterprise host, relays its exit status and removes the certificate', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const gh = standIn(
            scratch(),
            `const path = require('node:path');
console.log(JSON.stringify({
    host: process.env.GH_HOST,
    token: process.env.GH_ENTERPRISE_TOKEN,
    ghToken: process.env.GH_TOKEN ?? null,
    githubToken: process.env.GITHUB_TOKEN ?? null,
    notifier: process.env.GH_NO_UPDATE_NOTIFIER,
    certDir: path.dirname(process.env.SSL_CERT_FILE),
}));
process.exit(${EXIT_STAND_IN});`
        );
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket, GH_TOKEN: 'leak_token' } });
        const seen = JSON.parse(run.stdout) as Record<string, string | null>;
        expect(seen.host).toMatch(/^127\.0\.0\.1:\d+$/);
        expect(seen.token).toBe('gateway');
        expect(seen.ghToken).toBeNull();
        expect(seen.githubToken).toBeNull();
        expect(seen.notifier).toBe('1');
        expect(run.code).toBe(EXIT_STAND_IN);
        expect(existsSync(seen.certDir ?? '')).toBe(false);
    });

    it('derives GH_REPO from a github.com origin and leaves a given one alone', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const gh = standIn(scratch(), 'console.log(`${process.env.GH_HOST}|${process.env.GH_REPO ?? ""}`);');
        const repoWith = (origin: string): string => {
            const dir = scratch();
            execFileSync('git', ['init', '-q'], { cwd: dir });
            execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
            return dir;
        };
        const printed = async (cwd: string, extra: Record<string, string> = {}) => {
            const run = await runRelay({ gh, cwd, env: { FACTORY_CONTROL_SOCKET: socket, ...extra } });
            const [host, repo] = run.stdout.trim().split('|');
            return { host, repo };
        };
        for (const origin of ['https://github.com/acme/widgets.git', 'git@github.com:acme/widgets.git']) {
            const { host, repo } = await printed(repoWith(origin));
            expect(repo, origin).toBe(`${host}/acme/widgets`);
        }
        expect((await printed(repoWith('/srv/other/widgets.git'))).repo).toBe('');
        expect((await printed(repoWith('https://github.com/acme/widgets.git'), { GH_REPO: 'x/y' })).repo).toBe('x/y');
    });

    it('runs gh unchanged and says so when there is no gateway', async () => {
        const socket = await startSocket(() => ({ status: 404, json: {} }));
        const gh = standIn(
            scratch(),
            'console.log(`${process.env.GH_HOST ?? ""}|${process.env.SSL_CERT_FILE ?? ""}`); process.exit(3);'
        );
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        expect(run.stdout.trim()).toBe('|');
        expect(run.stderr).toContain('no gateway');
        expect(run.code).toBe(3);
    });

    it('forwards a signal to gh and still removes the certificate', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const dir = scratch();
        const marker = join(dir, 'cert-dir');
        const gh = standIn(
            dir,
            `const fs = require('node:fs');
const path = require('node:path');
process.on('SIGTERM', () => process.exit(0));
fs.writeFileSync(${JSON.stringify(marker)}, path.dirname(process.env.SSL_CERT_FILE));
setInterval(() => {}, 1000);`
        );
        const child = execFile(process.execPath, [RELAY, gh], {
            env: { PATH: process.env.PATH, FACTORY_CONTROL_SOCKET: socket },
        });
        const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
        const deadline = Date.now() + WAIT_MS;
        while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, POLL_MS));
        expect(existsSync(marker)).toBe(true);
        const certDir = readFileSync(marker, 'utf8');
        expect(existsSync(certDir)).toBe(true);
        child.kill('SIGTERM');
        expect(await exited).toBe(0);
        expect(existsSync(certDir)).toBe(false);
    });

    it('forwards with the pair a step was given in its environment and hides it from gh', async () => {
        const stub = await startStub();
        const gh = standIn(
            scratch(),
            `${requesting([['GET', '/api/v3/repos/acme/widgets/pulls']])}
process.on('exit', () => {
    console.log(process.env.FACTORY_GH_GATEWAY_URL ?? '');
    console.log(process.env.FACTORY_GH_GATEWAY_TOKEN ?? '');
});`
        );
        const run = await runRelay({
            gh,
            env: { FACTORY_GH_GATEWAY_URL: stub.url, FACTORY_GH_GATEWAY_TOKEN: TOKEN_A },
        });
        expect(stub.requests).toHaveLength(1);
        expect(stub.requests[0]?.url).toBe('/github/api/v3/repos/acme/widgets/pulls');
        expect(stub.requests[0]?.headers[GATEWAY_HEADER]).toBe(TOKEN_A);
        expect(stub.requests[0]?.headers.authorization).toBeUndefined();
        expect(run.stdout.split('\n')).toEqual(['200 stub-body', '', '', '']);
    });

    it('prefers the supervisor relayed pair to the environment pair', async () => {
        const socketStub = await startStub();
        const envStub = await startStub();
        const socket = await startSocket(() => pairOf(socketStub, TOKEN_A));
        const gh = standIn(scratch(), requesting([['GET', '/api/v3/repos/acme/widgets/pulls']]));
        await runRelay({
            gh,
            env: {
                FACTORY_CONTROL_SOCKET: socket,
                FACTORY_GH_GATEWAY_URL: envStub.url,
                FACTORY_GH_GATEWAY_TOKEN: TOKEN_B,
            },
        });
        expect(socketStub.requests).toHaveLength(1);
        expect(socketStub.requests[0]?.headers[GATEWAY_HEADER]).toBe(TOKEN_A);
        expect(envStub.requests).toHaveLength(0);
    });

    it('treats a malformed environment pair as no gateway', async () => {
        const stub = await startStub();
        const valid = `gwt_${'C'.repeat(43)}`;
        const pairs = [
            { url: stub.url, token: 'gwt_short' },
            { url: 'ftp://gateway.test', token: valid },
            { url: `${stub.url} x`, token: valid },
        ];
        const gh = standIn(
            scratch(),
            `for (const name of ['GH_HOST', 'FACTORY_GH_GATEWAY_URL', 'FACTORY_GH_GATEWAY_TOKEN']) console.log(process.env[name] ?? '');`
        );
        for (const pair of pairs) {
            const run = await runRelay({
                gh,
                env: { FACTORY_GH_GATEWAY_URL: pair.url, FACTORY_GH_GATEWAY_TOKEN: pair.token },
            });
            expect(run.stdout.trim(), pair.url).toBe('');
            expect(run.stderr, pair.url).toContain('no gateway');
        }
        expect(stub.requests).toHaveLength(0);
    });

    it('does not run gh when the relay cannot start', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const dir = scratch();
        const marker = join(dir, 'ran');
        const gh = standIn(dir, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`);
        const run = await runRelay({ gh, env: { PATH: '/nonexistent', FACTORY_CONTROL_SOCKET: socket } });
        expect(run.code).toBe(EXIT_NOT_RUN);
        expect(run.stderr).toContain('gh was not run');
        expect(existsSync(marker)).toBe(false);
        expect(dirname(marker)).toBe(dir);
    });
});
