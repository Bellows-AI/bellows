import { randomUUID } from 'node:crypto';
import type { AgentTriggerView, AgentTriggerWrite, AgentView } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { createBaseApp } from '../src/app-base.js';
import type { AgentTriggerStore, TriggerRefusal } from '../src/db/agents/agent-trigger-store.js';
import { UUID } from '../src/identifiers.js';
import { agentTriggerRoutes } from '../src/routes/agent-triggers.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { HTTP_BAD_REQUEST, HTTP_CONFLICT, HTTP_CREATED, HTTP_NOT_FOUND, HTTP_OK, trackApps } from './helpers-http.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';

/** Offline: the HTTP contract of the trigger routes against in-memory doubles; the SQL is the database suite's. */
const track = trackApps();
const HTTP_UNAVAILABLE = 503;
const NOW = '2026-12-13T00:00:00.000Z';
const AGENT_ID = randomUUID();

const param = (name: string, untrusted: boolean) => ({ name, type: 'string', required: false, untrusted });

function stubAgents(params: unknown[] = [param('issue', false)], repos = ['acme/web', 'acme/api']) {
    const agent = { id: AGENT_ID, slug: 'triage', repos, repo: repos[0], params } as unknown as AgentView;
    return {
        async getByRef(ref: string) {
            return ref === AGENT_ID || ref === 'triage' ? agent : null;
        },
    } as never;
}

function stubTriggers(options: { createRefusal?: TriggerRefusal } = {}) {
    const rows = new Map<string, AgentTriggerView>();
    const stub = {
        created: [] as { agentId: string; write: AgentTriggerWrite; createdBy: string | null }[],
        async list(agentId: string) {
            return [...rows.values()].filter((r) => r.agentId === agentId);
        },
        async get(agentId: string, id: string) {
            const row = rows.get(id);
            return row?.agentId === agentId ? row : null;
        },
        async create(agentId: string, write: AgentTriggerWrite, createdBy: string | null) {
            stub.created.push({ agentId, write, createdBy });
            if (options.createRefusal) return options.createRefusal;
            const id = randomUUID();
            rows.set(id, { ...write, id, agentId, createdAt: NOW, updatedAt: NOW });
            return { id };
        },
        async update(agentId: string, id: string, write: AgentTriggerWrite) {
            if (!rows.has(id)) return { notFound: true as const };
            rows.set(id, { ...write, id, agentId, createdAt: NOW, updatedAt: NOW });
            return { id };
        },
        async remove(_agentId: string, id: string) {
            return rows.delete(id) ? ('removed' as const) : ('not_found' as const);
        },
    };
    return stub as unknown as AgentTriggerStore & typeof stub;
}

async function boot(parts: { agents?: unknown; agentTriggers?: AgentTriggerStore | undefined } = {}) {
    const auth = memoryAuthStore();
    const admin = auth.seedMember('test-org', 'admin-cat', 'admin');
    const config = testConfig({ auth: githubAuth() });
    const registry = staticRegistry({
        config,
        agents: (parts.agents ?? stubAgents()) as never,
        agentTriggers: parts.agentTriggers,
        telemetry: stubTelemetryClient(),
    });
    const app = await createBaseApp({ config, auth });
    await app.register(agentTriggerRoutes({ orgs: registry }));
    track(app);
    return { app, headers: { cookie: await signedIn(auth, admin) } };
}

const valid = { kind: 'github_comment', on: 'pr', repos: ['acme/web'] };

describe('the agent trigger routes', () => {
    it('creates a trigger with the agent slug as the default command', async () => {
        const { app, headers } = await boot({ agentTriggers: stubTriggers() });
        const created = await app.inject({
            method: 'POST',
            url: '/api/agents/triage/triggers',
            headers,
            payload: valid,
        });
        expect(created.statusCode).toBe(HTTP_CREATED);
        const view = created.json();
        expect(view).toMatchObject({
            command: 'triage',
            minPermission: 'write',
            enabled: true,
            repos: ['acme/web'],
            agentId: AGENT_ID,
        });
        expect(UUID.test(view.id)).toBe(true);
        const list = await app.inject({ method: 'GET', url: '/api/agents/triage/triggers', headers });
        expect(list.statusCode).toBe(HTTP_OK);
        expect(list.json()).toEqual({ triggers: [view] });
    });

    it('refuses bodies with a bad kind, target, repository, command, permission or key', async () => {
        const triggers = stubTriggers();
        const { app, headers } = await boot({ agentTriggers: triggers });
        const broken: Record<string, unknown>[] = [
            { kind: 'linear_comment' },
            { kind: 'slack' },
            { on: 'wiki' },
            { repos: [] },
            { repos: ['web'] },
            { command: 'Bad Command' },
            { minPermission: 'owner' },
            { enabled: 'yes' },
            { extra: 1 },
        ];
        for (const change of broken) {
            const response = await app.inject({
                method: 'POST',
                url: '/api/agents/triage/triggers',
                headers,
                payload: { ...valid, ...change },
            });
            expect(response.statusCode, JSON.stringify(change)).toBe(HTTP_BAD_REQUEST);
            expect(response.json().code).toBe('BAD_AGENT_TRIGGER');
            expect(response.json().error).not.toBe('');
        }
        expect(triggers.created).toEqual([]);
    });

    it('refuses a repository outside the agent repositories', async () => {
        const triggers = stubTriggers();
        const { app, headers } = await boot({
            agents: stubAgents([param('issue', false)], ['acme/web']),
            agentTriggers: triggers,
        });
        const response = await app.inject({
            method: 'POST',
            url: '/api/agents/triage/triggers',
            headers,
            payload: { ...valid, repos: ['acme/api'] },
        });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe('BAD_AGENT_TRIGGER');
        expect(triggers.created).toEqual([]);
    });

    it('refuses a trigger for an agent that declares external text as trusted', async () => {
        const trusted = await boot({ agents: stubAgents([param('body', false)]), agentTriggers: stubTriggers() });
        const refused = await trusted.app.inject({
            method: 'POST',
            url: '/api/agents/triage/triggers',
            headers: trusted.headers,
            payload: valid,
        });
        expect(refused.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(refused.json().code).toBe('BAD_AGENT_TRIGGER');
        expect(refused.json().error).toContain('body');

        const safe = await boot({ agents: stubAgents([param('body', true)]), agentTriggers: stubTriggers() });
        const created = await safe.app.inject({
            method: 'POST',
            url: '/api/agents/triage/triggers',
            headers: safe.headers,
            payload: valid,
        });
        expect(created.statusCode).toBe(HTTP_CREATED);
    });

    it('answers a conflicting trigger with 409 AGENT_TRIGGER_CONFLICT', async () => {
        const triggers = stubTriggers({
            createRefusal: { refused: true, code: 'AGENT_TRIGGER_CONFLICT', message: 'another trigger uses it' },
        });
        const { app, headers } = await boot({ agentTriggers: triggers });
        const response = await app.inject({
            method: 'POST',
            url: '/api/agents/triage/triggers',
            headers,
            payload: valid,
        });
        expect(response.statusCode).toBe(HTTP_CONFLICT);
        expect(response.json().code).toBe('AGENT_TRIGGER_CONFLICT');
    });

    it('replaces and removes a trigger and answers 404 for unknown ids', async () => {
        const { app, headers } = await boot({ agentTriggers: stubTriggers() });
        const created = await app.inject({
            method: 'POST',
            url: '/api/agents/triage/triggers',
            headers,
            payload: valid,
        });
        const id = created.json().id as string;
        const url = `/api/agents/triage/triggers/${id}`;

        const replaced = await app.inject({ method: 'PUT', url, headers, payload: { ...valid, on: 'both' } });
        expect(replaced.statusCode).toBe(HTTP_OK);
        expect(replaced.json()).toMatchObject({ id, on: 'both' });

        const removed = await app.inject({ method: 'DELETE', url, headers });
        expect(removed.statusCode).toBe(HTTP_OK);
        expect(removed.json()).toEqual({ id, removed: true });

        const again = [
            await app.inject({ method: 'PUT', url, headers, payload: valid }),
            await app.inject({ method: 'DELETE', url, headers }),
        ];
        for (const response of again) {
            expect(response.statusCode).toBe(HTTP_NOT_FOUND);
            expect(response.json().code).toBe('UNKNOWN_AGENT_TRIGGER');
        }
        const unknown = await app.inject({ method: 'GET', url: '/api/agents/other/triggers', headers });
        expect(unknown.statusCode).toBe(HTTP_NOT_FOUND);
        expect(unknown.json().code).toBe('UNKNOWN_AGENT');
    });

    it('answers 503 when the organization has no trigger store', async () => {
        const { app, headers } = await boot({});
        const response = await app.inject({ method: 'GET', url: '/api/agents/triage/triggers', headers });
        expect(response.statusCode).toBe(HTTP_UNAVAILABLE);
        expect(response.json().code).toBe('AGENTS_UNAVAILABLE');
    });
});
