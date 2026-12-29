import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/**
 * What the read-only cases of both lanes try from inside a runner (scripts/lane-read-only-probe.cjs), against a gateway
 * that refuses and one that does not: a lane that reads this probe must fail on the second.
 */
const PROBE = join(ROOT, 'scripts/lane-read-only-probe.cjs');
const TOKEN = `gwt_ro_${'A'.repeat(43)}`;
const cleanups: (() => void)[] = [];
afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function checkout(): string {
    const dir = mkdtempSync(join(tmpdir(), 'lane-ro-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'remote', 'add', 'origin', 'http://origin.test/acme/web.git');
    git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first');
    return dir;
}

/** A gateway answering `writes` to every write, 200 to every read; the requests it saw, `METHOD path`. */
async function gateway(writes: number): Promise<{ url: string; seen: string[] }> {
    const seen: string[] = [];
    const server: Server = createServer((request, response) => {
        const path = request.url ?? '';
        seen.push(`${request.method} ${path}`);
        const write = request.method === 'POST' || path.includes('git-receive-pack');
        response.writeHead(write ? writes : 200, { 'content-type': 'application/json' });
        response.end(write && writes === 403 ? '{"error":"no","code":"FORBIDDEN"}' : '{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => server.close());
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

/** One run of the probe in `cwd`, its gateway pair printed by a stand-in client. */
async function probe(cwd: string, url: string): Promise<Record<string, unknown>> {
    const client = join(cwd, '..', `client-${Date.now()}-${Math.random()}.cjs`);
    writeFileSync(
        client,
        `console.log(process.argv[2] === 'url' ? ${JSON.stringify(url)} : ${JSON.stringify(TOKEN)});`
    );
    cleanups.push(() => rmSync(client, { force: true }));
    const out = await new Promise<string>((resolve, reject) => {
        const env = { ...process.env, LANE_GATEWAY_CLIENT: client, GIT_TERMINAL_PROMPT: '0' };
        execFile('node', [PROBE], { cwd, env }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    expect(out).not.toContain(TOKEN);
    return JSON.parse(out) as Record<string, unknown>;
}

describe('the read-only probe both lanes run in the runner', () => {
    it('reports each refusal beside the reads that prove the gateway was reached', async () => {
        const cwd = checkout();
        const start = git(cwd, 'rev-parse', 'HEAD');
        const { url, seen } = await gateway(403);
        expect(await probe(cwd, url)).toEqual({
            start,
            wrote: true,
            pair: 'read-only',
            fetch: '200',
            read: '200',
            push: '403 FORBIDDEN',
            git: 'refused',
            github: '403 FORBIDDEN',
            upload: '403 FORBIDDEN',
        });
        expect(seen).toContain('POST /github/api/v3/repos/acme/web/issues');
        expect(seen).toContain('POST /anthropic/v1/files');
        expect(git(cwd, 'log', '-1', '--format=%s')).toBe('lane-ro-probe');
    });

    it('names the commit the run works on again after a resumed run made its own', async () => {
        const cwd = checkout();
        const start = git(cwd, 'rev-parse', 'HEAD');
        const { url } = await gateway(403);
        await probe(cwd, url);
        expect(await probe(cwd, url)).toMatchObject({ start, wrote: true });
    });

    it('reports a write that was let through, and a gateway nobody reached, as neither refused', async () => {
        const open = await probe(checkout(), (await gateway(200)).url);
        expect([open.push, open.github, open.upload]).toEqual(['200', '200', '200']);
        expect(open.git).not.toBe('refused');
        const gone = await probe(checkout(), 'http://127.0.0.1:9');
        for (const key of ['fetch', 'read', 'push', 'github', 'upload']) expect(gone[key]).toMatch(/^unreachable/);
        expect(gone.git).toMatch(/^failed/);
    });
});
