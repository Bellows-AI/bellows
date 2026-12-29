import { createServer } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerAuthArea } from '../src/areas/auth.js';
import { registerMcpArea } from '../src/areas/mcp.js';
import type { McpCaller, OAuthStore } from '../src/auth/oauth-store.js';
import { hashToken } from '../src/auth/session.js';
import type { OrgRegistry } from '../src/orgs.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { type AreaRegistrar, forAreas, telemetryStoreStub } from './helpers-harness-area.js';
import { trackApps } from './helpers-http.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';

/**
 * The agent tools through the real auth plugin and bridge, driven by a v2 client over `POST /api/mcp`
 * against a fake board that answers the agent routes from a script and records every request.
 */

const track = trackApps();
const LOCALHOST = '127.0.0.1';
const MODERN = '2026-07-28';
const TOKENS = {
    alice: 'mat_agents-alice-token-0123456789',
    dave: 'mat_agents-dave-token-0123456789',
} as const;
type Who = keyof typeof TOKENS;

const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
        const probe = createServer();
        probe.once('error', reject);
        probe.listen(0, LOCALHOST, () => {
            const address = probe.address();
            const port = typeof address === 'object' && address ? address.port : 0;
            probe.close(() => resolve(port));
        });
    });

interface Call {
    method: string;
    url: string;
    body: unknown;
}
/** What the fake board answers per route: a status and a JSON body, or a function of the call index. */
type Script = Partial<Record<'list' | 'invoke' | 'read', (call: number) => { status: number; body: unknown }>>;

const agentsArea =
    (script: Script, calls: Call[]): AreaRegistrar =>
    async (app) => {
        const answer = (name: keyof Script, request: FastifyRequest, reply: FastifyReply) => {
            calls.push({ method: request.method, url: request.url, body: request.body });
            const { status, body } = (script[name] ?? (() => ({ status: 503, body: {} })))(calls.length - 1);
            return reply.code(status).send(body);
        };
        app.get('/api/agents', (request, reply) => answer('list', request, reply));
        app.post('/api/agents/:id/invoke', (request, reply) => answer('invoke', request, reply));
        app.get('/api/agents/:id/invocations/:invocationId', (request, reply) => answer('read', request, reply));
    };

async function boot(script: Script) {
    const calls: Call[] = [];
    const { buildApp } = forAreas([registerAuthArea, registerMcpArea, agentsArea(script, calls)]);
    const port = await freePort();
    const publicUrl = `http://${LOCALHOST}:${port}`;
    const resource = `${publicUrl}/api/mcp`;
    const store = memoryAuthStore();
    const people = {
        alice: store.seedMember('org-a', 'alice', 'member'),
        dave: store.seedMember('org-a', 'dave', 'member'),
    };
    const scopes: Record<Who, McpCaller['scopes']> = { alice: ['factory:read'], dave: ['factory:write'] };
    const tokens = new Map<string, McpCaller>(
        (Object.keys(TOKENS) as Who[]).map((who) => [
            hashToken(TOKENS[who]).toString('hex'),
            { ...people[who], scopes: scopes[who], clientId: 'c', resource, familyId: `f-${who}` },
        ])
    );
    const oauth: Pick<OAuthStore, 'findAccessToken'> = {
        findAccessToken: async (hash) => tokens.get(hash.toString('hex')) ?? null,
    };
    const config = testConfig({
        auth: githubAuth({ publicUrl }),
        port,
        mcp: { enabled: true, resource, trustedOrigins: [] },
    });
    const orgs: OrgRegistry = staticRegistry({ config, telemetry: stubTelemetryClient() });
    const app = track(
        await buildApp({ config, orgs, store: telemetryStoreStub(), auth: store, oauth: oauth as OAuthStore })
    );
    await app.listen({ port, host: LOCALHOST });
    return { url: new URL(resource), calls };
}

const connect = async (url: URL, who: Who) => {
    const client = new Client({ name: 'agents', version: '1' }, { versionNegotiation: { mode: { pin: MODERN } } });
    await client.connect(
        new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${TOKENS[who]}` } } })
    );
    return client;
};

const call = async (url: URL, who: Who, name: string, args: Record<string, unknown> = {}) => {
    const client = await connect(url, who);
    try {
        const result = await client.callTool({ name, arguments: args });
        // biome-ignore lint/suspicious/noExplicitAny: structured content is asserted field by field below
        return { ...result, data: result.structuredContent as Record<string, any> };
    } finally {
        await client.close();
    }
};

const agent = (slug: string) => ({
    id: `id-${slug}`,
    slug,
    name: `Agent ${slug}`,
    description: 'd',
    enabled: true,
    access: 'read',
    repo: 'acme/web',
    repos: ['acme/web'],
    baseBranch: null,
    executor: 'default',
    model: null,
    skills: [],
    workflow: null,
    params: [{ name: 'issue', type: 'string', required: true }],
    promptTemplate: 'secret prompt',
    paramMap: null,
    createdBy: 'u1',
});

const ACCEPTED = { invocation_id: 'inv-1', task_id: 'task-1', url: 'http://board/tasks/task-1', ignored_keys: ['x'] };
const REPLY = {
    state: 'delivered',
    comment_url: 'https://github.com/acme/web/pull/3#c1',
    error: null,
    version: 2,
    posted_version: 2,
    updated_at: 't',
};
const INVOCATION = {
    invocation_id: 'inv-1',
    agent_id: 'agent-1',
    status: 'succeeded',
    source: 'api',
    task_id: 'task-1',
    url: 'http://board/tasks/task-1',
    summary: 'Done',
    pr_url: 'https://github.com/acme/web/pull/3',
    reply: REPLY,
    created_at: '2026-01-02T00:00:00.000Z',
};
const refused = (status: number, code: string) => () => ({ status, body: { error: code, code } });

describe('the agent tools over POST /api/mcp', () => {
    it('lists the agent tools with their annotations', async () => {
        const { url } = await boot({});
        const client = await connect(url, 'alice');
        const { tools } = await client.listTools();
        await client.close();
        const byName = new Map(tools.map((tool) => [tool.name, tool]));
        expect(byName.get('invoke_agent')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
        for (const name of ['list_agents', 'get_agent_invocation']) {
            expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(true);
        }
        for (const name of ['list_agents', 'get_agent_invocation', 'invoke_agent']) {
            expect(byName.get(name)?.outputSchema?.type, name).toBe('object');
        }
    });

    it('list_agents returns each agent without its prompt template, paged by slug', async () => {
        const { url } = await boot({
            list: () => ({ status: 200, body: { agents: ['triage', 'docs', 'review'].map(agent) } }),
        });
        const first = await call(url, 'alice', 'list_agents', { limit: 2 });
        expect(first.data.agents.map((a: { slug: string }) => a.slug)).toEqual(['docs', 'review']);
        expect(first.data.cursor).toBe('review');
        const second = await call(url, 'alice', 'list_agents', { cursor: first.data.cursor });
        expect(second.data.agents.map((a: { slug: string }) => a.slug)).toEqual(['triage']);
        expect(second.data.cursor).toBeNull();
        const row = first.data.agents[0];
        expect(Object.keys(row).sort()).toEqual(
            [
                'baseBranch',
                'description',
                'enabled',
                'access',
                'executor',
                'id',
                'model',
                'name',
                'params',
                'repo',
                'repos',
                'skills',
                'slug',
                'workflow',
            ].sort()
        );
    });

    it('enforces the scope of each agent tool and never guesses on a 5xx', async () => {
        const { url, calls } = await boot({ invoke: () => ({ status: 202, body: ACCEPTED }) });
        for (const [name, args] of [
            ['list_agents', {}],
            ['get_agent_invocation', { agent: 'a', invocationId: 'i' }],
        ] as const) {
            const result = await call(url, 'dave', name, args);
            expect(result.isError, name).toBe(true);
            expect(result.data, name).toMatchObject({ outcome: 'refused', code: 'insufficient_scope' });
        }
        expect(calls).toHaveLength(0);
        const invoked = await call(url, 'dave', 'invoke_agent', { agent: 'a' });
        expect(invoked.data.invocation_id).toBe('inv-1');
        const down = await boot({ list: () => ({ status: 503, body: {} }) });
        const listed = await call(down.url, 'alice', 'list_agents');
        expect(listed.data.outcome).toBe('inconclusive');
    });

    it('invoke_agent posts the invoke body and returns the invocation and task', async () => {
        const { url, calls } = await boot({ invoke: () => ({ status: 202, body: ACCEPTED }) });
        const result = await call(url, 'dave', 'invoke_agent', {
            agent: 'triage',
            input: { issue: 'a', n: 2, flag: true },
            repo: 'acme/web',
            baseBranch: 'main',
            revision: 'a'.repeat(40),
            dedupeKey: 'run-0001',
        });
        expect(calls[0]).toEqual({
            method: 'POST',
            url: '/api/agents/triage/invoke',
            body: {
                input: { issue: 'a', n: 2, flag: true },
                repo: 'acme/web',
                base_branch: 'main',
                revision: 'a'.repeat(40),
                dedupe_key: 'run-0001',
            },
        });
        expect(result.data).toEqual(ACCEPTED);
        await call(url, 'dave', 'invoke_agent', { agent: 'triage' });
        expect(calls[1]?.body).toEqual({});
    });

    it('invoke_agent passes on no workflow, executor or access', async () => {
        const { url, calls } = await boot({ invoke: () => ({ status: 202, body: ACCEPTED }) });
        const extra = { workflow: 'w', workflowId: 'w', executor: 'other', access: 'write' };
        await call(url, 'dave', 'invoke_agent', { agent: 'triage', ...extra });
        for (const { body } of calls) {
            for (const key of Object.keys(extra)) expect(Object.keys((body ?? {}) as object)).not.toContain(key);
        }
    });

    it('invoke_agent marks a replayed invocation', async () => {
        const { url } = await boot({
            invoke: () => ({
                status: 200,
                body: { invocation_id: 'inv-1', task_id: 'task-1', url: null, replayed: true },
            }),
        });
        const result = await call(url, 'dave', 'invoke_agent', { agent: 'triage' });
        expect(result.data).toMatchObject({ replayed: true, url: null });
        expect((result.content as Array<{ text: string }>)[0]?.text.startsWith('replayed')).toBe(true);
    });

    it('invoke_agent relays a refusal with its code and treats a 5xx as inconclusive', async () => {
        const answers = [refused(409, 'AGENT_DISABLED'), refused(404, 'UNKNOWN_AGENT'), refused(503, '')];
        const { url } = await boot({ invoke: (index) => (answers[index] as () => never)() });
        const first = await call(url, 'dave', 'invoke_agent', { agent: 'a' });
        expect(first.data).toMatchObject({ outcome: 'refused', code: 'AGENT_DISABLED', status: 409 });
        const second = await call(url, 'dave', 'invoke_agent', { agent: 'a' });
        expect(second.data).toMatchObject({ outcome: 'refused', code: 'UNKNOWN_AGENT', status: 404 });
        const third = await call(url, 'dave', 'invoke_agent', { agent: 'a' });
        expect(third.data.outcome).toBe('inconclusive');
    });

    it('get_agent_invocation returns the status, task, summary, pull request and reply', async () => {
        const bodies = [INVOCATION, { ...INVOCATION, reply: null }];
        const { url, calls } = await boot({ read: (index) => ({ status: 200, body: bodies[index] }) });
        const result = await call(url, 'alice', 'get_agent_invocation', { agent: 'triage', invocationId: 'inv-1' });
        expect(calls[0]?.url).toBe('/api/agents/triage/invocations/inv-1');
        expect(result.data).toEqual(INVOCATION);
        const bare = await call(url, 'alice', 'get_agent_invocation', { agent: 'triage', invocationId: 'inv-1' });
        expect(bare.data.reply).toBeNull();
    });

    it('get_agent_invocation refuses an unknown invocation and never passes on an unknown status', async () => {
        const answers = [
            refused(404, 'UNKNOWN_INVOCATION'),
            () => ({ status: 200, body: { ...INVOCATION, status: 'thinking' } }),
            refused(503, 'UNAVAILABLE'),
        ];
        const { url } = await boot({ read: (index) => (answers[index] as () => never)() });
        const args = { agent: 'triage', invocationId: 'inv-1' };
        const first = await call(url, 'alice', 'get_agent_invocation', args);
        expect(first.data).toMatchObject({ outcome: 'refused', code: 'UNKNOWN_INVOCATION', status: 404 });
        const second = await call(url, 'alice', 'get_agent_invocation', args);
        expect(second.data.outcome).toBe('inconclusive');
        const third = await call(url, 'alice', 'get_agent_invocation', args);
        expect(third.data.outcome).toBe('inconclusive');
    });

    it('answers inconclusive, never refused, to a coded 5xx on every agent tool', async () => {
        const unavailable = () => ({ status: 503, body: { error: 'unavailable', code: 'UNAVAILABLE' } });
        const { url } = await boot({ list: unavailable, invoke: unavailable, read: unavailable });
        const results = [
            await call(url, 'alice', 'list_agents'),
            await call(url, 'dave', 'invoke_agent', { agent: 'a' }),
            await call(url, 'alice', 'get_agent_invocation', { agent: 'a', invocationId: 'i' }),
        ];
        for (const result of results) expect(result.data.outcome).toBe('inconclusive');
    });
});
