import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildConnectionJobsApp } from './harness-settings.js';
import type { DestroyRevokedSecret } from '../src/routes/connections.js';
import { ConnectionRefusedError } from '../src/db/connection-bindings.js';
import type { ConnectionStore, ConnectionView } from '../src/db/connection-store.js';
import type { OrgConnectionAnswer, OrgConnectionStore } from '../src/db/org-connections.js';
import type { JobActionStore } from '../src/db/jobs/job-store-action-types.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry, jobStoreSlice } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';
import {
    HTTP_BAD_REQUEST,
    HTTP_CREATED,
    HTTP_FORBIDDEN,
    HTTP_NOT_FOUND,
    HTTP_NO_CONTENT,
    HTTP_OK,
    HTTP_CONFLICT,
    HTTP_UNAUTHORIZED,
    HTTP_UNAVAILABLE,
    HTTP_UNPROCESSABLE,
    trackApps,
} from './helpers-http.js';

/**
 * Offline: the connection routes' HTTP contract and the task-create selection check, against an in-memory store
 * double. A connection is created by the OAuth authorization flow (routes.integrations.test.ts), never here. The
 * store's SQL is pinned by server/test-db/connection-store.test.ts.
 */

const track = trackApps();

interface Row {
    id: string;
    ownerUserId: string;
}

/** A store double with the real scoping rule: a member sees and disconnects only their own. */
function memoryConnections(revokedGrantId: string | null = null): ConnectionStore & { rows: Row[] } {
    const rows: Row[] = [];
    const view = (row: Row): ConnectionView => ({
        id: row.id,
        provider: 'jira',
        credential: 'oauth_grant',
        ownership: 'personal',
        principal: 'self',
        site: 'example.atlassian.net',
        account: 'agent@example.com',
        access: 'read',
        status: 'active',
        needsReconnect: false,
        createdAt: '2026-10-08T00:00:00.000Z',
    });
    return {
        rows,
        async list(userId) {
            return rows.filter((r) => r.ownerUserId === userId).map(view);
        },
        async candidates(userId, provider) {
            return rows
                .filter((r) => r.ownerUserId === userId && provider === 'jira')
                .map(view)
                .reverse();
        },
        async preview() {
            return { ok: true, bindings: [], requirements: [] };
        },
        async disconnect(id, { userId }) {
            const at = rows.findIndex((r) => r.id === id && r.ownerUserId === userId);
            if (at === -1) return { disconnected: false, revokedGrantId: null };
            rows.splice(at, 1);
            return { disconnected: true, revokedGrantId };
        },
    };
}

const ORG_VIEW: ConnectionView = {
    id: '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a',
    provider: 'jira',
    credential: 'service_account',
    ownership: 'organization',
    principal: 'organization',
    site: 'example.atlassian.net',
    account: 'robot@example.com',
    access: 'write',
    status: 'active',
    needsReconnect: false,
    createdAt: '2026-10-08T00:00:00.000Z',
    createdBy: { login: 'admin-cat', name: null },
};
const ORG_BODY = { provider: 'jira', site: 'example.atlassian.net', email: 'robot@example.com', token: 'tok-secret' };

/** An organization store double: records the calls and answers `next`; it holds the organization connection once created. */
function orgConnectionsDouble() {
    const calls: { method: string; input: unknown }[] = [];
    const held = new Set<string>();
    const double: OrgConnectionStore & { next: OrgConnectionAnswer; calls: typeof calls } = {
        next: { ok: true, view: ORG_VIEW },
        calls,
        async create(input) {
            calls.push({ method: 'create', input });
            if (double.next.ok) held.add(double.next.view.id);
            return double.next;
        },
        async rotate(id, input) {
            calls.push({ method: 'rotate', input: { id, ...input } });
            return double.next;
        },
        async remove(id, actor) {
            calls.push({ method: 'remove', input: { id, ...actor } });
            return held.delete(id);
        },
        async isOrgConnection(id) {
            return held.has(id);
        },
    };
    return double;
}

interface BootOptions {
    /** The grant the double's disconnect reports as revoked (an OAuth connection that was the grant's last). */
    revokedGrantId?: string;
    destroyRevokedSecret?: DestroyRevokedSecret;
}

async function boot(options: BootOptions = {}) {
    const auth = memoryAuthStore();
    const admin = auth.seedMember('test-org', 'admin-cat', 'admin');
    const member = auth.seedMember('test-org', 'octocat');
    const other = auth.seedMember('test-org', 'hubot');
    const connections = memoryConnections(options.revokedGrantId ?? null);
    const created: { connections: string[] | undefined }[] = [];
    const jobs = jobStoreSlice<JobActionStore>({
        // The store resolves and authorizes; the double refuses what no row of this fake grants `by`.
        async create(_command: string, by: string | null, target: { connectionIds?: string[] }) {
            for (const id of target.connectionIds ?? []) {
                const row = connections.rows.find((r) => r.id === id);
                if (!row || row.ownerUserId !== by) throw new ConnectionRefusedError('not-authorized');
            }
            created.push({ connections: target.connectionIds });
            return { id: crypto.randomUUID() };
        },
    });
    const config = testConfig({ auth: githubAuth() });
    const orgConnections = orgConnectionsDouble();
    const registry = staticRegistry({
        config,
        repos: staticRepoSource([{ owner: 'Bellows-AI', name: 'bellows.ai' }]),
        telemetry: stubTelemetryClient(),
        connections,
        jobs,
    });
    const orgs = {
        ...registry,
        for: async (orgId: string) => {
            const runtime = await registry.for(orgId);
            return runtime ? { ...runtime, orgConnections } : runtime;
        },
    };
    const app = await buildConnectionJobsApp({
        config,
        orgs,
        auth,
        ...(options.destroyRevokedSecret ? { destroyRevokedSecret: options.destroyRevokedSecret } : {}),
    });
    track(app);
    const cookie = {
        admin: await signedIn(auth, admin),
        member: await signedIn(auth, member),
        other: await signedIn(auth, other),
    };
    /** A connection of `who`, as the OAuth flow would have left it. */
    const seed = (who: 'admin' | 'member' | 'other'): string => {
        const ownerUserId = { admin: admin.user.id, member: member.user.id, other: other.user.id }[who];
        const id = crypto.randomUUID();
        connections.rows.push({ id, ownerUserId });
        return id;
    };
    return { instance: app, connections, created, cookie, seed, orgConnections };
}

/** An AUTH_MODE=none board: no cookie, the seeded local user is an admin of the local organization. */
async function bootLocal() {
    const auth = memoryAuthStore();
    const local = auth.seedLocalUser('default');
    const config = testConfig();
    const orgConnections = orgConnectionsDouble();
    const registry = staticRegistry({ config, connections: memoryConnections() });
    const orgs = {
        ...registry,
        for: async (orgId: string) => {
            const runtime = await registry.for(orgId);
            return runtime ? { ...runtime, orgConnections } : runtime;
        },
    };
    const app = await buildConnectionJobsApp({ config, orgs, auth });
    track(app);
    return { instance: app, orgConnections, local };
}

describe('connection routes', () => {
    it('an admin creates the organization connection; a member and a bad body are refused', async () => {
        const { instance, cookie, orgConnections } = await boot();
        const post = (who: 'admin' | 'member', payload: unknown) =>
            instance.inject({
                method: 'POST',
                url: '/api/connections/organization',
                headers: { cookie: cookie[who] },
                payload: payload as Record<string, unknown>,
            });
        const created = await post('admin', ORG_BODY);
        expect(created.statusCode).toBe(HTTP_CREATED);
        expect(created.json()).toEqual({ connection: ORG_VIEW });
        expect(created.body).not.toContain('tok-secret');
        expect((await post('member', ORG_BODY)).json().code).toBe('FORBIDDEN');
        const { token: _token, ...noToken } = ORG_BODY;
        const missing = await post('admin', noToken);
        expect(missing.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(missing.json().code).toBe('BAD_BODY');
        const refusals: [OrgConnectionAnswer, number, string][] = [
            [{ ok: false, reason: 'token-rejected' }, HTTP_UNPROCESSABLE, 'JIRA_TOKEN_REJECTED'],
            [{ ok: false, reason: 'site-unknown' }, HTTP_UNPROCESSABLE, 'JIRA_SITE_UNKNOWN'],
            [{ ok: false, reason: 'exists' }, HTTP_CONFLICT, 'ORG_CONNECTION_EXISTS'],
            [{ ok: false, reason: 'unavailable' }, HTTP_UNAVAILABLE, 'PROVIDER_UNAVAILABLE'],
        ];
        for (const [answer, status, code] of refusals) {
            orgConnections.next = answer;
            const res = await post('admin', ORG_BODY);
            expect([res.statusCode, res.json().code]).toEqual([status, code]);
            expect(res.body).not.toContain('tok-secret');
        }
        expect(orgConnections.calls.filter((c) => c.method === 'create')).toHaveLength(5);
    });

    it('an admin rotates and removes the organization connection; a member may not remove it', async () => {
        const { instance, cookie, orgConnections } = await boot();
        await instance.inject({
            method: 'POST',
            url: '/api/connections/organization',
            headers: { cookie: cookie.admin },
            payload: ORG_BODY,
        });
        const url = `/api/connections/organization/${ORG_VIEW.id}`;
        const put = await instance.inject({
            method: 'PUT',
            url,
            headers: { cookie: cookie.admin },
            payload: { email: 'robot@example.com', token: 'new-secret' },
        });
        expect(put.statusCode).toBe(HTTP_OK);
        expect(put.json()).toEqual({ connection: ORG_VIEW });
        expect(put.body).not.toContain('new-secret');
        const asMember = await instance.inject({
            method: 'DELETE',
            url: `/api/connections/${ORG_VIEW.id}`,
            headers: { cookie: cookie.member },
        });
        expect(asMember.statusCode).toBe(HTTP_FORBIDDEN);
        expect(asMember.json()).toMatchObject({
            code: 'FORBIDDEN',
            error: 'Only an admin removes an organization connection',
        });
        const asAdmin = await instance.inject({
            method: 'DELETE',
            url: `/api/connections/${ORG_VIEW.id}`,
            headers: { cookie: cookie.admin },
        });
        expect(asAdmin.statusCode).toBe(HTTP_NO_CONTENT);
        expect(orgConnections.calls.map((c) => c.method)).toEqual(['create', 'rotate', 'remove']);
    });

    it('the local caller of an AUTH_MODE=none board creates the organization connection', async () => {
        const { instance, orgConnections, local } = await bootLocal();
        const res = await instance.inject({ method: 'POST', url: '/api/connections/organization', payload: ORG_BODY });
        expect(res.statusCode).toBe(HTTP_CREATED);
        expect(orgConnections.calls[0]?.input).toMatchObject({ actorUserId: local.user.id });
    });

    it('need a session', async () => {
        const { instance } = await boot();
        expect((await instance.inject({ method: 'GET', url: '/api/connections' })).statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('has no create route: a connection is made by the OAuth flow', async () => {
        const { instance, cookie, connections } = await boot();
        const res = await instance.inject({
            method: 'POST',
            url: '/api/connections',
            headers: { cookie: cookie.member },
            payload: { site: 'example.atlassian.net', email: 'agent@example.com', apiToken: 'x' },
        });
        expect(res.statusCode).toBe(HTTP_NOT_FOUND);
        expect(connections.rows).toHaveLength(0);
    });

    it('lists the caller own OAuth connections, with ownership and credential and no token', async () => {
        const { instance, cookie, seed } = await boot();
        seed('member');
        seed('other');
        const list = await instance.inject({
            method: 'GET',
            url: '/api/connections',
            headers: { cookie: cookie.member },
        });
        expect(list.statusCode).toBe(HTTP_OK);
        const rows = list.json().connections as Record<string, unknown>[];
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            provider: 'jira',
            credential: 'oauth_grant',
            ownership: 'personal',
            principal: 'self',
            account: 'agent@example.com',
            status: 'active',
        });
        expect(Object.keys(rows[0]!).join()).not.toMatch(/token|secret/i);
    });

    it("hides another member's connection from delete, an admin included", async () => {
        const { instance, cookie, connections, seed } = await boot();
        const id = seed('member');
        for (const who of ['other', 'admin'] as const) {
            const res = await instance.inject({
                method: 'DELETE',
                url: `/api/connections/${id}`,
                headers: { cookie: cookie[who] },
            });
            expect(res.statusCode).toBe(HTTP_NOT_FOUND);
        }
        expect(connections.rows).toHaveLength(1);
        const mine = await instance.inject({
            method: 'DELETE',
            url: `/api/connections/${id}`,
            headers: { cookie: cookie.member },
        });
        expect(mine.statusCode).toBe(HTTP_NO_CONTENT);
        expect(mine.body).toBe('');
        expect(connections.rows).toHaveLength(0);
    });

    describe('a disconnect that revoked a grant destroys its secret after the commit', () => {
        const GRANT = '3c1b6f0e-6d0f-4d77-9b0a-6c8d0f5f7a11';
        const del = async (options: BootOptions) => {
            const { instance, cookie, seed } = await boot(options);
            const id = seed('member');
            return instance.inject({
                method: 'DELETE',
                url: `/api/connections/${id}`,
                headers: { cookie: cookie.member },
            });
        };

        it('calls destroyRevokedSecret once with the org and the revoked grant', async () => {
            const calls: [string, string][] = [];
            const res = await del({
                revokedGrantId: GRANT,
                destroyRevokedSecret: async (orgId, grantId) => {
                    calls.push([orgId, grantId]);
                    return { ok: true };
                },
            });
            expect(res.statusCode).toBe(HTTP_NO_CONTENT);
            expect(calls).toEqual([['test-org', GRANT]]);
        });

        it('does not call it when the disconnect revoked no grant', async () => {
            const calls: string[] = [];
            const res = await del({
                destroyRevokedSecret: async (_orgId, grantId) => {
                    calls.push(grantId);
                    return { ok: true };
                },
            });
            expect(res.statusCode).toBe(HTTP_NO_CONTENT);
            expect(calls).toEqual([]);
        });

        it('still answers 204 when the destroy throws or reports a refusal', async () => {
            expect(
                (
                    await del({
                        revokedGrantId: GRANT,
                        destroyRevokedSecret: async () => {
                            throw new Error('boom');
                        },
                    })
                ).statusCode
            ).toBe(HTTP_NO_CONTENT);
            expect(
                (
                    await del({
                        revokedGrantId: GRANT,
                        destroyRevokedSecret: async () => ({ ok: false, reason: 'pending' }),
                    })
                ).statusCode
            ).toBe(HTTP_NO_CONTENT);
        });
    });
});

describe('selecting connections for a task', () => {
    const create = (instance: FastifyInstance, cookie: string, connections?: unknown) =>
        instance.inject({
            method: 'POST',
            url: '/api/jobs',
            headers: { cookie },
            payload: {
                repo: 'Bellows-AI/bellows.ai',
                command: 'look at ABC-1',
                ...(connections === undefined ? {} : { connections }),
            },
        });

    it('hands the store the named connection ids', async () => {
        const { instance, cookie, created, seed } = await boot();
        const id = seed('member');
        const res = await create(instance, cookie.member, [id]);
        expect(res.statusCode).toBe(HTTP_CREATED);
        expect(created).toEqual([{ connections: [id] }]);
    });

    it("answers the store's refusal of another member's or an unknown connection as 403, creating nothing", async () => {
        const { instance, cookie, created, seed } = await boot();
        const id = seed('member');
        for (const named of [id, crypto.randomUUID()]) {
            const res = await create(instance, cookie.other, [named]);
            expect(res.statusCode).toBe(HTTP_FORBIDDEN);
            expect(res.json()).toMatchObject({ code: 'CONNECTION_NOT_AUTHORIZED' });
        }
        expect(created).toEqual([]);
    });

    it('refuses a malformed id', async () => {
        const { instance, cookie } = await boot();
        const bad = await create(instance, cookie.other, ['not-a-uuid']);
        expect(bad.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(bad.json()).toMatchObject({ code: 'BAD_CONNECTION' });
    });

    it('creates a task with no connections when none is named: the store, not the route, picks a default', async () => {
        const { instance, cookie, created } = await boot();
        expect((await create(instance, cookie.member)).statusCode).toBe(HTTP_CREATED);
        expect(created).toEqual([{ connections: [] }]);
    });
});
