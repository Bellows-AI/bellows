import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayGithubMint, type GatewayGithubMint } from '../src/gateway/github-mint.js';
import { gitRoute } from '../src/gateway/routes/git.js';
import {
    attemptsFor,
    GATEWAY_TEST_ATTEMPT,
    GATEWAY_TEST_TOKEN,
    type GatewayHarness,
    startGatewayApp,
    startUpstream,
    type TestUpstream,
} from './helpers-gateway.js';

const ATTEMPT = { ...GATEWAY_TEST_ATTEMPT, repo: 'octo/repo', rootRepo: 'octo/repo' };
const TOKEN_HEADER = { 'x-factory-gateway-token': GATEWAY_TEST_TOKEN };
const MINTED = 'ghs_minted_1';
const MINTED_BASIC = Buffer.from(`x-access-token:${MINTED}`).toString('base64');
const UPLOAD = '/git/github.com/octo/repo.git/info/refs?service=git-upload-pack';
const HTTP_NOT_FOUND = 404;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;

const mintOf = () =>
    vi.fn(async () => ({
        token: MINTED,
        expiresAt: '2099-01-01T00:00:00Z',
        permissions: {},
        repositories: ['repo'],
    }));

const opened: { close(): Promise<void> }[] = [];
const track = <T extends { close(): Promise<void> }>(thing: T): T => {
    opened.push(thing);
    return thing;
};
afterEach(async () => {
    await Promise.all(opened.splice(0).map((thing) => thing.close()));
});

async function setup(options: {
    attempt?: typeof ATTEMPT | (Omit<typeof ATTEMPT, 'repo'> & { repo: string | null });
    mint?: GatewayGithubMint;
    handler?: Parameters<typeof startUpstream>[0];
    noGithub?: boolean;
}): Promise<{ gateway: GatewayHarness; upstream: TestUpstream; mint: GatewayGithubMint }> {
    const upstream = track(await startUpstream(options.handler ?? ((_req, res) => void res.end('ok'))));
    const mint = options.mint ?? mintOf();
    const gateway = track(
        await startGatewayApp({
            routes: [gitRoute],
            attemptOfGatewayToken: attemptsFor({ [GATEWAY_TEST_TOKEN]: options.attempt ?? ATTEMPT }),
            routeDeps: options.noGithub ? {} : { github: { mint, gitBaseUrl: upstream.url } },
        })
    );
    return { gateway, upstream, mint };
}

describe('gateway git route', () => {
    it('forwards a clone to the upstream with the minted credential and the client body', async () => {
        const { gateway, upstream } = await setup({});
        const refs = await fetch(`${gateway.url}${UPLOAD}`, { headers: TOKEN_HEADER });
        expect(refs.status).toBe(200);
        const body = '0032want aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n0000';
        const post = await fetch(`${gateway.url}/git/github.com/octo/repo.git/git-upload-pack`, {
            method: 'POST',
            headers: {
                ...TOKEN_HEADER,
                authorization: 'Basic Y2xpZW50',
                'content-type': 'application/x-git-upload-pack-request',
            },
            body,
        });
        expect(post.status).toBe(200);
        expect(upstream.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
            'GET /octo/repo.git/info/refs?service=git-upload-pack',
            'POST /octo/repo.git/git-upload-pack',
        ]);
        for (const request of upstream.requests) expect(request.headers.authorization).toBe(`Basic ${MINTED_BASIC}`);
        expect(upstream.requests[1]?.body).toBe(body);
    });

    it('refuses a repository that is not the attempt repository', async () => {
        const cases: [typeof ATTEMPT | (Omit<typeof ATTEMPT, 'repo'> & { repo: string | null }), string][] = [
            [ATTEMPT, '/git/github.com/octo/other.git/info/refs?service=git-upload-pack'],
            [{ ...ATTEMPT, repo: null }, UPLOAD],
            [{ ...ATTEMPT, rootRepo: 'octo/root' }, UPLOAD],
        ];
        for (const [attempt, path] of cases) {
            const { gateway, upstream, mint } = await setup({ attempt });
            const response = await fetch(`${gateway.url}${path}`, { headers: TOKEN_HEADER });
            expect(response.status).toBe(HTTP_FORBIDDEN);
            expect(((await response.json()) as { code: string }).code).toBe('CONNECTION_NOT_AUTHORIZED');
            expect(mint).not.toHaveBeenCalled();
            expect(upstream.requests).toEqual([]);
        }
    });

    it('answers 404 for every path or method outside the smart-HTTP endpoints', async () => {
        const base = '/git/github.com/octo/repo.git';
        const requests: [string, string][] = [
            ['GET', `${base}/HEAD`],
            ['GET', `${base}/objects/info/packs`],
            ['GET', `${base}/info/refs`],
            ['GET', `${base}/info/refs?service=other`],
            ['GET', `${base}/git-upload-pack`],
            ['POST', `${base}/info/refs`],
            ['GET', `${base}/%2e%2e/info/refs?service=git-upload-pack`],
            ['GET', '/git/example.com/octo/repo.git/info/refs?service=git-upload-pack'],
        ];
        const { gateway, upstream, mint } = await setup({});
        for (const [method, path] of requests) {
            const response = await fetch(`${gateway.url}${path}`, { method, headers: TOKEN_HEADER });
            expect(response.status, `${method} ${path}`).toBe(HTTP_NOT_FOUND);
            expect(((await response.json()) as { code: string }).code).toBe('NOT_FOUND');
        }
        expect(mint).not.toHaveBeenCalled();
        expect(upstream.requests).toEqual([]);
    });

    it('matches the repository case-insensitively and normalizes the upstream path', async () => {
        const { gateway, upstream } = await setup({
            attempt: { ...ATTEMPT, repo: 'Octo/Repo', rootRepo: 'Octo/Repo' },
        });
        const response = await fetch(`${gateway.url}/git/github.com/octo/repo/info/refs?service=git-upload-pack`, {
            headers: TOKEN_HEADER,
        });
        expect(response.status).toBe(200);
        expect(upstream.requests[0]?.url).toBe('/Octo/Repo.git/info/refs?service=git-upload-pack');
    });

    it('answers 409 without an App or installation and 503 when the mint or the read fails', async () => {
        const throwing = vi.fn(async () => {
            throw new Error('mint down');
        });
        const unreadable = createGatewayGithubMint({
            github: { mode: 'app', appId: '1', privateKeyPem: 'unused', apiUrl: 'https://api.github.test' },
            installationOf: async () => {
                throw new Error('read down');
            },
        });
        const cases: [Parameters<typeof setup>[0], number, string, string | null][] = [
            [{ noGithub: true }, HTTP_CONFLICT, 'GITHUB_UNAVAILABLE', null],
            [{ mint: vi.fn(async () => null) }, HTTP_CONFLICT, 'GITHUB_UNAVAILABLE', null],
            [{ mint: throwing }, HTTP_UNAVAILABLE, 'UNAVAILABLE', '1'],
            [{ mint: unreadable }, HTTP_UNAVAILABLE, 'UNAVAILABLE', '1'],
        ];
        for (const [options, status, code, retryAfter] of cases) {
            const { gateway, upstream } = await setup(options);
            const response = await fetch(`${gateway.url}${UPLOAD}`, { headers: TOKEN_HEADER });
            expect(response.status).toBe(status);
            expect(((await response.json()) as { code: string }).code).toBe(code);
            expect(response.headers.get('retry-after')).toBe(retryAfter);
            expect(upstream.requests).toEqual([]);
        }
    });

    it('keeps the minted token out of error bodies and logs', async () => {
        const { gateway } = await setup({
            handler: (request, response) => {
                response.writeHead(HTTP_FORBIDDEN, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ seen: request.headers.authorization }));
            },
        });
        const response = await fetch(`${gateway.url}${UPLOAD}`, { headers: TOKEN_HEADER });
        const text = await response.text();
        expect(response.status).toBe(HTTP_FORBIDDEN);
        const logged = gateway.logs.everything();
        for (const secret of [MINTED, MINTED_BASIC]) {
            expect(text).not.toContain(secret);
            expect(logged).not.toContain(secret);
        }
    });
});
