import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { csp } from '../src/app-base.js';
import { registerAuthArea } from '../src/areas/auth.js';
import { OAUTH_COOKIE, PENDING_COOKIE, SESSION_COOKIE } from '../src/auth/session.js';
import { registerWebRoot } from '../src/web-root.js';
import { ORG } from './auth.oauth-fixtures.js';
import { forAreas } from './helpers-harness-area.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth } from './helpers-config.js';
import { HTTP_FOUND, HTTP_OK } from './helpers-http.js';
import { oneInstallation, stubIdentityClient } from './helpers-identity.js';

const directive = (header: string, name: string) =>
    header
        .split('; ')
        .find((part) => part.startsWith(`${name} `))
        ?.split(' ')
        .slice(1);

describe('the page Content-Security-Policy', () => {
    // A chosen image's chip thumbnail is a blob: object URL; without it the preview is a broken image.
    it('lets images load from blob: object URLs, and nothing else may', () => {
        for (const dev of [false, true]) {
            const header = csp(dev);
            expect(directive(header, 'img-src')).toEqual([
                "'self'",
                'data:',
                'blob:',
                'https://avatars.githubusercontent.com',
            ]);
            expect(directive(header, 'script-src')).toEqual(["'self'"]);
            expect(directive(header, 'default-src')).toEqual(["'none'"]);
        }
    });

    // The SPA is embedded nowhere; the consent screen in particular must not be framed (clickjacked approval).
    it('lets no page frame the app', () => {
        for (const dev of [false, true]) expect(directive(csp(dev), 'frame-ancestors')).toEqual(["'none'"]);
    });
});

/** The visitor steps the board reports to PostHog: the real app against a fake capture endpoint. */

const { harness } = forAreas([registerAuthArea]);

const TOKEN = 'phc_testtoken';
const VISITOR = '01a2b933-9bd8-7731-8551-1a5531a3fc5a';
const SESSION = '01a2b933-9bf8-7a19-b63f-ab6cb8db9c04';
const SENTINEL = '01a2b933-0000-7000-8000-000000000000';
const DOCUMENT = { 'sec-fetch-dest': 'document' };
const PH_COOKIE = `ph_${TOKEN}_posthog`;
const visitor = (value: unknown = { distinct_id: VISITOR, $sesid: [1, SESSION, 1] }) => ({
    bellows_consent: 'accepted',
    // `inject` URL-encodes the value, as posthog-js does.
    [PH_COOKIE]: typeof value === 'string' ? value : JSON.stringify(value),
});

interface Sent {
    api_key: string;
    event: string;
    distinct_id: string;
    timestamp: string;
    properties: Record<string, unknown>;
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
});

type Answer = (request: IncomingMessage, response: ServerResponse) => void;
const accept: Answer = (_request, response) => void response.end('{}');

async function capture(answer: Answer = accept) {
    const sent: Sent[] = [];
    const paths: string[] = [];
    const server = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        paths.push(request.url ?? '');
        sent.push(JSON.parse(body) as Sent);
        answer(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
    });
    return { sent, paths, host: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function board(host: string, { on = true, installations = oneInstallation(ORG) } = {}) {
    const webRoot = mkdtempSync(join(tmpdir(), 'posthog-web-'));
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Bellows</title>');
    writeFileSync(join(webRoot, 'app.js'), '1');
    const identity = stubIdentityClient();
    identity.installationsAnswer = installations;
    const { app } = await harness({
        config: { auth: githubAuth(), posthog: on ? { token: TOKEN, host } : null },
        auth: memoryAuthStore(),
        identity,
        appSlug: async () => 'stub-app',
    });
    cleanups.push(async () => {
        await app.close();
        rmSync(webRoot, { recursive: true });
    });
    await registerWebRoot(app, webRoot);
    return app;
}

const open = (app: FastifyInstance, url: string, cookies: Record<string, string>, headers: object = DOCUMENT) =>
    app.inject({ method: 'GET', url, cookies, headers: { ...headers } });

/** Sends one more, known event and waits for it, then a moment for events on another connection. */
async function settled(app: FastifyInstance, sent: Sent[]): Promise<Sent[]> {
    await open(app, '/', { ...visitor({ distinct_id: SENTINEL }) });
    await vi.waitFor(() => expect(sent.some((event) => event.distinct_id === SENTINEL)).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    return sent.filter((event) => event.distinct_id !== SENTINEL);
}

async function startSignIn(app: FastifyInstance, cookies: Record<string, string>) {
    const response = await app.inject({ method: 'GET', url: '/api/auth/github?returnTo=/tasks', cookies });
    expect(response.statusCode).toBe(HTTP_FOUND);
    const state = response.cookies.find((cookie) => cookie.name === OAUTH_COOKIE)!.value;
    return app.inject({
        method: 'GET',
        url: `/api/auth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
        cookies: { ...cookies, [OAUTH_COOKIE]: state },
    });
}

describe('the visitor steps reported to PostHog', () => {
    it('reports an opened page with the visitor and session ids and nothing about the request', async () => {
        const { sent, paths, host } = await capture();
        const app = await board(host);
        const response = await open(app, '/tasks/abc?token=private', visitor());
        expect(response.statusCode).toBe(HTTP_OK);

        const events = await settled(app, sent);
        expect(events).toEqual([
            {
                api_key: TOKEN,
                event: 'app_opened',
                distinct_id: VISITOR,
                timestamp: expect.any(String),
                properties: {
                    signed_in: false,
                    $session_id: SESSION,
                    $process_person_profile: false,
                    $geoip_disable: true,
                },
            },
        ]);
        expect(new Set(paths)).toEqual(new Set(['/i/v0/e/']));
    });

    it('says when the page was opened with a session cookie', async () => {
        const { sent, host } = await capture();
        const app = await board(host);
        await open(app, '/', { ...visitor(), [SESSION_COOKIE]: 'anything' });
        const [event] = await settled(app, sent);
        expect(event?.properties.signed_in).toBe(true);
    });

    it('reports only a document the browser navigated to', async () => {
        const { sent, host } = await capture();
        const app = await board(host);
        await open(app, '/app.js', visitor(), { 'sec-fetch-dest': 'script' });
        await open(app, '/missing.js', visitor(), { 'sec-fetch-dest': 'script' });
        await open(app, '/app.js', visitor());
        await open(app, '/api/auth/me', visitor());
        await open(app, '/api/nowhere', visitor());
        await open(app, '/', visitor(), { ...DOCUMENT, 'sec-purpose': 'prefetch' });
        await app.inject({ method: 'HEAD', url: '/', cookies: visitor(), headers: DOCUMENT });
        expect(await settled(app, sent)).toEqual([]);
    });

    it('reports a revalidated page, which answers 304', async () => {
        const { sent, host } = await capture();
        const app = await board(host);
        const { etag } = (await open(app, '/', {})).headers;
        const response = await open(app, '/', visitor(), { ...DOCUMENT, 'if-none-match': etag });
        expect(response.statusCode).toBe(304);
        expect((await settled(app, sent)).map((event) => event.event)).toEqual(['app_opened']);
    });

    it('reports a sign-in that completes in the callback once', async () => {
        const { sent, host } = await capture();
        const app = await board(host);
        const response = await startSignIn(app, visitor());
        expect(response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)?.value).toBeTruthy();
        const events = await settled(app, sent);
        expect(events.map((event) => event.event).sort()).toEqual(['sign_in_completed', 'sign_in_started']);
        expect(JSON.stringify(events)).not.toMatch(/octocat|999999|tasks/i);
    });

    it('reports a sign-in that completes on the selection screen once, and not when it is parked', async () => {
        const { sent, host } = await capture();
        const app = await board(host, {
            installations: [
                { id: '888888', account: 'other-org' },
                { id: ORG, account: 'acme' },
            ],
        });
        const parked = await startSignIn(app, visitor());
        const pending = parked.cookies.find((cookie) => cookie.name === PENDING_COOKIE)!.value;
        const complete = (cookies: Record<string, string>) =>
            app.inject({
                method: 'POST',
                url: '/api/auth/github/complete',
                cookies: { ...visitor(), ...cookies },
                payload: { orgs: [ORG] },
            });
        expect((await complete({})).statusCode).toBeGreaterThanOrEqual(400);
        expect((await settled(app, sent)).map((event) => event.event)).toEqual(['sign_in_started']);

        expect((await complete({ [PENDING_COOKIE]: pending })).statusCode).toBe(HTTP_OK);
        await vi.waitFor(() => expect(sent.filter((event) => event.event === 'sign_in_completed')).toHaveLength(1));
    });

    it('does not report a refused callback as a sign-in', async () => {
        const { sent, host } = await capture();
        const app = await board(host);
        await app.inject({ method: 'GET', url: '/api/auth/github/callback?error=access_denied', cookies: visitor() });
        expect(await settled(app, sent)).toEqual([]);
    });

    it.each<[string, Record<string, string>]>([
        ['no cookies', {}],
        ['no consent', { [PH_COOKIE]: visitor()[PH_COOKIE]! }],
        ['a rejected consent', { ...visitor(), bellows_consent: 'rejected' }],
        ['no PostHog cookie', { bellows_consent: 'accepted' }],
        ['a cookie that is not JSON', visitor('{oops')],
        ['a JSON null', visitor('null')],
        ['no distinct id', visitor({})],
        ['a distinct id that is not a string', visitor({ distinct_id: 7 })],
        ['a distinct id that is an email', visitor({ distinct_id: 'person@example.com' })],
        ['a distinct id that is a login', visitor({ distinct_id: 'octocat' })],
        ['a distinct id that is an account number', visitor({ distinct_id: '157704433' })],
        ['an oversized cookie', visitor({ distinct_id: VISITOR, pad: 'a'.repeat(5000) })],
    ])('sends nothing for %s', async (_name, cookies) => {
        const { sent, host } = await capture();
        const app = await board(host);
        expect((await open(app, '/', cookies)).statusCode).toBe(HTTP_OK);
        expect((await startSignIn(app, cookies)).statusCode).toBe(HTTP_FOUND);
        expect(await settled(app, sent)).toEqual([]);
    });

    it('leaves out a malformed session id and still reports', async () => {
        const { sent, host } = await capture();
        const app = await board(host);
        await open(app, '/', visitor({ distinct_id: VISITOR, $sesid: 'x' }));
        const [event] = await settled(app, sent);
        expect(event?.properties).not.toHaveProperty('$session_id');
    });

    it('sends nothing when no token is configured', async () => {
        const { sent, host } = await capture();
        const off = await board(host, { on: false });
        await open(off, '/', visitor());
        await startSignIn(off, visitor());
        expect(await settled(await board(host), sent)).toEqual([]);
    });

    it.each<[string, Answer]>([
        ['answers 500', (_request, response) => void response.writeHead(500).end()],
        ['never answers', () => {}],
    ])('serves the page and the sign-in when the endpoint %s', async (_name, answer) => {
        const { sent, host } = await capture(answer);
        const app = await board(host);
        expect((await open(app, '/', visitor())).statusCode).toBe(HTTP_OK);
        const response = await startSignIn(app, visitor());
        expect(response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)?.value).toBeTruthy();
        await vi.waitFor(() => expect(sent).toHaveLength(3));
    });

    it('drops events past the in-flight bound instead of queueing them', async () => {
        const { sent, host } = await capture(() => {});
        const app = await board(host);
        for (let i = 0; i < 30; i++) expect((await open(app, '/', visitor())).statusCode).toBe(HTTP_OK);
        await vi.waitFor(() => expect(sent).toHaveLength(20));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(sent).toHaveLength(20);
    });
});
