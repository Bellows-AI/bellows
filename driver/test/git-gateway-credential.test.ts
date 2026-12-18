import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/**
 * The runner's git credential helper for the credential gateway: it answers git's credential protocol with the
 * gateway token the supervisor relays, for the gateway origin only, and `configure` writes the rewrite that sends
 * github.com there. Driven against a real unix socket and a stock git.
 */
const HELPER = join(ROOT, 'docker/executor-common/git-gateway-credential.cjs');
const helper = createRequire(import.meta.url)(HELPER) as {
    configure: (env: Record<string, string | undefined>, options?: { wait?: number }) => Promise<number>;
};

const GATEWAY_TOKEN = `gwt_${'A'.repeat(43)}`;
const GATEWAY_URL = 'http://gateway.test:8081';
const REWRITE_KEY = 'url.http://gateway.test:8081/git/github.com/.insteadOf';
const HELPER_KEY = 'credential.http://gateway.test:8081.helper';

const servers: Server[] = [];
const sockets: Socket[] = [];
const dirs: string[] = [];
afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) server.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'git-gateway-'));
    dirs.push(home);
    return home;
}

const envOf = (home: string): Record<string, string> => ({
    PATH: process.env.PATH ?? '',
    HOME: home,
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    FACTORY_CONTROL_SOCKET: join(home, 'control.sock'),
});

function listen(server: Server, where: string | number): Promise<void> {
    server.on('connection', (connection) => sockets.push(connection));
    servers.push(server);
    return new Promise((resolve) => server.listen(where as never, resolve));
}

/** The supervisor stand-in: `GET /gateway` answers the pair on the scratch control socket. */
async function supervisor(home: string, pair: { url: string; token: string }): Promise<void> {
    await listen(
        createServer((_request: IncomingMessage, response: ServerResponse) => {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(pair));
        }),
        join(home, 'control.sock')
    );
}

interface Run {
    stdout: string;
    stderr: string;
    code: number;
}

const run = (command: string, args: string[], env: Record<string, string>, stdin?: string) =>
    new Promise<Run>((resolve) => {
        const child = execFile(command, args, { env }, (error, stdout, stderr) =>
            resolve({ stdout, stderr, code: error ? ((error.code as number | undefined) ?? 1) : 0 })
        );
        // The child may exit before its input is written; that EPIPE is not a failure of the run.
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(stdin ?? '');
    });

const helperRun = (home: string, args: string[], stdin?: string) =>
    run(process.execPath, [HELPER, ...args], envOf(home), stdin);

const gitGet = (home: string, protocol: string, host: string) =>
    helperRun(home, ['git', 'get'], `protocol=${protocol}\nhost=${host}\n\n`);

describe('the test run helper', () => {
    it('survives a child that exits before its input is written', async () => {
        const exited = await run(process.execPath, ['-e', ''], envOf(newHome()), 'x'.repeat(4 * 1024 * 1024));
        expect(exited.code).toBe(0);
    });
});

describe('the runner git credential helper for the gateway', () => {
    it('answers the gateway token for the gateway origin and nothing else', async () => {
        const home = newHome();
        await supervisor(home, { url: GATEWAY_URL, token: GATEWAY_TOKEN });

        const answered = await gitGet(home, 'http', 'gateway.test:8081');
        expect(answered).toEqual({
            stdout: `username=x-access-token\npassword=${GATEWAY_TOKEN}\n`,
            stderr: '',
            code: 0,
        });

        const others = [
            await gitGet(home, 'https', 'github.com'),
            await gitGet(home, 'https', 'gateway.test:8081'),
            await gitGet(home, 'http', 'other.test:8081'),
            await helperRun(
                home,
                ['git', 'store'],
                `protocol=http\nhost=gateway.test:8081\nusername=u\npassword=p\n\n`
            ),
            await helperRun(home, ['git', 'erase'], `protocol=http\nhost=gateway.test:8081\n\n`),
        ];
        for (const other of others) expect(other).toEqual({ stdout: '', stderr: '', code: 0 });
    });

    it('prints nothing and exits 1 when the supervisor does not answer', async () => {
        const home = newHome();
        const missed = await gitGet(home, 'http', 'gateway.test:8081');
        expect(missed.stdout).toBe('');
        expect(missed.stderr).toContain('the credential gateway did not answer');
        expect(missed.stderr).not.toContain('gwt_');
        expect(missed.code).toBe(1);
    });

    it('writes the rewrite and the scoped helper, replacing them on a rerun', async () => {
        const home = newHome();
        await supervisor(home, { url: GATEWAY_URL, token: GATEWAY_TOKEN });

        expect((await helperRun(home, ['configure'])).code).toBe(0);
        expect((await helperRun(home, ['configure'])).code).toBe(0);

        const env = envOf(home);
        const rewrite = await run('git', ['config', '--global', '--get-all', REWRITE_KEY], env);
        expect(rewrite.stdout).toBe('https://github.com/\n');
        const scoped = await run('git', ['config', '--global', '--get-all', HELPER_KEY], env);
        const lines = scoped.stdout.split('\n').filter(Boolean);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^!node '/);
        expect(lines[0]).toMatch(/git-gateway-credential\.cjs' git$/);

        const config = readFileSync(join(home, '.gitconfig'), 'utf8');
        expect(config).not.toContain('GATEWAY_TOKEN');
        expect(config).not.toContain('gwt_');
    });

    it('writes nothing and gives up when the supervisor does not answer in time', async () => {
        const home = newHome();
        const started = Date.now();
        const code = await helper.configure(envOf(home), { wait: 300 });
        const elapsed = Date.now() - started;
        expect(code).toBe(1);
        expect(elapsed).toBeGreaterThanOrEqual(300);
        expect(elapsed).toBeLessThanOrEqual(3000);
        expect(existsSync(join(home, '.gitconfig'))).toBe(false);
    });

    it('sends github.com through the gateway and holds no GitHub credential', async () => {
        const home = newHome();
        const seen: { method: string | undefined; url: string | undefined; authorization: string | undefined }[] = [];
        const gateway = createServer((request, response) => {
            seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
            if (request.headers.authorization === undefined) {
                response.writeHead(401, { 'www-authenticate': 'Basic realm="gw"' });
            } else {
                response.writeHead(404);
            }
            response.end();
        });
        await listen(gateway, 0);
        const { port } = gateway.address() as AddressInfo;
        const url = `http://127.0.0.1:${port}`;
        await supervisor(home, { url, token: GATEWAY_TOKEN });
        expect((await helperRun(home, ['configure'])).code).toBe(0);

        const env = envOf(home);
        await run('git', ['ls-remote', 'https://github.com/octo/repo.git'], env);
        const refs = '/git/github.com/octo/repo.git/info/refs?service=git-upload-pack';
        const basic = `Basic ${Buffer.from(`x-access-token:${GATEWAY_TOKEN}`).toString('base64')}`;
        expect(seen).toEqual([
            { method: 'GET', url: refs, authorization: undefined },
            { method: 'GET', url: refs, authorization: basic },
        ]);

        const github = await run('git', ['credential', 'fill'], env, 'protocol=https\nhost=github.com\n\n');
        expect(github.code).not.toBe(0);
        expect(github.stdout).not.toContain('password=');
        const gatewayFill = await run('git', ['credential', 'fill'], env, `protocol=http\nhost=127.0.0.1:${port}\n\n`);
        expect(gatewayFill.stdout).toContain(`password=${GATEWAY_TOKEN}`);
    });
});
