import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitRoute } from '../src/gateway/routes/git.js';
import {
    attemptsFor,
    GATEWAY_TEST_ATTEMPT,
    GATEWAY_TEST_TOKEN,
    type GatewayHarness,
    startGatewayApp,
} from './helpers-gateway.js';
import { type GitBackend, startGitBackend } from './helpers-git-http.js';

const GIT_TEST_TIMEOUT_MS = 30_000;
const MINTED = 'ghs_minted_1';
const ATTEMPT = { ...GATEWAY_TEST_ATTEMPT, repo: 'octo/repo', rootRepo: 'octo/repo' };

interface GitResult {
    stdout: string;
    stderr: string;
}

let root: string;
let bare: string;
let backend: GitBackend;
let gateway: GatewayHarness;
/** The attempt the gateway token resolves to. */
let attempt = ATTEMPT;

/** Runs the stock git client; `authenticated` adds a credential helper that prints the gateway token. */
function git(args: string[], cwd: string, authenticated = true): Promise<GitResult> {
    const env: Record<string, string> = {
        PATH: process.env.PATH ?? '',
        HOME: root,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: authenticated ? '3' : '2',
        GIT_CONFIG_KEY_0: 'user.name',
        GIT_CONFIG_VALUE_0: 'gateway test',
        GIT_CONFIG_KEY_1: 'user.email',
        GIT_CONFIG_VALUE_1: 'noreply',
    };
    if (authenticated) {
        env.GIT_CONFIG_KEY_2 = 'credential.helper';
        env.GIT_CONFIG_VALUE_2 = `!f(){ echo username=x-access-token; echo password=${GATEWAY_TEST_TOKEN}; }; f`;
    }
    return new Promise((resolve, reject) => {
        execFile('git', args, { cwd, env }, (error, stdout, stderr) =>
            error ? reject(Object.assign(error, { stderr })) : resolve({ stdout, stderr })
        );
    });
}

const remote = () => `${gateway.url}/git/github.com/octo/repo.git`;

async function clone(name: string): Promise<string> {
    const dir = join(root, name);
    await git(['clone', remote(), dir], root);
    return dir;
}

async function commitIn(dir: string, file: string): Promise<string> {
    writeFileSync(join(dir, file), file);
    await git(['add', file], dir);
    await git(['commit', '-m', file], dir);
    return (await git(['rev-parse', 'HEAD'], dir)).stdout.trim();
}

beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gateway-git-'));
    mkdirSync(join(root, 'octo'));
    bare = join(root, 'octo', 'repo.git');
    await git(['init', '--bare', '-b', 'main', bare], root);
    const work = join(root, 'seed');
    mkdirSync(work);
    await git(['init', '-b', 'main'], work);
    await commitIn(work, 'a.txt');
    await git(['push', bare, 'HEAD:refs/heads/main'], work);
    backend = await startGitBackend(root, `Basic ${Buffer.from(`x-access-token:${MINTED}`).toString('base64')}`);
    gateway = await startGatewayApp({
        routes: [gitRoute],
        attemptOfGatewayToken: (token) => attemptsFor({ [GATEWAY_TEST_TOKEN]: attempt })(token),
        routeDeps: {
            github: {
                gitBaseUrl: backend.url,
                mint: async () => ({
                    token: MINTED,
                    expiresAt: '2099-01-01T00:00:00Z',
                    permissions: {},
                    repositories: ['repo'],
                }),
            },
        },
    });
}, GIT_TEST_TIMEOUT_MS);

afterAll(async () => {
    await gateway.close();
    await backend.close();
    rmSync(root, { recursive: true, force: true });
});

describe('gateway git route with a stock git client', () => {
    it(
        'clones through the gateway with a stock git client',
        async () => {
            const dir = await clone('clone-1');
            expect((await git(['log', '--format=%s'], dir)).stdout.trim()).toBe('a.txt');
            await expect(git(['clone', remote(), join(root, 'clone-anon')], root, false)).rejects.toMatchObject({
                stderr: expect.stringMatching(/Authentication failed|could not read Username/),
            });
        },
        GIT_TEST_TIMEOUT_MS
    );

    it(
        'pushes a task branch through the gateway',
        async () => {
            const dir = await clone('clone-2');
            const head = await commitIn(dir, 'b.txt');
            await git(['push', 'origin', 'HEAD:refs/heads/factory/abc'], dir);
            expect((await git(['-C', bare, 'rev-parse', 'refs/heads/factory/abc'], root)).stdout.trim()).toBe(head);
        },
        GIT_TEST_TIMEOUT_MS
    );

    it(
        'refuses the push of a read-only run and leaves the remote ref unchanged',
        async () => {
            const dir = await clone('clone-ro');
            await commitIn(dir, 'ro.txt');
            const refs = () => git(['-C', bare, 'for-each-ref'], root).then((r) => r.stdout);
            const before = await refs();
            attempt = { ...ATTEMPT, readOnlyRun: true };
            try {
                await git(['fetch', 'origin'], dir);
                for (const ref of ['refs/heads/main', 'refs/heads/factory/ro']) {
                    await expect(git(['push', 'origin', `HEAD:${ref}`], dir)).rejects.toMatchObject({
                        stderr: expect.stringMatching(/403/),
                    });
                }
            } finally {
                attempt = ATTEMPT;
            }
            expect(await refs()).toBe(before);
        },
        GIT_TEST_TIMEOUT_MS
    );

    it(
        'refuses a branch delete and a tag push from a stock git client',
        async () => {
            const dir = await clone('clone-3');
            await commitIn(dir, 'c.txt');
            await git(['push', '--force', 'origin', 'HEAD:refs/heads/factory/abc'], dir);
            await expect(git(['push', 'origin', ':refs/heads/factory/abc'], dir)).rejects.toMatchObject({
                stderr: expect.stringMatching(/403/),
            });
            await expect(git(['push', 'origin', 'HEAD:refs/tags/v1'], dir)).rejects.toMatchObject({
                stderr: expect.stringMatching(/403/),
            });
            await git(['-C', bare, 'rev-parse', 'refs/heads/factory/abc'], root);
            expect((await git(['-C', bare, 'tag', '--list'], root)).stdout.trim()).toBe('');
        },
        GIT_TEST_TIMEOUT_MS
    );
});
