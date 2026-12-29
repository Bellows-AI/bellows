import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
    createServer,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/**
 * The gh relay shipped in both executor images (docs/gateway-github.md): a per-call unix socket listener that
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

/**
 * The stand-in that makes each request of `requests` (`[method, path, body?, host?]`) like gh does: plain http over
 * the socket its config names, to `api.github.com` unless a host is given.
 */
const requesting = (
    requests: [string, string, (string | undefined)?, (string | undefined)?, Record<string, string>?][]
): string => `
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const config = fs.readFileSync(path.join(process.env.GH_CONFIG_DIR, 'config.yml'), 'utf8');
const socketPath = /^http_unix_socket: (.+)$/m.exec(config)[1];
const one = ([method, path, body, host, extra]) => new Promise((resolve) => {
    const headers = { host: host ?? 'api.github.com', authorization: 'token ' + process.env.GH_TOKEN, ...extra };
    const req = http.request({ socketPath, method, path, headers }, (res) => {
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
        const gh = standIn(scratch(), requesting([['GET', '/repos/acme/widgets/pulls?state=open']]));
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
        const gh = standIn(scratch(), requesting([['POST', '/graphql', body]]));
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
                ['GET', '/repos/acme/widgets/pulls'],
                ['GET', '/repos/acme/widgets/issues'],
            ])
        );
        await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        expect(stub.requests.map((r) => r.headers[GATEWAY_HEADER])).toEqual([TOKEN_A, TOKEN_B]);
    });

    it('answers 503 and forwards nothing when the gateway stops answering', async () => {
        const stub = await startStub();
        const socket = await startSocket((call) => (call === 1 ? pairOf(stub, TOKEN_A) : { status: 404, json: {} }));
        const gh = standIn(scratch(), requesting([['GET', '/repos/acme/widgets/pulls']]));
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        const [status, ...rest] = run.stdout.trim().split(' ');
        expect(status).toBe(String(HTTP_UNAVAILABLE));
        expect((JSON.parse(rest.join(' ')) as { message: string }).message).toContain('gateway');
        expect(stub.requests).toHaveLength(0);
    });

    it('never forwards a cookie or an x-api-key to the gateway', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const gh = standIn(
            scratch(),
            requesting([
                ['GET', '/repos/acme/widgets/pulls', undefined, undefined, { cookie: 'a=b', 'x-api-key': 'k' }],
            ])
        );
        await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        expect(stub.requests).toHaveLength(1);
        expect(stub.requests[0]?.headers.cookie).toBeUndefined();
        expect(stub.requests[0]?.headers['x-api-key']).toBeUndefined();
    });

    it('refuses a path that climbs, encoded or not', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const paths = ['/repos/a/%2e%2e/b', '/repos/a/../b', '/repos/a/%252e%252e/b'];
        const gh = standIn(scratch(), requesting(paths.map((path) => ['GET', path])));
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        const statuses = run.stdout
            .trim()
            .split('\n')
            .map((line) => line.split(' ')[0]);
        expect(statuses).toEqual(paths.map(() => String(HTTP_NOT_FOUND)));
        expect(stub.requests).toHaveLength(0);
    });

    it('answers 404 for a host other than the API', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const gh = standIn(
            scratch(),
            requesting([['POST', '/repos/acme/widgets/releases/1/assets', 'x', 'uploads.github.com']])
        );
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        expect(run.stdout.trim().split(' ')[0]).toBe(String(HTTP_NOT_FOUND));
        expect(stub.requests).toHaveLength(0);
    });

    it('runs gh on github.com through the socket, relays its exit status and removes its directory', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const gh = standIn(
            scratch(),
            `const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.GH_CONFIG_DIR;
const config = fs.readFileSync(path.join(dir, 'config.yml'), 'utf8');
console.log(JSON.stringify({
    dir,
    mode: fs.statSync(dir).mode & 0o777,
    config,
    ghToken: process.env.GH_TOKEN ?? null,
    githubToken: process.env.GITHUB_TOKEN ?? null,
    host: process.env.GH_HOST ?? null,
    enterpriseToken: process.env.GH_ENTERPRISE_TOKEN ?? null,
    certFile: process.env.SSL_CERT_FILE ?? null,
    marker: process.env.FACTORY_GH_RELAY ?? null,
    notifier: process.env.GH_NO_UPDATE_NOTIFIER,
}));
process.exit(${EXIT_STAND_IN});`
        );
        const run = await runRelay({
            gh,
            env: {
                FACTORY_CONTROL_SOCKET: socket,
                GH_TOKEN: 'leak_token',
                GITHUB_TOKEN: 'x',
                GH_HOST: 'h',
                GH_ENTERPRISE_TOKEN: 'y',
                SSL_CERT_FILE: 'z',
            },
        });
        const seen = JSON.parse(run.stdout) as Record<string, string | number | null>;
        const dir = String(seen.dir);
        expect(seen.ghToken).toBe('gateway');
        expect(seen.githubToken).toBeNull();
        expect(seen.host).toBeNull();
        expect(seen.enterpriseToken).toBeNull();
        expect(seen.certFile).toBeNull();
        expect(seen.marker).toBe('1');
        expect(seen.notifier).toBe('1');
        expect(seen.config).toBe(`http_unix_socket: ${join(dir, 'gh.sock')}\n`);
        expect(seen.mode).toBe(0o700);
        expect(run.code).toBe(EXIT_STAND_IN);
        expect(existsSync(dir)).toBe(false);
    });

    it("passes a caller's GH_REPO through and derives none", async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const gh = standIn(scratch(), 'console.log(`${process.env.FACTORY_GH_RELAY}|${process.env.GH_REPO ?? ""}`);');
        const cwd = scratch();
        execFileSync('git', ['init', '-q'], { cwd });
        execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd });
        const printed = async (extra: Record<string, string> = {}) =>
            (await runRelay({ gh, cwd, env: { FACTORY_CONTROL_SOCKET: socket, ...extra } })).stdout.trim();
        expect(await printed()).toBe('1|');
        expect(await printed({ GH_REPO: 'x/y' })).toBe('1|x/y');
    });

    it('runs gh unchanged and says so when there is no gateway', async () => {
        const socket = await startSocket(() => ({ status: 404, json: {} }));
        const gh = standIn(
            scratch(),
            'console.log(`${process.env.GH_CONFIG_DIR ?? ""}|${process.env.FACTORY_GH_RELAY ?? ""}`); process.exit(3);'
        );
        const run = await runRelay({ gh, env: { FACTORY_CONTROL_SOCKET: socket } });
        expect(run.stdout.trim()).toBe('|');
        expect(run.stderr).toContain('no gateway');
        expect(run.code).toBe(3);
    });

    it('forwards a signal to gh and still removes its directory', async () => {
        const stub = await startStub();
        const socket = await startSocket(() => pairOf(stub, TOKEN_A));
        const dir = scratch();
        const marker = join(dir, 'config-dir');
        const gh = standIn(
            dir,
            `const fs = require('node:fs');
process.on('SIGTERM', () => process.exit(0));
fs.writeFileSync(${JSON.stringify(marker)}, process.env.GH_CONFIG_DIR);
setInterval(() => {}, 1000);`
        );
        const child = execFile(process.execPath, [RELAY, gh], {
            env: { PATH: process.env.PATH, FACTORY_CONTROL_SOCKET: socket },
        });
        const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
        const deadline = Date.now() + WAIT_MS;
        while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, POLL_MS));
        expect(existsSync(marker)).toBe(true);
        const configDir = readFileSync(marker, 'utf8');
        expect(existsSync(configDir)).toBe(true);
        child.kill('SIGTERM');
        expect(await exited).toBe(0);
        expect(existsSync(configDir)).toBe(false);
    });

    it('forwards with the pair a step was given in its environment and hides it from gh', async () => {
        const stub = await startStub();
        const gh = standIn(
            scratch(),
            `${requesting([['GET', '/repos/acme/widgets/pulls']])}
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
        const gh = standIn(scratch(), requesting([['GET', '/repos/acme/widgets/pulls']]));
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

    it('serves an environment pair that holds a read-only token', async () => {
        const stub = await startStub();
        const token = `gwt_ro_${'A'.repeat(43)}`;
        const gh = standIn(scratch(), requesting([['GET', '/repos/acme/widgets/pulls']]));
        await runRelay({ gh, env: { FACTORY_GH_GATEWAY_URL: stub.url, FACTORY_GH_GATEWAY_TOKEN: token } });
        expect(stub.requests.map((request) => request.headers[GATEWAY_HEADER])).toEqual([token]);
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
            `for (const name of ['FACTORY_GH_RELAY', 'FACTORY_GH_GATEWAY_URL', 'FACTORY_GH_GATEWAY_TOKEN']) console.log(process.env[name] ?? '');`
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
        const run = await runRelay({ gh, env: { TMPDIR: '/nonexistent/x', FACTORY_CONTROL_SOCKET: socket } });
        expect(run.code).toBe(EXIT_NOT_RUN);
        expect(run.stderr).toContain('gh was not run');
        expect(existsSync(marker)).toBe(false);
        expect(dirname(marker)).toBe(dir);
    });
});

/** The real GitHub CLI on PATH: these cases fail, never skip, without it (CI's runners and both images ship it). */
function realGh(): string {
    const found = (process.env.PATH ?? '')
        .split(delimiter)
        .filter((dir) => dir !== '')
        .map((dir) => join(dir, 'gh'))
        .find((file) => existsSync(file));
    if (found === undefined) throw new Error('real gh not found on PATH: the GitHub CLI is required for these cases');
    return found;
}

const REPO = {
    id: 'R_1',
    name: 'widgets',
    owner: { login: 'acme' },
    defaultBranchRef: { name: 'main' },
    viewerPermission: 'WRITE',
    isPrivate: false,
    hasIssuesEnabled: true,
    parent: null,
    mergeCommitAllowed: true,
    rebaseMergeAllowed: true,
    squashMergeAllowed: true,
};
const PR_URL = 'https://github.com/acme/widgets/pull/1';
const PR_TITLE = 'Widgets learn to spin';
const OPEN_PR = {
    number: 1,
    title: PR_TITLE,
    body: 'b',
    state: 'OPEN',
    url: PR_URL,
    headRefName: 'feature',
    baseRefName: 'main',
    isCrossRepository: false,
    isDraft: false,
    headRepositoryOwner: { login: 'acme' },
    headRepository: { name: 'widgets' },
    author: { login: 'bot' },
};

/**
 * A gateway answering gh's GitHub calls: repository info, the branch's pull requests, a pull request's project items
 * and `createPullRequest`.
 */
function githubGateway(branchPulls: unknown[]): Promise<Stub> {
    return startStub((_req, res, record) => {
        res.setHeader('content-type', 'application/json');
        if (!record.url.startsWith('/github/api/graphql')) return void res.end('{}');
        if (record.body.includes('createPullRequest')) {
            return void res.end(
                JSON.stringify({ data: { createPullRequest: { pullRequest: { id: 'PR_1', number: 1, url: PR_URL } } } })
            );
        }
        if (record.body.includes('projectItems')) {
            const projectItems = { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: '' } };
            return void res.end(JSON.stringify({ data: { repository: { pullRequest: { projectItems } } } }));
        }
        const repository = { ...REPO, pullRequests: { totalCount: branchPulls.length, nodes: branchPulls }, ref: null };
        res.end(JSON.stringify({ data: { repository, repo_000: REPO, viewer: { login: 'bot' } } }));
    });
}

/**
 * A checkout of github.com/acme/widgets on a pushed branch `feature`, set up like a runner's: git's github.com is
 * rewritten to the gateway, and nothing of the developer's own gh or git configuration is read.
 */
function pushedCheckout(gateway: Stub): { cwd: string; env: Record<string, string> } {
    const home = scratch();
    const cwd = join(home, 'widgets');
    mkdirSync(cwd);
    const gitConfig = join(home, 'gitconfig');
    writeFileSync(gitConfig, `[url "${gateway.url}/git/github.com/"]\n\tinsteadOf = https://github.com/\n`);
    const env = {
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        GIT_CONFIG_GLOBAL: gitConfig,
        GH_PROMPT_DISABLED: '1',
        NO_COLOR: '1',
        FACTORY_GH_GATEWAY_URL: gateway.url,
        FACTORY_GH_GATEWAY_TOKEN: TOKEN_A,
    };
    const git = (...args: string[]) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, ...env } });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
    git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('switch', '-q', '-c', 'feature');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'spin');
    git('update-ref', 'refs/remotes/origin/feature', 'HEAD');
    git('config', 'branch.feature.remote', 'origin');
    git('config', 'branch.feature.merge', 'refs/heads/feature');
    return { cwd, env };
}

describe('the gh relay with the real gh', () => {
    it('opens a pull request with the real gh from a pushed github.com checkout', async () => {
        const gateway = await githubGateway([]);
        const { cwd, env } = pushedCheckout(gateway);
        const run = await runRelay({
            gh: realGh(),
            args: ['pr', 'create', '--base', 'main', '--title', 't', '--body', 'b'],
            cwd,
            env,
        });
        expect(run.stderr).not.toContain('could not resolve');
        expect(run.code, run.stderr).toBe(0);
        expect(run.stdout).toContain(PR_URL);
        const created = gateway.requests.find(
            (r) => r.url === '/github/api/graphql' && r.body.includes('createPullRequest')
        );
        expect(created?.body).toContain('feature');
        expect(created?.headers[GATEWAY_HEADER]).toBe(TOKEN_A);
        expect(created?.headers.authorization).toBeUndefined();
    });

    it("shows the branch's pull request with the real gh", async () => {
        const gateway = await githubGateway([OPEN_PR]);
        const { cwd, env } = pushedCheckout(gateway);
        const run = await runRelay({ gh: realGh(), args: ['pr', 'view'], cwd, env });
        expect(run.code, run.stderr).toBe(0);
        expect(run.stdout).toContain(PR_TITLE);
        expect(gateway.requests.some((r) => r.url === '/github/api/graphql')).toBe(true);
    });
});

/**
 * The `git` gh runs inside the relay (gh-git.sh): `git remote` reads the remotes as configured despite the runner's
 * rewrite of github.com to the gateway; every other git command keeps the rewrite.
 */
describe('the git gh sees', () => {
    const SHIM = join(ROOT, 'docker/executor-common/gh-git.sh');
    const GATEWAY = 'http://gateway.test:8081';
    const realGit = (): string => {
        const found = (process.env.PATH ?? '')
            .split(delimiter)
            .filter((dir) => dir !== '')
            .map((dir) => join(dir, 'git'))
            .find((file) => existsSync(file));
        if (found === undefined) throw new Error('git not found on PATH');
        return found;
    };
    /** A repository with a github.com origin and a local remote whose path has a space, and the runner's rewrites. */
    const checkout = (): { cwd: string; env: Record<string, string> } => {
        const cwd = scratch();
        const env = {
            PATH: process.env.PATH ?? '',
            HOME: cwd,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: `url.${GATEWAY}/git/github.com/.insteadOf`,
            GIT_CONFIG_VALUE_0: 'https://github.com/',
            GIT_CONFIG_KEY_1: 'url./elsewhere/.insteadOf',
            GIT_CONFIG_VALUE_1: '/srv/',
        };
        execFileSync('git', ['init', '-q'], { cwd, env });
        execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd, env });
        execFileSync('git', ['remote', 'add', 'mirror', '/srv/my repos/widgets.git'], { cwd, env });
        return { cwd, env };
    };
    const shim = (args: string[], cwd: string, env: Record<string, string>): Promise<Run> =>
        new Promise((resolve) => {
            execFile('sh', [SHIM, ...args], { cwd, env }, (error, stdout, stderr) => {
                const code = error ? (error as { code?: number }).code : 0;
                resolve({ code: typeof code === 'number' ? code : EXIT_NOT_RUN, stdout, stderr });
            });
        });

    it('shows the remotes as configured to `git remote -v`, a path with a space included', async () => {
        const { cwd, env } = checkout();
        const run = await shim(['remote', '-v'], cwd, { ...env, FACTORY_GH_REAL_GIT: realGit() });
        expect(run.code, run.stderr).toBe(0);
        expect(run.stdout.split('\n').filter(Boolean)).toEqual([
            'mirror\t/srv/my repos/widgets.git (fetch)',
            'mirror\t/srv/my repos/widgets.git (push)',
            'origin\thttps://github.com/acme/widgets.git (fetch)',
            'origin\thttps://github.com/acme/widgets.git (push)',
        ]);
    });

    it('keeps the gateway rewrite for every other git command', async () => {
        const { cwd, env } = checkout();
        const run = await shim(['ls-remote', '--get-url', 'origin'], cwd, { ...env, FACTORY_GH_REAL_GIT: realGit() });
        expect(run.code, run.stderr).toBe(0);
        expect(run.stdout.trim()).toBe(`${GATEWAY}/git/github.com/acme/widgets.git`);
    });

    it('reads the remotes of the repository a leading -C names', async () => {
        const { cwd, env } = checkout();
        const elsewhere = scratch();
        const run = await shim(
            ['-c', 'core.pager=cat', '-C', cwd, '--no-pager', 'remote', 'get-url', 'origin'],
            elsewhere,
            {
                ...env,
                FACTORY_GH_REAL_GIT: realGit(),
            }
        );
        expect(run.code, run.stderr).toBe(0);
        expect(run.stdout.trim()).toBe('https://github.com/acme/widgets.git');
    });

    it('runs no git and says so when the real git is not named', async () => {
        const { cwd, env } = checkout();
        const run = await shim(['remote', '-v'], cwd, env);
        expect(run.code).toBe(127);
        expect(run.stderr.trim()).toBe('gh-git: FACTORY_GH_REAL_GIT is not set; git was not run.');
        expect(run.stdout).toBe('');
    });
});
