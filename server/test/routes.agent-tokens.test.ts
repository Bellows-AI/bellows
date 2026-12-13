import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AgentView } from '@factory-ai/core/contract';
import { registerAuthArea } from '../src/areas/auth.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth } from './helpers-config.js';
import { forAreas } from './helpers-harness-area.js';
import {
    HTTP_BAD_REQUEST,
    HTTP_CREATED,
    HTTP_FORBIDDEN,
    HTTP_NOT_FOUND,
    HTTP_OK,
    HTTP_SERVICE_UNAVAILABLE,
    trackApps,
} from './helpers-http.js';
import { signedIn } from './helpers-identity.js';

/** Offline: the HTTP contract of the agent token routes against the in-memory auth store. */

const ORG = 'test-org';
const DAY_MS = 86_400_000;
const { buildWithAuth } = forAreas([registerAuthArea]);
const track = trackApps();

/** Only `getByRef`: the same view for the agent's uuid and its slug, nothing for any other ref. */
const stubAgents = (id: string, slug = 'triage') => ({
    async getByRef(ref: string) {
        return ref === id || ref === slug ? ({ id, slug } as AgentView) : null;
    },
});

async function setup(withAgents = true) {
    const store = memoryAuthStore();
    const agentId = randomUUID();
    const admin = store.seedMember(ORG, 'admin-cat', 'admin');
    const member = store.seedMember(ORG, 'plain-cat', 'member');
    const server = track(
        await buildWithAuth(githubAuth(), store, withAgents ? { agents: stubAgents(agentId) as never } : {})
    );
    return {
        store,
        agentId,
        server,
        adminCookie: await signedIn(store, admin),
        memberCookie: await signedIn(store, member),
    };
}

describe('agent token routes', () => {
    it('issues a token bound to the agent uuid and stores only its hash', async () => {
        const { store, agentId, server, adminCookie } = await setup();
        const headers = { cookie: adminCookie };

        const first = await server.inject({ method: 'POST', url: '/api/agents/triage/tokens', payload: {}, headers });
        expect(first.statusCode).toBe(HTTP_CREATED);
        const firstBody = first.json();
        expect(firstBody).toMatchObject({ agentId, label: 'agent token', expiresAt: null });
        expect(firstBody.token.startsWith('agt_')).toBe(true);
        expect(Object.keys(firstBody).sort()).toEqual(['agentId', 'createdAt', 'expiresAt', 'id', 'label', 'token']);

        const expiresAt = new Date(Date.now() + 30 * DAY_MS).toISOString();
        const second = await server.inject({
            method: 'POST',
            url: `/api/agents/${agentId}/tokens`,
            payload: { label: 'ci', expiresAt },
            headers,
        });
        expect(second.statusCode).toBe(HTTP_CREATED);
        expect(second.json()).toMatchObject({ agentId, label: 'ci', expiresAt });

        const rows = store.agentTokens();
        expect(rows).toHaveLength(2);
        expect(rows[0]!.hashHex).toBe(createHash('sha256').update(firstBody.token).digest('hex'));
        expect(JSON.stringify(rows)).not.toContain(firstBody.token);
        expect(rows.every((r) => r.agentId === agentId)).toBe(true);
    });

    it('lists token views without the token or its hash', async () => {
        const { store, agentId, server, adminCookie } = await setup();
        store.seedAgentToken(ORG, agentId, { label: 'live' });
        store.seedAgentToken(ORG, agentId, { label: 'dead', revoked: true });
        store.seedAgentToken(ORG, randomUUID(), { label: 'foreign' });

        const response = await server.inject({
            method: 'GET',
            url: `/api/agents/${agentId}/tokens`,
            headers: { cookie: adminCookie },
        });
        expect(response.statusCode).toBe(HTTP_OK);
        const { tokens } = response.json();
        expect(tokens.map((t: { label: string }) => t.label)).toEqual(['live', 'dead']);
        for (const view of tokens) {
            expect(Object.keys(view).sort()).toEqual([
                'agentId',
                'createdAt',
                'createdBy',
                'expiresAt',
                'id',
                'label',
                'lastUsedAt',
                'revokedAt',
            ]);
        }
        expect(tokens[1].revokedAt).not.toBeNull();
        expect(response.body).not.toContain('agt_');
    });

    it('revokes a live token and answers 404 for an unknown, revoked or foreign one', async () => {
        const { store, agentId, server, adminCookie } = await setup();
        store.seedAgentToken(ORG, agentId);
        store.seedAgentToken(ORG, agentId, { revoked: true });
        store.seedAgentToken(ORG, randomUUID());
        const [live, dead, foreign] = store.agentTokens().map((t) => t.id);
        const revoke = (tokenId: string) =>
            server.inject({
                method: 'POST',
                url: `/api/agents/${agentId}/tokens/${tokenId}/revoke`,
                payload: {},
                headers: { cookie: adminCookie },
            });

        const ok = await revoke(live!);
        expect(ok.statusCode).toBe(HTTP_OK);
        expect(ok.json()).toEqual({ id: live, revoked: true });
        for (const id of [randomUUID(), dead!, foreign!]) {
            const refused = await revoke(id);
            expect(refused.statusCode).toBe(HTTP_NOT_FOUND);
            expect(refused.json().code).toBe('NOT_FOUND');
        }
    });

    it('refuses a bad label, a bad expiry, an unknown agent and a malformed id', async () => {
        const { agentId, server, adminCookie } = await setup();
        const post = (url: string, payload: object) =>
            server.inject({ method: 'POST', url, payload, headers: { cookie: adminCookie } });
        const url = `/api/agents/${agentId}/tokens`;

        const label = await post(url, { label: 'x'.repeat(200) });
        expect([label.statusCode, label.json().code]).toEqual([HTTP_BAD_REQUEST, 'BAD_LABEL']);
        for (const expiresAt of [
            new Date(Date.now() - 1000).toISOString(),
            new Date(Date.now() + 400 * DAY_MS).toISOString(),
            5,
        ]) {
            const response = await post(url, { expiresAt });
            expect([response.statusCode, response.json().code], String(expiresAt)).toEqual([
                HTTP_BAD_REQUEST,
                'BAD_TOKEN_EXPIRY',
            ]);
        }
        const unknown = await post('/api/agents/no-such-agent/tokens', {});
        expect([unknown.statusCode, unknown.json().code]).toEqual([HTTP_NOT_FOUND, 'UNKNOWN_AGENT']);
        const malformed = await post('/api/agents/Not_A_Ref/tokens', {});
        expect([malformed.statusCode, malformed.json().code]).toEqual([HTTP_BAD_REQUEST, 'BAD_ID']);
    });

    it('refuses a member and an agt_ and answers 503 without an agent store', async () => {
        const { store, agentId, server, memberCookie } = await setup();
        const agentToken = store.seedAgentToken(ORG, agentId);
        const calls = [
            { method: 'POST', url: `/api/agents/${agentId}/tokens`, payload: {} },
            { method: 'GET', url: `/api/agents/${agentId}/tokens` },
            { method: 'POST', url: `/api/agents/${agentId}/tokens/${randomUUID()}/revoke`, payload: {} },
        ] as const;
        for (const call of calls) {
            const asMember = await server.inject({ ...call, headers: { cookie: memberCookie } });
            expect(asMember.statusCode, `member ${call.url}`).toBe(HTTP_FORBIDDEN);
            const asAgent = await server.inject({ ...call, headers: { authorization: `Bearer ${agentToken}` } });
            expect(asAgent.statusCode, `agt_ ${call.url}`).toBe(HTTP_FORBIDDEN);
            expect(asAgent.json().code).toBe('AGENT_TOKEN_FORBIDDEN');
        }

        const bare = await setup(false);
        const storeless = await bare.server.inject({
            method: 'POST',
            url: `/api/agents/${bare.agentId}/tokens`,
            payload: {},
            headers: { cookie: bare.adminCookie },
        });
        expect([storeless.statusCode, storeless.json().code]).toEqual([HTTP_SERVICE_UNAVAILABLE, 'AGENTS_UNAVAILABLE']);
    });
});
