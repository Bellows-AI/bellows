import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AGENT_TOKEN_PREFIX, isAccessToken, mintAgentToken } from '../src/auth/access-token.js';
import { allowAgentTokenRoute } from '../src/auth/agent-token-routes.js';
import { callerOf, orgOf, type Principal } from '../src/auth/plugin.js';
import { rateKeysOf } from '../src/auth/request-limits.js';
import { registerAuthArea } from '../src/areas/auth.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth } from './helpers-config.js';
import { forAreas } from './helpers-harness-area.js';
import { HTTP_FORBIDDEN, HTTP_OK, HTTP_UNAUTHORIZED, trackApps } from './helpers-http.js';
import { signedIn } from './helpers-identity.js';

const ORG = 'test-org';
const FORBIDDEN = 'AGENT_TOKEN_FORBIDDEN';
const POST_PROBE = '/api/agents/:id/probe';

/** A test-only route under the agent id: what a route plugin does for each route it allows. */
const probeArea = async (app: FastifyInstance) => {
    app.post(POST_PROBE, async (request) => ({ auth: request.auth }));
    app.get(POST_PROBE, async () => ({}));
};

const { buildWithAuth } = forAreas([registerAuthArea, probeArea]);
const track = trackApps();
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const disposers: (() => void)[] = [];
const allow = (method: string, pattern: string) => {
    disposers.push(allowAgentTokenRoute(method, pattern));
};
afterEach(() => {
    for (const off of disposers.splice(0)) off();
});

describe('agent tokens', () => {
    it('mints agt_ tokens of 32 random bytes that isAccessToken does not match', () => {
        const [a, b] = [mintAgentToken(), mintAgentToken()];
        for (const token of [a, b]) {
            expect(token.startsWith(AGENT_TOKEN_PREFIX)).toBe(true);
            expect(token.slice('agt_'.length)).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(isAccessToken(token)).toBe(false);
        }
        expect(a).not.toBe(b);
    });

    it('lets a token reach a registered route for its own agent uuid and nothing else', async () => {
        allow('POST', POST_PROBE);
        const store = memoryAuthStore();
        const [agentA, agentB] = [randomUUID(), randomUUID()];
        const token = store.seedAgentToken(ORG, agentA);
        const server = track(await buildWithAuth(githubAuth(), store, {}));
        const post = (id: string) =>
            server.inject({ method: 'POST', url: `/api/agents/${id}/probe`, payload: {}, headers: bearer(token) });

        const own = await post(agentA);
        expect(own.statusCode).toBe(HTTP_OK);
        expect(own.json().auth).toMatchObject({ kind: 'agent', token: { agentId: agentA, orgId: ORG } });
        for (const other of [agentB, 'triage']) {
            const refused = await post(other);
            expect(refused.statusCode).toBe(HTTP_FORBIDDEN);
            expect(refused.json().code).toBe(FORBIDDEN);
        }
    });

    it('allows exactly the registered method and pattern', async () => {
        allow('POST', POST_PROBE);
        const store = memoryAuthStore();
        const agentId = randomUUID();
        const token = store.seedAgentToken(ORG, agentId);
        const server = track(await buildWithAuth(githubAuth(), store, {}));
        const urls: [string, string][] = [
            ['GET', `/api/agents/${agentId}/probe`],
            ['GET', `/api/agents/${agentId}`],
            ['POST', `/api/agents/${agentId}/tokens`],
        ];
        for (const [method, url] of urls) {
            const response = await server.inject({ method: method as 'GET', url, headers: bearer(token) });
            expect(response.statusCode, `${method} ${url}`).toBe(HTTP_FORBIDDEN);
            expect(response.json().code).toBe(FORBIDDEN);
        }
    });

    it('treats the agt_ bearer as the only credential and never falls through to a cookie', async () => {
        allow('POST', POST_PROBE);
        const store = memoryAuthStore();
        const admin = store.seedMember(ORG, 'admin-cat', 'admin');
        const cookie = await signedIn(store, admin);
        const agentId = randomUUID();
        const valid = store.seedAgentToken(ORG, agentId);
        const revoked = store.seedAgentToken(ORG, agentId, { revoked: true });
        const server = track(await buildWithAuth(githubAuth(), store, {}));

        const off = await server.inject({
            method: 'GET',
            url: '/api/jobs',
            headers: { ...bearer(valid), cookie },
        });
        expect(off.statusCode).toBe(HTTP_FORBIDDEN);
        expect(off.json().code).toBe(FORBIDDEN);

        const dead = await server.inject({
            method: 'POST',
            url: `/api/agents/${agentId}/probe`,
            payload: {},
            headers: { ...bearer(revoked), cookie },
        });
        expect(dead.statusCode).toBe(HTTP_UNAUTHORIZED);
        expect(dead.json().code).toBe('UNAUTHENTICATED');

        const live = await server.inject({
            method: 'POST',
            url: `/api/agents/${agentId}/probe`,
            payload: {},
            headers: { ...bearer(valid), cookie },
        });
        expect(live.statusCode).toBe(HTTP_OK);
        expect(live.json().auth.kind).toBe('agent');
    });

    it('names no caller, scopes to its org and counts under its own rate key', () => {
        const principal: Principal = {
            kind: 'agent',
            token: { orgId: ORG, id: randomUUID(), agentId: randomUUID(), label: 'ci' },
        };
        const request = { auth: principal } as FastifyRequest;
        expect(callerOf(request)).toBeNull();
        expect(orgOf(request)).toBe(ORG);
        expect(rateKeysOf('user', principal, false)).toEqual({
            credential: `agent-token:${principal.token.id}`,
            org: ORG,
        });
    });

    it('refuses to register a pattern outside /api/agents/:id and unregisters on dispose', async () => {
        const message = 'agent token routes must sit under /api/agents/:id';
        for (const pattern of ['/api/jobs', '/api/agents', '/api/agents/:id']) {
            expect(() => allowAgentTokenRoute('POST', pattern), pattern).toThrow(message);
        }
        const store = memoryAuthStore();
        const agentId = randomUUID();
        const token = store.seedAgentToken(ORG, agentId);
        const server = track(await buildWithAuth(githubAuth(), store, {}));
        const post = () =>
            server.inject({ method: 'POST', url: `/api/agents/${agentId}/probe`, payload: {}, headers: bearer(token) });

        const off = allowAgentTokenRoute('POST', POST_PROBE);
        expect((await post()).statusCode).toBe(HTTP_OK);
        off();
        expect((await post()).statusCode).toBe(HTTP_FORBIDDEN);
    });

    it('answers /api/auth/me with 403 for an agt_', async () => {
        const store = memoryAuthStore();
        const token = store.seedAgentToken(ORG, randomUUID());
        const server = track(await buildWithAuth(githubAuth(), store, {}));
        const response = await server.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) });
        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
        expect(response.json().code).toBe(FORBIDDEN);
        expect(response.json()).not.toHaveProperty('user');
    });
});
