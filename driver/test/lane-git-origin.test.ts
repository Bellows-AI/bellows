import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT as ROOT } from './fixtures/repo-files.js';

/* The lanes' smoke origin: smart-HTTP git plus the stand-in installation-token mint. */
const SCRIPT = join(ROOT, 'scripts/lane-git-origin.mjs');
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
const IDENT = ['-c', 'user.name=t', '-c', 'user.email=t@localhost'];
const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', [...IDENT, ...args], { cwd, env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' });

const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start() {
    const dir = mkdtempSync(join(tmpdir(), 'lane-origin-'));
    dirs.push(dir);
    const root = join(dir, 'origins');
    const bare = join(root, 'octo/repo.git');
    mkdirSync(bare, { recursive: true });
    git(dir, 'init', '--bare', '-q', '-b', 'main', bare);
    const seed = join(dir, 'seed');
    git(dir, 'init', '-q', '-b', 'main', seed);
    writeFileSync(join(seed, 'a.txt'), 'one\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'one');
    git(seed, 'push', '-q', bare, 'main');
    const hook = join(bare, 'hooks/post-receive');
    writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do echo "$ref" >> "$GIT_DIR/lane-pushes.log"; done\n', {
        mode: 0o755,
    });
    const child = spawn('node', [SCRIPT, '--root', root, '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(child);
    const port = await new Promise<number>((resolve, reject) => {
        let seen = '';
        child.stdout?.on('data', (chunk: Buffer) => {
            seen += chunk.toString();
            const match = /lane-git-origin: listening on (\d+)/.exec(seen);
            if (match) resolve(Number(match[1]));
        });
        child.on('exit', (code) => reject(new Error(`lane-git-origin.mjs exited ${code}`)));
    });
    return { dir, root, bare, child, url: `http://127.0.0.1:${port}` };
}

const log = (root: string) =>
    existsSync(join(root, '.lane-origin.log')) ? readFileSync(join(root, '.lane-origin.log'), 'utf8') : '';

function commitAndPush(dir: string, work: string, url: string, extra: string[] = []) {
    writeFileSync(join(work, `${Math.random()}.txt`), 'x\n');
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', 'next');
    git(work, ...extra, 'push', '-q', url, 'main');
    return dir;
}

describe('lane-git-origin', () => {
    it('serves clone and push over smart HTTP and runs the repository hooks', async () => {
        const o = await start();
        const work = join(o.dir, 'work');
        git(o.dir, 'clone', '-q', `${o.url}/octo/repo.git`, work);
        expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('one\n');
        commitAndPush(o.dir, work, `${o.url}/octo/repo.git`);
        expect(readFileSync(join(o.bare, 'lane-pushes.log'), 'utf8')).toContain('refs/heads/main');
        expect(log(o.root)).toContain('POST /octo/repo.git/git-receive-pack open\n');
    });

    it('mints tokens that echo the ask and marks requests that carry one', async () => {
        const o = await start();
        const reply = await fetch(`${o.url}/app/installations/4242/access_tokens`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ repositories: ['repo'], permissions: { contents: 'write' } }),
        });
        expect(reply.status).toBe(201);
        const minted = (await reply.json()) as {
            token: string;
            permissions: object;
            repositories: object[];
            expires_at: string;
        };
        expect(minted.token.startsWith('ghs_lane_')).toBe(true);
        expect(minted.permissions).toEqual({ contents: 'write' });
        expect(minted.repositories).toEqual([{ name: 'repo' }]);
        expect(Date.parse(minted.expires_at)).toBeGreaterThan(Date.now());
        const work = join(o.dir, 'work');
        git(o.dir, 'clone', '-q', `${o.url}/octo/repo.git`, work);
        const basic = (password: string) =>
            `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${password}`).toString('base64')}`;
        commitAndPush(o.dir, work, `${o.url}/octo/repo.git`, ['-c', basic(minted.token)]);
        commitAndPush(o.dir, work, `${o.url}/octo/repo.git`, ['-c', basic('other')]);
        const lines = log(o.root).split('\n');
        expect(lines.filter((l) => l === 'POST /octo/repo.git/git-receive-pack minted')).toHaveLength(1);
        expect(lines.filter((l) => l === 'POST /octo/repo.git/git-receive-pack open')).toHaveLength(1);
    });

    it('answers 404 for a missing repository and a path that leaves the root', async () => {
        const o = await start();
        const missing = await fetch(`${o.url}/octo/missing.git/info/refs?service=git-upload-pack`);
        expect(missing.status).toBe(404);
        const outside = await fetch(`${o.url}/octo/..%2f..%2fetc/passwd`);
        expect(outside.status).toBe(404);
        const exited = new Promise<number | null>((resolve) => o.child.on('exit', resolve));
        o.child.kill('SIGTERM');
        expect(await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 5000))])).toBe(0);
    });
});
