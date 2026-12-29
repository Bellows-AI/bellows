import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GATEWAY_ROUTES } from '../src/gateway/gateway-routes.js';
import type { GatewayRouteDeps } from '../src/gateway/gateway-route.js';
import type { GatewayGithubMint } from '../src/gateway/github-mint.js';
import { githubRoute } from '../src/gateway/routes/github.js';
import {
    attemptsFor,
    GATEWAY_TEST_ATTEMPT,
    GATEWAY_TEST_TOKEN,
    type GatewayHarness,
    startGatewayApp,
    startUpstream,
    type TestUpstream,
} from './helpers-gateway.js';

const INSTALLATION_TOKEN = 'ghs_test_installation_token';
const ATTEMPT = { ...GATEWAY_TEST_ATTEMPT, repo: 'acme/widgets', rootRepo: 'acme/widgets' };
const TOKEN_HEADER = { 'x-factory-gateway-token': GATEWAY_TEST_TOKEN };
const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const HTTP_UNPROCESSABLE = 422;

const mintOf = () =>
    vi.fn(async () => ({
        token: INSTALLATION_TOKEN,
        expiresAt: '2099-01-01T00:00:00Z',
        permissions: {},
        repositories: ['acme/widgets'],
    }));

const opened: { close(): Promise<void> }[] = [];
const track = <T extends { close(): Promise<void> }>(thing: T): T => {
    opened.push(thing);
    return thing;
};
afterEach(async () => {
    await Promise.all(opened.splice(0).map((thing) => thing.close()));
});

async function setup(
    options: {
        attempt?: Omit<typeof ATTEMPT, 'repo'> & { repo: string | null };
        mint?: GatewayGithubMint;
        handler?: Parameters<typeof startUpstream>[0];
        noGithub?: boolean;
    } = {}
): Promise<{ gateway: GatewayHarness; upstream: TestUpstream; mint: GatewayGithubMint }> {
    const upstream = track(await startUpstream(options.handler ?? ((_req, res) => void res.end('{}'))));
    const mint = options.mint ?? mintOf();
    const gateway = track(
        await startGatewayApp({
            routes: [githubRoute],
            attemptOfGatewayToken: attemptsFor({ [GATEWAY_TEST_TOKEN]: options.attempt ?? ATTEMPT }),
            routeDeps: options.noGithub
                ? {}
                : { github: { gitBaseUrl: 'http://127.0.0.1:9', apiBaseUrl: upstream.url, mint } },
        })
    );
    return { gateway, upstream, mint };
}

const call = (gateway: GatewayHarness, path: string, init: RequestInit = {}) =>
    fetch(`${gateway.url}/github${path}`, { ...init, headers: { ...TOKEN_HEADER, ...init.headers } });

function rawGet(gateway: GatewayHarness, path: string): Promise<number> {
    const { port } = new URL(gateway.url);
    return new Promise((resolve, reject) => {
        const req = request(
            { host: '127.0.0.1', port, method: 'GET', path: `/github${path}`, headers: TOKEN_HEADER },
            (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode ?? 0));
            }
        );
        req.on('error', reject);
        req.end();
    });
}

const codeOf = async (response: Response) => ((await response.json()) as { code?: string }).code;

const READ_ONLY = [
    ['replay', { ...ATTEMPT, isReplay: true }],
    ['review', { ...ATTEMPT, review: true }],
    ['read-only run', { ...ATTEMPT, readOnlyRun: true }],
] as const;

describe('gateway github route', () => {
    it('sends an in-scope REST call to the API with the installation token', async () => {
        const { gateway, upstream } = await setup();
        const response = await call(gateway, '/api/v3/repos/ACME/Widgets/pulls?state=open');
        expect(response.status).toBe(HTTP_OK);
        expect(upstream.requests).toHaveLength(1);
        expect(upstream.requests[0]?.method).toBe('GET');
        expect(upstream.requests[0]?.url).toBe('/repos/ACME/Widgets/pulls?state=open');
        expect(upstream.requests[0]?.headers.authorization).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    });

    it('lets an ordinary task write', async () => {
        const { gateway, upstream } = await setup();
        const response = await call(gateway, '/api/v3/repos/acme/widgets/pulls', { method: 'POST', body: '{}' });
        expect(response.status).toBe(HTTP_OK);
        expect(upstream.requests[0]?.method).toBe('POST');
    });

    it.each(READ_ONLY)('refuses every write of a %s and never asks for a token', async (_name, attempt) => {
        const { gateway, upstream, mint } = await setup({ attempt });
        for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
            const response = await call(gateway, '/api/v3/repos/acme/widgets/pulls', { method, body: '{}' });
            expect(response.status).toBe(HTTP_FORBIDDEN);
            expect(await codeOf(response)).toBe('FORBIDDEN');
        }
        expect(upstream.requests).toEqual([]);
        expect(mint).not.toHaveBeenCalled();
    });

    it.each(READ_ONLY)(
        'refuses GraphQL to a %s, however the path is spelled, and never asks for a token',
        async (_name, attempt) => {
            const { gateway, upstream, mint } = await setup({ attempt });
            const body = '{"query":"{ viewer { login } }"}';
            const canonical = await call(gateway, '/api/graphql', { method: 'POST', body });
            expect(canonical.status).toBe(HTTP_FORBIDDEN);
            expect(await codeOf(canonical)).toBe('FORBIDDEN');
            for (const path of ['/api/graphql', '/api/graphql/', '/api/%67raphql', '/api/v3/graphql']) {
                for (const init of [{ method: 'GET' }, { method: 'POST', body }]) {
                    expect((await call(gateway, path, init)).status, `${init.method} ${path}`).toBe(HTTP_FORBIDDEN);
                }
            }
            expect(upstream.requests).toEqual([]);
            expect(mint).not.toHaveBeenCalled();
        }
    );

    it.each(READ_ONLY)('serves a REST read to a %s', async (_name, attempt) => {
        const { gateway, upstream } = await setup({ attempt });
        for (const method of ['GET', 'HEAD']) {
            const response = await call(gateway, '/api/v3/repos/acme/widgets/pulls', { method });
            expect(response.status, method).toBe(HTTP_OK);
        }
        expect(upstream.requests.map((r) => r.method)).toEqual(['GET', 'HEAD']);
        for (const seen of upstream.requests) expect(seen.headers.authorization).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    });

    it('serves GraphQL and the meta probe', async () => {
        const { gateway, upstream } = await setup();
        const body = '{"query":"{viewer{login}}"}';
        const graphql = await call(gateway, '/api/graphql', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
        });
        const meta = await call(gateway, '/api/v3/meta');
        expect(graphql.status).toBe(HTTP_OK);
        expect(meta.status).toBe(HTTP_OK);
        expect(upstream.requests.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /graphql', 'GET /meta']);
        expect(upstream.requests[0]?.body).toBe(body);
        for (const seen of upstream.requests) expect(seen.headers.authorization).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    });

    it('refuses another repository with 403 and never asks for a token', async () => {
        const { gateway, upstream, mint } = await setup();
        const answers = [
            await call(gateway, '/api/v3/repos/acme/other/pulls'),
            await call(gateway, '/api/v3/repos/acme/widgets-extra/pulls'),
            await call(gateway, '/api/v3/repos/acme/other/issues/1', { method: 'PATCH', body: '{}' }),
        ];
        for (const answer of answers) {
            expect(answer.status).toBe(HTTP_FORBIDDEN);
            expect(await codeOf(answer)).toBe('REPO_NOT_ALLOWED');
        }
        expect(upstream.requests).toHaveLength(0);
        expect(mint).not.toHaveBeenCalled();
    });

    it('refuses a path outside the repository and the probe', async () => {
        const { gateway, upstream, mint } = await setup();
        const paths = [
            '/api/v3/user',
            '/api/v3/search/issues?q=x',
            '/api/v3/repositories/1',
            '/api/v3/orgs/acme/repos',
            '/api/v3/repos/acme',
            '/api/other',
        ];
        for (const path of paths) {
            const answer = await call(gateway, path);
            expect(answer.status, path).toBe(HTTP_FORBIDDEN);
            expect(await codeOf(answer), path).toBe('PATH_NOT_ALLOWED');
        }
        const post = await call(gateway, '/api/v3/meta', { method: 'POST', body: '{}' });
        expect(post.status).toBe(HTTP_FORBIDDEN);
        expect(await codeOf(post)).toBe('PATH_NOT_ALLOWED');
        const getGraphql = await call(gateway, '/api/graphql');
        expect(getGraphql.status).toBe(HTTP_FORBIDDEN);
        expect(await codeOf(getGraphql)).toBe('PATH_NOT_ALLOWED');
        expect(await rawGet(gateway, '/api/v3/repos/acme/widgets/%2e%2e/%2e%2e/other/x')).toBe(HTTP_FORBIDDEN);
        expect(upstream.requests).toHaveLength(0);
        expect(mint).not.toHaveBeenCalled();
    });

    it('refuses a task with no repository or off its thread root', async () => {
        const none = await setup({ attempt: { ...ATTEMPT, repo: null } });
        const noRepo = await call(none.gateway, '/api/v3/repos/acme/widgets/pulls');
        expect(noRepo.status).toBe(HTTP_FORBIDDEN);
        expect(await codeOf(noRepo)).toBe('NO_REPO');
        expect(none.mint).not.toHaveBeenCalled();
        const off = await setup({ attempt: { ...ATTEMPT, rootRepo: 'acme/other' } });
        const offRoot = await call(off.gateway, '/api/v3/repos/acme/widgets/pulls');
        expect(offRoot.status).toBe(HTTP_FORBIDDEN);
        expect(await codeOf(offRoot)).toBe('REPO_NOT_ALLOWED');
        expect(off.mint).not.toHaveBeenCalled();
    });

    it('defaults the API base to api.github.com', async () => {
        const answer = await githubRoute.resolve(
            {
                method: 'GET',
                path: '/api/v3/repos/acme/widgets/pulls',
                query: 'state=open',
                headers: {},
                gatewayToken: GATEWAY_TEST_TOKEN,
            },
            ATTEMPT,
            {
                sql: {},
                secrets: {},
                log: {},
                github: { gitBaseUrl: 'http://127.0.0.1:9', mint: mintOf() },
            } as unknown as GatewayRouteDeps
        );
        if ('refused' in answer) throw new Error('the route refused');
        expect(answer.url.origin).toBe('https://api.github.com');
        expect(answer.url.pathname).toBe('/repos/acme/widgets/pulls');
        expect(answer.url.search).toBe('?state=open');
    });

    it('is registered once on the gateway', () => {
        expect(GATEWAY_ROUTES.filter((route) => route.id === 'github')).toHaveLength(1);
    });

    it('answers 409 without an installation and 503 when the token cannot be read', async () => {
        const path = '/api/v3/repos/acme/widgets/pulls';
        const absent = await setup({ noGithub: true });
        const none = await setup({ mint: vi.fn(async () => null) });
        const broken = await setup({
            mint: vi.fn(async () => {
                throw new Error('db down');
            }),
        });
        const first = await call(absent.gateway, path);
        const second = await call(none.gateway, path);
        const third = await call(broken.gateway, path);
        expect(first.status).toBe(HTTP_CONFLICT);
        expect(await codeOf(first)).toBe('GITHUB_UNAVAILABLE');
        expect(second.status).toBe(HTTP_CONFLICT);
        expect(await codeOf(second)).toBe('GITHUB_UNAVAILABLE');
        expect(third.status).toBe(HTTP_UNAVAILABLE);
        for (const { upstream } of [absent, none, broken]) expect(upstream.requests).toHaveLength(0);
    });

    it('never shows the installation token to the client or the log', async () => {
        const { gateway } = await setup({
            handler: (_req, res) => {
                res.writeHead(HTTP_UNPROCESSABLE, { 'content-type': 'application/json' });
                res.end(`{"message":"bad credentials ${INSTALLATION_TOKEN}"}`);
            },
        });
        const response = await call(gateway, '/api/v3/repos/acme/widgets/issues', { method: 'POST', body: '{}' });
        expect(response.status).toBe(HTTP_UNPROCESSABLE);
        expect(await response.text()).not.toContain(INSTALLATION_TOKEN);
        expect(gateway.logs.everything()).not.toContain(INSTALLATION_TOKEN);
    });
});
