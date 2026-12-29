import { randomUUID } from 'node:crypto';
import { AGENT_SLUG, type AgentView, type AgentWrite, ERROR_CODES } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { createBaseApp } from '../src/app-base.js';
import type { AppConfig } from '../src/config.js';
import type { AgentDelegation } from '../src/db/agents/agent-bot.js';
import type { AgentRefusal, AgentStore } from '../src/db/agents/agent-store.js';
import type { WorkflowRecord, WorkflowStore } from '../src/db/workflows/workflow-store.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { UUID } from '../src/identifiers.js';
import type { OrgRuntime } from '../src/orgs.js';
import { agentConnectionRoutes } from '../src/routes/agent-connections.js';
import { agentRoutes } from '../src/routes/agents.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { memoryEnvVarStore } from './helpers-env-var-store.js';
import {
    HTTP_BAD_REQUEST,
    HTTP_CONFLICT,
    HTTP_CREATED,
    HTTP_FORBIDDEN,
    HTTP_NOT_FOUND,
    HTTP_OK,
    HTTP_SERVICE_UNAVAILABLE,
    HTTP_UNPROCESSABLE,
    trackApps,
} from './helpers-http.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';

/**
 * Offline: the HTTP contract of the agent routes against in-memory store doubles. The store's own SQL is covered by
 * the database suite; these tests pin the codes, the role gate and that a write runs the launch validation.
 */

const track = trackApps();

const WF_ID = '99999999-9999-4999-8999-999999999999';
const UNKNOWN_WF_ID = '88888888-8888-4888-8888-888888888888';
const UNKNOWN_UUID = '77777777-7777-4777-8777-777777777777';
const NOW = '2026-12-13T00:00:00.000Z';

const validBody = {
    slug: 'triage',
    name: 'Triage',
    promptTemplate: 'Look at {{param.issue}}',
    params: [{ name: 'issue', type: 'string' }],
    repos: ['acme/web'],
    repo: 'acme/web',
    executor: 'default',
};

const storedWrite: AgentWrite = {
    slug: 'triage',
    name: 'Triage',
    description: '',
    promptTemplate: 'Look at {{param.issue}}',
    params: [{ name: 'issue', type: 'string', required: true, untrusted: false }],
    workflowId: null,
    paramMap: null,
    repos: ['acme/web'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'default',
    skills: [],
    model: null,
};

const viewOf = (id: string, w: AgentWrite, enabled: boolean, createdBy: string | null): AgentView => {
    const { workflowId, enabled: _enabled, ...rest } = w;
    return {
        ...rest,
        id,
        workflow: workflowId === null ? null : { id: workflowId, name: null },
        botUserId: null,
        access: 'write',
        enabled,
        createdBy,
        createdAt: NOW,
        updatedAt: NOW,
    };
};

/** The in-memory agent store: the route tests are about the HTTP contract, not the SQL. */
function stubAgents(
    options: {
        createRefusal?: AgentRefusal;
        removeResult?: 'removed' | 'not_found' | 'in_use';
        delegationList?: AgentDelegation[];
        delegateResults?: ('delegated' | 'already' | 'unknown_agent' | 'unknown_connection')[];
        revokeResults?: ('revoked' | 'not_found')[];
    } = {}
) {
    const delegateResults = [...(options.delegateResults ?? [])];
    const revokeResults = [...(options.revokeResults ?? [])];
    const rows = new Map<string, AgentView>();
    const stub = {
        created: [] as { write: AgentWrite; createdBy: string | null }[],
        updated: [] as { id: string; write: AgentWrite }[],
        enabledSet: [] as { id: string; enabled: boolean }[],
        delegated: [] as { agentId: string; connectionId: string; actorId: string }[],
        revoked: [] as { agentId: string; connectionId: string; actorId: string }[],
        listed: [] as string[],
        async delegations(agentId: string) {
            stub.listed.push(agentId);
            return options.delegationList ?? [];
        },
        async delegateConnection(agentId: string, connectionId: string, actorId: string) {
            stub.delegated.push({ agentId, connectionId, actorId });
            return delegateResults.shift() ?? 'delegated';
        },
        async revokeConnection(agentId: string, connectionId: string, actorId: string) {
            stub.revoked.push({ agentId, connectionId, actorId });
            return revokeResults.shift() ?? 'revoked';
        },
        async create(write: AgentWrite, createdBy: string | null): Promise<{ id: string } | AgentRefusal> {
            stub.created.push({ write, createdBy });
            if (options.createRefusal) return options.createRefusal;
            const id = randomUUID();
            rows.set(id, viewOf(id, write, write.enabled ?? true, createdBy));
            return { id };
        },
        async update(id: string, write: AgentWrite) {
            stub.updated.push({ id, write });
            const row = rows.get(id);
            if (!row) return { notFound: true as const };
            rows.set(id, viewOf(id, write, write.enabled ?? row.enabled, row.createdBy));
            return { id };
        },
        async get(id: string) {
            return rows.get(id) ?? null;
        },
        async getBySlug(slug: string) {
            return [...rows.values()].find((row) => row.slug === slug) ?? null;
        },
        async getByRef(ref: string) {
            if (UUID.test(ref)) return stub.get(ref);
            return AGENT_SLUG.test(ref) ? stub.getBySlug(ref) : null;
        },
        async list() {
            return [...rows.values()].sort((a, b) => a.slug.localeCompare(b.slug));
        },
        async setEnabled(id: string, enabled: boolean) {
            stub.enabledSet.push({ id, enabled });
            const row = rows.get(id);
            if (!row) return false;
            rows.set(id, { ...row, enabled });
            return true;
        },
        async remove(id: string): Promise<'removed' | 'not_found' | 'in_use'> {
            if (options.removeResult) return options.removeResult;
            return rows.delete(id) ? 'removed' : 'not_found';
        },
    };
    return stub as unknown as AgentStore & typeof stub;
}

const workflowRecord = {
    id: WF_ID,
    name: 'fix-issue',
    scope: 'org',
    userId: null,
    repo: null,
    params: [{ name: 'issue', pattern: '#\\d+', description: 'ref', example: '#1' }],
    createdAt: NOW,
    updatedAt: NOW,
    definition: {
        entry: 'a',
        params: [{ name: 'issue', pattern: '#\\d+', description: 'ref', example: '#1' }],
        nodes: [{ name: 'a', kind: 'agent', session: 'resume', prompt: 'work' }],
        edges: [],
    },
} as unknown as WorkflowRecord;

/** Only `getOrgLevel`: null for any id but `WF_ID`, which declares the parameter `issue`. */
function stubWorkflows() {
    const stub = {
        lookups: [] as string[],
        async getOrgLevel(id: string) {
            stub.lookups.push(id);
            return id === WF_ID ? workflowRecord : null;
        },
    };
    return stub as unknown as WorkflowStore & typeof stub;
}

type ExecutorAnswer = { type: string; config: Record<string, unknown>; suspended: boolean } | null;

/** `configFor` only, recording each `(userId, name, scope)`; answers come off the list in order, the last repeating. */
function stubExecutors(...answers: ExecutorAnswer[]) {
    const stub = {
        calls: [] as { userId: string; name: string; scope: string }[],
        async configFor(userId: string, name: string, scope: string) {
            stub.calls.push({ userId, name, scope });
            const answer = answers[Math.min(stub.calls.length - 1, answers.length - 1)] ?? null;
            return answer === null ? null : { gateFixRounds: 0, runnerClass: null, ...answer };
        },
    };
    return stub as unknown as NonNullable<OrgRuntime['userExecutors']> & typeof stub;
}

const usable = { type: 'claude-code', config: {}, suspended: false };
const suspended = { type: 'claude-code', config: {}, suspended: true };

async function boot(
    parts: {
        agents?: AgentStore;
        workflows?: WorkflowStore;
        userExecutors?: OrgRuntime['userExecutors'];
        config?: AppConfig;
        envVars?: OrgRuntime['envVars'];
        repoSkills?: OrgRuntime['repoSkills'];
        branchHead?: OrgRuntime['branchHead'];
    } = {}
) {
    const auth = memoryAuthStore();
    const admin = auth.seedMember('test-org', 'admin-cat', 'admin');
    const member = auth.seedMember('test-org', 'octocat');
    const config = parts.config ?? testConfig({ auth: githubAuth() });
    const registry = staticRegistry({
        config,
        agents: parts.agents,
        workflows: parts.workflows ?? stubWorkflows(),
        userExecutors: parts.userExecutors,
        envVars: parts.envVars,
        repoSkills: parts.repoSkills,
        branchHead: parts.branchHead,
        repos: staticRepoSource([{ owner: 'acme', name: 'web' }]),
        telemetry: stubTelemetryClient(),
    });
    const app = await createBaseApp({ config, auth });
    await app.register(agentRoutes({ orgs: registry }));
    await app.register(agentConnectionRoutes({ orgs: registry }));
    track(app);
    return {
        app,
        admin,
        adminCookie: await signedIn(auth, admin),
        memberCookie: await signedIn(auth, member),
    };
}

describe('the agent routes', () => {
    it('lets a member list and read agents', async () => {
        const agents = stubAgents();
        const second = await agents.create({ ...storedWrite, slug: 'review', name: 'Review' }, null);
        const first = await agents.create(storedWrite, null);
        const { app, memberCookie } = await boot({ agents });
        const headers = { cookie: memberCookie };

        const list = await app.inject({ method: 'GET', url: '/api/agents', headers });
        expect(list.statusCode).toBe(HTTP_OK);
        expect(list.json().agents.map((a: AgentView) => a.slug)).toEqual(['review', 'triage']);

        const byId = await app.inject({ method: 'GET', url: `/api/agents/${(first as { id: string }).id}`, headers });
        expect(byId.statusCode).toBe(HTTP_OK);
        expect(byId.json()).toMatchObject({ id: (first as { id: string }).id, slug: 'triage' });

        const bySlug = await app.inject({ method: 'GET', url: '/api/agents/review', headers });
        expect(bySlug.statusCode).toBe(HTTP_OK);
        expect(bySlug.json()).toMatchObject({ id: (second as { id: string }).id, slug: 'review' });
    });

    it('refuses a member create, update and delete with 403', async () => {
        const agents = stubAgents();
        await agents.create(storedWrite, null);
        agents.created.length = 0;
        const { app, memberCookie } = await boot({ agents });
        const headers = { cookie: memberCookie };
        const calls = [
            { method: 'POST' as const, url: '/api/agents', payload: validBody },
            { method: 'PUT' as const, url: '/api/agents/triage', payload: validBody },
            { method: 'PATCH' as const, url: '/api/agents/triage', payload: { enabled: false } },
            { method: 'DELETE' as const, url: '/api/agents/triage' },
        ];
        for (const call of calls) {
            const response = await app.inject({ ...call, headers });
            expect(response.statusCode, `${call.method} ${call.url}`).toBe(HTTP_FORBIDDEN);
        }
        expect(agents.created).toEqual([]);
        expect(agents.updated).toEqual([]);
        expect(agents.enabledSet).toEqual([]);
        expect(await agents.getBySlug('triage')).not.toBeNull();
    });

    it('creates an agent as an admin and answers 201 with the view', async () => {
        const agents = stubAgents();
        const { app, admin, adminCookie } = await boot({ agents });
        const response = await app.inject({
            method: 'POST',
            url: '/api/agents',
            payload: validBody,
            headers: { cookie: adminCookie },
        });
        expect(response.statusCode).toBe(HTTP_CREATED);
        expect(response.json()).toMatchObject({ slug: 'triage', name: 'Triage', enabled: true, repo: 'acme/web' });
        expect(agents.created).toHaveLength(1);
        expect(agents.created[0]!.createdBy).toBe(admin.user.id);
    });

    it('answers each shape error with its own code', async () => {
        const agents = stubAgents();
        const { app, adminCookie } = await boot({ agents });
        const cases: [Record<string, unknown>, string][] = [
            [{ slug: 'Not A Slug' }, 'BAD_AGENT_SLUG'],
            [{ name: '' }, 'BAD_NAME'],
            [{ promptTemplate: '' }, 'BAD_PROMPT_TEMPLATE'],
            [{ params: 'issue' }, 'BAD_AGENT_PARAMS'],
            [{ repos: [] }, 'BAD_AGENT_REPOS'],
            [{ repo: 'acme/other' }, 'BAD_REPO'],
            [{ executor: 7 }, 'BAD_EXECUTOR'],
            [{ skills: 'one' }, 'BAD_SKILLS'],
            [{ baseBranch: 'bad..branch' }, 'BAD_BASE_BRANCH'],
            [{ workflowId: 'not-a-uuid' }, 'BAD_WORKFLOW'],
        ];
        for (const [broken, code] of cases) {
            const response = await app.inject({
                method: 'POST',
                url: '/api/agents',
                payload: { ...validBody, ...broken },
                headers: { cookie: adminCookie },
            });
            expect(response.statusCode, code).toBe(HTTP_BAD_REQUEST);
            expect(response.json().code).toBe(code);
        }
        expect(agents.created).toEqual([]);
    });

    it('refuses an unknown or non-org workflow with UNKNOWN_WORKFLOW and an uncovered parameter with BAD_PARAM_MAP', async () => {
        const agents = stubAgents();
        const { app, adminCookie } = await boot({ agents });
        const headers = { cookie: adminCookie };

        const unknown = await app.inject({
            method: 'POST',
            url: '/api/agents',
            payload: { ...validBody, workflowId: UNKNOWN_WF_ID },
            headers,
        });
        expect(unknown.statusCode).toBe(HTTP_NOT_FOUND);
        expect(unknown.json().code).toBe('UNKNOWN_WORKFLOW');

        const uncovered = await app.inject({
            method: 'POST',
            url: '/api/agents',
            payload: { ...validBody, workflowId: WF_ID, paramMap: {} },
            headers,
        });
        expect(uncovered.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(uncovered.json().code).toBe('BAD_PARAM_MAP');
        expect(agents.created).toEqual([]);
    });

    it('refuses an untracked repo, an unknown executor and a suspended executor', async () => {
        const agents = stubAgents();
        const userExecutors = stubExecutors(null, suspended);
        const { app, admin, adminCookie } = await boot({ agents, userExecutors });
        const headers = { cookie: adminCookie };

        const untracked = await app.inject({
            method: 'POST',
            url: '/api/agents',
            payload: { ...validBody, repos: ['acme/other'], repo: 'acme/other' },
            headers,
        });
        expect(untracked.json().code).toBe('UNKNOWN_REPO');
        expect(userExecutors.calls).toEqual([]);

        const unknown = await app.inject({ method: 'POST', url: '/api/agents', payload: validBody, headers });
        expect(unknown.statusCode).toBe(HTTP_NOT_FOUND);
        expect(unknown.json().code).toBe('UNKNOWN_EXECUTOR');

        const paused = await app.inject({ method: 'POST', url: '/api/agents', payload: validBody, headers });
        expect(paused.statusCode).toBe(HTTP_CONFLICT);
        expect(paused.json().code).toBe('EXECUTOR_SUSPENDED');

        expect(userExecutors.calls).toEqual([
            { userId: admin.user.id, name: 'default', scope: 'org' },
            { userId: admin.user.id, name: 'default', scope: 'org' },
        ]);
        expect(agents.created).toEqual([]);
    });

    it('answers a taken slug with 409 AGENT_SLUG_TAKEN', async () => {
        const agents = stubAgents({
            createRefusal: { refused: true, code: ERROR_CODES.AGENT_SLUG_TAKEN, message: 'slug taken' },
        });
        const { app, adminCookie } = await boot({ agents });
        const response = await app.inject({
            method: 'POST',
            url: '/api/agents',
            payload: validBody,
            headers: { cookie: adminCookie },
        });
        expect(response.statusCode).toBe(HTTP_CONFLICT);
        expect(response.json().code).toBe('AGENT_SLUG_TAKEN');
    });

    it('updates by slug and keeps enabled when omitted', async () => {
        const agents = stubAgents();
        const { id } = (await agents.create({ ...storedWrite, enabled: false }, null)) as { id: string };
        const { app, adminCookie } = await boot({ agents });
        const response = await app.inject({
            method: 'PUT',
            url: '/api/agents/triage',
            payload: { ...validBody, name: 'Triage v2' },
            headers: { cookie: adminCookie },
        });
        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toMatchObject({ id, name: 'Triage v2', enabled: false });
        expect(agents.updated).toHaveLength(1);
        expect(agents.updated[0]!.id).toBe(id);
        expect(agents.updated[0]!.write.enabled).toBeUndefined();
        // A client that does not send the access never makes a read-only agent writable.
        expect(agents.updated[0]!.write.access).toBeUndefined();
    });

    it('answers 409 AGENT_IN_USE for an agent tasks reference and 200 for a removable one', async () => {
        const removable = stubAgents();
        const { id } = (await removable.create(storedWrite, null)) as { id: string };
        const first = await boot({ agents: removable });
        const removed = await first.app.inject({
            method: 'DELETE',
            url: `/api/agents/${id}`,
            headers: { cookie: first.adminCookie },
        });
        expect(removed.statusCode).toBe(HTTP_OK);
        expect(removed.json()).toEqual({ id, removed: true });

        const referenced = stubAgents({ removeResult: 'in_use' });
        const held = (await referenced.create(storedWrite, null)) as { id: string };
        const second = await boot({ agents: referenced });
        const inUse = await second.app.inject({
            method: 'DELETE',
            url: `/api/agents/${held.id}`,
            headers: { cookie: second.adminCookie },
        });
        expect(inUse.statusCode).toBe(HTTP_CONFLICT);
        expect(inUse.json().code).toBe('AGENT_IN_USE');
    });

    it('answers 404 UNKNOWN_AGENT for an unknown id or slug and 400 BAD_ID for a malformed one', async () => {
        const agents = stubAgents();
        const { app, adminCookie, memberCookie } = await boot({ agents });
        const headers = { cookie: adminCookie };
        for (const ref of [UNKNOWN_UUID, 'nope']) {
            const calls = [
                { method: 'GET' as const, url: `/api/agents/${ref}` },
                { method: 'PUT' as const, url: `/api/agents/${ref}`, payload: validBody },
                { method: 'DELETE' as const, url: `/api/agents/${ref}` },
            ];
            for (const call of calls) {
                const response = await app.inject({ ...call, headers });
                expect(response.statusCode, `${call.method} ${call.url}`).toBe(HTTP_NOT_FOUND);
                expect(response.json().code).toBe('UNKNOWN_AGENT');
            }
        }
        const malformed = await app.inject({
            method: 'GET',
            url: '/api/agents/Not_A_Ref',
            headers: { cookie: memberCookie },
        });
        expect(malformed.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(malformed.json().code).toBe('BAD_ID');
    });

    it('refuses an organization executor without a model credential in cloud with NO_MODEL', async () => {
        const agents = stubAgents();
        const { app, adminCookie } = await boot({
            agents,
            config: testConfig({ auth: githubAuth(), deploymentMode: 'cloud' }),
            envVars: memoryEnvVarStore(),
            userExecutors: stubExecutors(usable),
        });
        const response = await app.inject({
            method: 'POST',
            url: '/api/agents',
            payload: validBody,
            headers: { cookie: adminCookie },
        });
        expect(response.statusCode).toBe(HTTP_CONFLICT);
        expect(response.json().code).toBe('NO_MODEL');
        expect(agents.created).toEqual([]);
    });

    it('refuses an unknown skill with UNKNOWN_SKILL and a confirmed-absent base branch with UNKNOWN_BASE_BRANCH', async () => {
        const agents = stubAgents();
        const { app, adminCookie } = await boot({
            agents,
            userExecutors: stubExecutors(usable),
            repoSkills: async () => ({ revision: 'sha', skills: [], unreadable: [], complete: true }),
            branchHead: async () => null,
        });
        const headers = { cookie: adminCookie };

        const skill = await app.inject({
            method: 'POST',
            url: '/api/agents',
            payload: { ...validBody, skills: ['no-such-skill'] },
            headers,
        });
        expect(skill.statusCode).toBe(HTTP_NOT_FOUND);
        expect(skill.json().code).toBe('UNKNOWN_SKILL');

        const branch = await app.inject({
            method: 'POST',
            url: '/api/agents',
            payload: { ...validBody, baseBranch: 'release/1' },
            headers,
        });
        expect(branch.statusCode).toBe(HTTP_UNPROCESSABLE);
        expect(branch.json().code).toBe('UNKNOWN_BASE_BRANCH');
        expect(agents.created).toEqual([]);
    });

    it('enables and disables an agent with PATCH without re-validating it', async () => {
        const agents = stubAgents();
        const { id } = (await agents.create(storedWrite, null)) as { id: string };
        const workflows = stubWorkflows();
        const userExecutors = stubExecutors(suspended);
        const { app, adminCookie } = await boot({ agents, workflows, userExecutors });
        const headers = { cookie: adminCookie };

        const off = await app.inject({
            method: 'PATCH',
            url: '/api/agents/triage',
            payload: { enabled: false },
            headers,
        });
        expect(off.statusCode).toBe(HTTP_OK);
        expect(off.json()).toMatchObject({ id, enabled: false });

        const on = await app.inject({
            method: 'PATCH',
            url: '/api/agents/triage',
            payload: { enabled: true },
            headers,
        });
        expect(on.statusCode).toBe(HTTP_OK);
        expect(on.json()).toMatchObject({ id, enabled: true });

        expect(agents.enabledSet).toEqual([
            { id, enabled: false },
            { id, enabled: true },
        ]);
        expect(agents.updated).toEqual([]);
        expect(userExecutors.calls).toEqual([]);
        expect(workflows.lookups).toEqual([]);
    });

    it('refuses a PATCH body that is not exactly enabled and an unknown agent', async () => {
        const agents = stubAgents();
        await agents.create(storedWrite, null);
        const { app, adminCookie } = await boot({ agents });
        const headers = { cookie: adminCookie };
        for (const payload of [{}, { enabled: 'no' }, { enabled: true, name: 'x' }]) {
            const response = await app.inject({ method: 'PATCH', url: '/api/agents/triage', payload, headers });
            expect(response.statusCode, JSON.stringify(payload)).toBe(HTTP_BAD_REQUEST);
            expect(response.json().code).toBe('BAD_BODY');
        }
        const unknown = await app.inject({
            method: 'PATCH',
            url: '/api/agents/nope',
            payload: { enabled: true },
            headers,
        });
        expect(unknown.statusCode).toBe(HTTP_NOT_FOUND);
        expect(unknown.json().code).toBe('UNKNOWN_AGENT');
        expect(agents.enabledSet).toEqual([]);
    });

    it('answers 503 AGENTS_UNAVAILABLE without a store', async () => {
        const { app, memberCookie } = await boot();
        const response = await app.inject({ method: 'GET', url: '/api/agents', headers: { cookie: memberCookie } });
        expect(response.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
        expect(response.json().code).toBe('AGENTS_UNAVAILABLE');
    });

    const delegation = (connectionId: string): AgentDelegation => ({
        connectionId,
        provider: 'jira',
        site: 'example.atlassian.net',
        status: 'active',
        ownerLogin: 'admin-cat',
        delegatedByLogin: 'admin-cat',
        delegatedAt: NOW,
        bindable: true,
    });

    it('lists the delegated connections of an agent for a member', async () => {
        const delegationList = [delegation(randomUUID()), delegation(randomUUID())];
        const agents = stubAgents({ delegationList });
        const made = (await agents.create(storedWrite, null)) as { id: string };
        const { app, memberCookie } = await boot({ agents });
        const response = await app.inject({
            method: 'GET',
            url: '/api/agents/triage/connections',
            headers: { cookie: memberCookie },
        });
        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json().connections).toHaveLength(2);
        expect(agents.listed).toEqual([made.id]);
    });

    it('delegates a connection with 201 and answers a repeat with 200', async () => {
        const agents = stubAgents({ delegateResults: ['delegated', 'already'] });
        await agents.create(storedWrite, null);
        const { app, admin, adminCookie } = await boot({ agents });
        const connectionId = randomUUID();
        const call = () =>
            app.inject({
                method: 'PUT',
                url: `/api/agents/triage/connections/${connectionId}`,
                headers: { cookie: adminCookie },
            });
        const first = await call();
        expect(first.statusCode).toBe(HTTP_CREATED);
        expect(first.json()).toEqual({ connectionId, delegated: true });
        const second = await call();
        expect(second.statusCode).toBe(HTTP_OK);
        expect(second.json()).toEqual({ connectionId, delegated: true });
        expect(agents.delegated[0]!.actorId).toBe(admin.user.id);
    });

    it('refuses an unknown connection, an unknown agent, a malformed id and a member write', async () => {
        const agents = stubAgents({ delegateResults: ['unknown_connection'] });
        await agents.create(storedWrite, null);
        const { app, adminCookie, memberCookie } = await boot({ agents });
        const put = (url: string, cookie: string) => app.inject({ method: 'PUT', url, headers: { cookie } });

        const unknownConnection = await put(`/api/agents/triage/connections/${randomUUID()}`, adminCookie);
        expect(unknownConnection.statusCode).toBe(HTTP_NOT_FOUND);
        expect(unknownConnection.json().code).toBe(ERROR_CODES.CONNECTION_NOT_AUTHORIZED);
        const unknownAgent = await put(`/api/agents/nobody/connections/${randomUUID()}`, adminCookie);
        expect(unknownAgent.statusCode).toBe(HTTP_NOT_FOUND);
        expect(unknownAgent.json().code).toBe(ERROR_CODES.UNKNOWN_AGENT);
        const malformed = await put('/api/agents/triage/connections/not-a-uuid', adminCookie);
        expect(malformed.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(malformed.json().code).toBe(ERROR_CODES.BAD_ID);

        agents.delegated.length = 0;
        const url = `/api/agents/triage/connections/${randomUUID()}`;
        expect((await put(url, memberCookie)).statusCode).toBe(HTTP_FORBIDDEN);
        const del = await app.inject({ method: 'DELETE', url, headers: { cookie: memberCookie } });
        expect(del.statusCode).toBe(HTTP_FORBIDDEN);
        expect(agents.delegated).toEqual([]);
        expect(agents.revoked).toEqual([]);
    });

    it('revokes a delegation and answers 404 for a missing one', async () => {
        const agents = stubAgents({ revokeResults: ['revoked', 'not_found'] });
        await agents.create(storedWrite, null);
        const { app, adminCookie } = await boot({ agents });
        const connectionId = randomUUID();
        const call = () =>
            app.inject({
                method: 'DELETE',
                url: `/api/agents/triage/connections/${connectionId}`,
                headers: { cookie: adminCookie },
            });
        const first = await call();
        expect(first.statusCode).toBe(HTTP_OK);
        expect(first.json()).toEqual({ connectionId, revoked: true });
        const second = await call();
        expect(second.statusCode).toBe(HTTP_NOT_FOUND);
        expect(second.json().code).toBe(ERROR_CODES.NOT_FOUND);
    });
});
