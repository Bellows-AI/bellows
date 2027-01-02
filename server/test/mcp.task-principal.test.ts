import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { McpCaller, OAuthStore } from '../src/auth/oauth-store.js';
import { hashToken } from '../src/auth/session.js';
import { createTaskCallerOf, type TaskCallerOf } from '../src/auth/task-caller.js';
import type { AttemptOfGatewayToken, GatewayAttempt } from '../src/db/attempt-of-gateway-token.js';
import { LOCAL_ORG_ID } from '../src/identifiers.js';
import { bellowsRoute } from '../src/gateway/routes/bellows.js';
import { boardAccessOf } from '../src/db/board-access.js';
import { ORCHESTRATION_TOOL_NAMES, TOOLS, toolsForCaller } from '../src/mcp/registry.js';
import { registerAuthArea } from '../src/areas/auth.js';
import { registerMcpArea } from '../src/areas/mcp.js';
import { registerMiscArea } from '../src/areas/misc.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { GATEWAY_TEST_CONFIG, startGatewayApp } from './helpers-gateway.js';
import { forAreas, telemetryStoreStub } from './helpers-harness-area.js';
import { HTTP_FORBIDDEN, HTTP_OK, HTTP_SERVICE_UNAVAILABLE, HTTP_UNAUTHORIZED, trackApps } from './helpers-http.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';

const { buildApp } = forAreas([registerAuthArea, registerMcpArea, registerMiscArea]);
const track = trackApps();

const ORG = 'test-org';
const JOB = 'job-1';
const LOCALHOST = '127.0.0.1';
const TRUSTED = 'https://trusted.example';
const MAT = 'mat_task-principal-test-token-0123456789';
const TASK_REPLY = { ok: false, reason: 'unknown' } as const;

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

async function boot(
    over: { attempts?: AttemptOfGatewayToken; local?: boolean } = {}
): Promise<{ port: number; url: URL }> {
    const port = await freePort();
    const publicUrl = `http://${LOCALHOST}:${port}`;
    const resource = `${publicUrl}/api/mcp`;
    const store = memoryAuthStore();
    const member = store.seedMember(ORG, 'octocat', 'member');
    if (over.local) store.seedLocalUser(LOCAL_ORG_ID);
    const fromAttempts =
        over.attempts &&
        createTaskCallerOf({
            attemptOf: async (token) => {
                const found = await over.attempts!(token);
                return found.ok ? { ...found, executionUserId: member.user.id } : found;
            },
            store,
        });
    const stubbed: TaskCallerOf = async (token) => {
        if (token === 'gwt_TASK') {
            return {
                ok: true,
                caller: {
                    ...member,
                    scopes: ['factory:read', 'factory:write'],
                    task: { jobId: JOB, rootJobId: JOB, claimSeq: 1, kind: 'coordinator', delegation: true },
                },
            };
        }
        if (token === 'gwt_REPO')
            return { ok: false, reason: 'forbidden', message: 'No board for this task', code: 'FORBIDDEN' };
        if (token === 'gwt_WAIT') return { ok: false, reason: 'pending' };
        return TASK_REPLY;
    };
    const oauth: Pick<OAuthStore, 'findAccessToken'> = {
        async findAccessToken(hash): Promise<McpCaller | null> {
            if (hash.toString('hex') !== hashToken(MAT).toString('hex')) return null;
            return { ...member, scopes: ['factory:read'], clientId: 'client-1', resource, familyId: 'family-1' };
        },
    };
    const config = testConfig({
        auth: over.local ? { mode: 'none' } : githubAuth({ publicUrl }),
        port,
        mcp: { enabled: true, resource, trustedOrigins: [TRUSTED] },
    });
    const app = track(
        await buildApp({
            config,
            orgs: staticRegistry({ config, telemetry: stubTelemetryClient() }),
            store: telemetryStoreStub(),
            auth: store,
            oauth: oauth as OAuthStore,
            taskCallerOf: fromAttempts ?? stubbed,
        })
    );
    await app.listen({ port, host: LOCALHOST });
    return { port, url: new URL(resource) };
}

const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
};

/** A raw POST, so a test controls `Host`. */
const post = (port: number, headers: Record<string, string>): Promise<{ status: number; text: string }> =>
    new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                host: LOCALHOST,
                port,
                path: '/api/mcp',
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    ...headers,
                },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString() }));
            }
        );
        req.on('error', reject);
        req.end(JSON.stringify(initialize));
    });

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('the task principal on the MCP endpoint', () => {
    it('lists only the orchestration tools to a repository-free task', async () => {
        const board = await boot();
        const client = new Client({ name: 'task', version: '1' });
        await client.connect(
            new StreamableHTTPClientTransport(board.url, { requestInit: { headers: bearer('gwt_TASK') } })
        );
        // A coordinator has no branch, so no pull request of its own to publish.
        const expected = TOOLS.filter(
            (tool) => ORCHESTRATION_TOOL_NAMES.includes(tool.name) && tool.name !== 'publish_pull_request'
        ).map((tool) => tool.name);
        expect(expected).toHaveLength(20);
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(expected);
        await client.close();
    });

    it('answers a task that may not use the board 403 with the reason', async () => {
        const board = await boot();
        const reply = await post(board.port, bearer('gwt_REPO'));
        expect(reply.status).toBe(HTTP_FORBIDDEN);
        expect(JSON.parse(reply.text).error).toBe('No board for this task');
    });

    it('answers an unknown gwt_ 401 and a lease mid-takeover 503', async () => {
        const board = await boot();
        expect((await post(board.port, bearer('gwt_GONE'))).status).toBe(HTTP_UNAUTHORIZED);
        expect((await post(board.port, bearer('gwt_WAIT'))).status).toBe(HTTP_SERVICE_UNAVAILABLE);
    });

    it('skips the Origin and Host check for a task bearer only', async () => {
        const board = await boot();
        const host = { host: 'factory-board.internal:8080' };
        expect((await post(board.port, { ...host, ...bearer('gwt_TASK') })).status).toBe(HTTP_OK);
        const refused = await post(board.port, { ...host, ...bearer(MAT) });
        expect(refused.status).toBe(HTTP_FORBIDDEN);
        expect(JSON.parse(refused.text).error).toBe('Origin or host not allowed');
    });
});

const attemptOf =
    (answers: Record<string, Awaited<ReturnType<AttemptOfGatewayToken>>>): AttemptOfGatewayToken =>
    async (token) =>
        answers[token] ?? { ok: false, pending: false };

const attempt = (over: Partial<GatewayAttempt>): Awaited<ReturnType<AttemptOfGatewayToken>> => ({
    ok: true,
    orgId: ORG,
    jobId: JOB,
    rootJobId: 'root-1',
    repo: null,
    rootRepo: null,
    executionUserId: 'U1',
    claimSeq: 1,
    review: false,
    isReplay: false,
    readOnlyRun: false,
    delegation: true,
    agent: false,
    subtask: false,
    ...over,
});

/** One task token per kind of run, as the attempt lookup answers it. */
const tokenOf = (kind: string) => `gwt_${kind.padEnd(43, '_')}`;
const RUNS: Record<string, Awaited<ReturnType<AttemptOfGatewayToken>>> = {
    coordinator: attempt({}),
    replay: attempt({ isReplay: true }),
    review: attempt({ review: true }),
    replay_review: attempt({ review: true, isReplay: true }),
    agent: attempt({ agent: true }),
    read_only: attempt({ readOnlyRun: true }),
    delegation_off: attempt({ delegation: false }),
    agent_replay: attempt({ agent: true, isReplay: true }),
    agent_with_repo: attempt({ agent: true, repo: 'acme/web', rootRepo: 'acme/web' }),
    task: attempt({ repo: 'acme/web', rootRepo: 'acme/web' }),
    subtask: attempt({ repo: 'acme/web', rootRepo: 'acme/web', subtask: true, readOnlyRun: true }),
    subtask_without_repo: attempt({ subtask: true, readOnlyRun: true }),
    ended: { ok: false, pending: false },
    moving: { ok: false, pending: true },
};
const lookup: AttemptOfGatewayToken = async (token) => {
    const kind = Object.keys(RUNS).find((name) => tokenOf(name) === token);
    if (!kind) throw new Error('the database is down');
    return RUNS[kind]!;
};
const READS = [
    'get_task',
    'get_task_result',
    'list_executors',
    'list_questions',
    'list_repos',
    'list_subagents',
    'list_tasks',
    'preflight_task',
    'read_artifact',
    'read_result',
    'wait_task',
];
const WRITES = [
    'answer_question',
    'await_children',
    'create_task',
    'follow_up_task',
    'publish_artifact',
    'retry_task',
    'start_subtask',
    'stop_task',
    'submit_result',
];

describe('which run may use the board, through the gateway and the board', () => {
    const closers: (() => Promise<void>)[] = [];
    afterEach(async () => {
        for (const close of closers.splice(0)) await close();
    });

    /** A runner's way in: the real gateway in front of the real board. Only the attempt lookup is faked. */
    async function runner() {
        const board = await boot({ attempts: lookup });
        const gateway = await startGatewayApp({
            routes: [bellowsRoute],
            attemptOfGatewayToken: lookup,
            config: { ...GATEWAY_TEST_CONFIG, boardUrl: `http://${LOCALHOST}:${board.port}` },
        });
        closers.push(gateway.close);
        const doors = { gateway: new URL(`${gateway.url}/bellows/mcp`), board: board.url };
        const connect = async (kind: string, door: keyof typeof doors = 'gateway') => {
            const client = new Client({ name: 'task', version: '1' });
            await client.connect(
                new StreamableHTTPClientTransport(doors[door], { requestInit: { headers: bearer(tokenOf(kind)) } })
            );
            closers.push(() => client.close());
            return client;
        };
        const bodyOf = async (kind: string, door: keyof typeof doors) => {
            const reply = await fetch(doors[door], {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    ...bearer(tokenOf(kind)),
                },
                body: JSON.stringify(initialize),
            });
            return (await reply.json()) as { code?: string; retryable?: boolean; error?: string };
        };
        const statusOf = async (kind: string, door: keyof typeof doors) => {
            const reply = await fetch(doors[door], {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    ...bearer(tokenOf(kind)),
                },
                body: JSON.stringify(initialize),
            });
            await reply.text();
            return reply.status;
        };
        return { connect, statusOf, bodyOf };
    }
    const namesOf = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name).sort();

    it.each([
        ['coordinator', HTTP_OK],
        ['replay', HTTP_OK],
        ['review', HTTP_FORBIDDEN],
        ['replay_review', HTTP_FORBIDDEN],
        ['agent', HTTP_FORBIDDEN],
        ['agent_replay', HTTP_FORBIDDEN],
        ['agent_with_repo', HTTP_FORBIDDEN],
        ['read_only', HTTP_FORBIDDEN],
        ['delegation_off', HTTP_OK],
        ['task', HTTP_OK],
        ['subtask', HTTP_FORBIDDEN],
        ['subtask_without_repo', HTTP_FORBIDDEN],
        ['ended', HTTP_UNAUTHORIZED],
        ['moving', HTTP_SERVICE_UNAVAILABLE],
        ['unreadable', HTTP_SERVICE_UNAVAILABLE],
    ])('answers a %s run %i at the gateway and at the board', async (kind, status) => {
        const { statusOf } = await runner();
        expect([await statusOf(kind, 'gateway'), await statusOf(kind, 'board')]).toEqual([status, status]);
    });

    it('puts the setting on the principal, and off admits a coordinator at both doors (judged at the calls)', async () => {
        const store = memoryAuthStore();
        const executionUserId = store.seedMember(ORG, 'octocat', 'member').user.id;
        const check = await createTaskCallerOf({
            attemptOf: async () => attempt({ delegation: false, executionUserId }),
            store,
        })(tokenOf('delegation_off'));
        expect(check).toMatchObject({ ok: true, caller: { task: { kind: 'coordinator', delegation: false } } });
        const on = await createTaskCallerOf({
            attemptOf: async () => attempt({ executionUserId }),
            store,
        })(tokenOf('coordinator'));
        expect(on).toMatchObject({ ok: true, caller: { task: { delegation: true } } });
    });

    it.each(['gateway', 'board'] as const)(
        'answers a failed setting read UNAVAILABLE (503), never a refusal, at the %s',
        async (door) => {
            const { bodyOf } = await runner();
            expect(await bodyOf('unreadable', door)).toMatchObject({ code: 'UNAVAILABLE' });
        }
    );

    it('offers a coordinator reads and writes, and a replay only reads', async () => {
        const { connect } = await runner();
        expect(await namesOf(await connect('coordinator'))).toEqual([...READS, ...WRITES].sort());
        expect(await namesOf(await connect('replay'))).toEqual(READS);
    });

    it.each([
        ['replay', WRITES],
        ['coordinator', ['edit_task', 'archive_task', 'invoke_agent', 'list_agents']],
    ])('refuses a %s the tools it is not offered, called by name', async (kind, tools) => {
        const { connect } = await runner();
        const client = await connect(kind);
        for (const name of tools) {
            const called = await client.callTool({ name, arguments: {} }).then(
                (result) => JSON.stringify(result),
                (error: unknown) => String(error)
            );
            expect(called, name).toMatch(/not found/i);
        }
    });

    it.each([
        ['with sign-in', false],
        ['with sign-in off', true],
    ])('refuses a task token on every other route, %s', async (_mode, local) => {
        const board = await boot({ attempts: lookup, local });
        const call = async (headers: Record<string, string>) =>
            (await fetch(`http://${LOCALHOST}:${board.port}/api/tokens`, { headers })).status;
        const token = tokenOf('coordinator');
        expect(await call(bearer(token))).toBe(HTTP_UNAUTHORIZED);
        expect(await call({ 'x-api-key': token })).toBe(HTTP_UNAUTHORIZED);
        expect(await call({ 'x-factory-gateway-token': token })).toBe(HTTP_UNAUTHORIZED);
        // Without the token, the open local mode lets the same call past the gate.
        if (local) expect(await call({})).not.toBe(HTTP_UNAUTHORIZED);
    });
});

describe('createTaskCallerOf', () => {
    it('maps an attempt to a task caller, refusing saved agents, reviews and unknown attempts', async () => {
        const store = memoryAuthStore();
        const member = store.seedMember(ORG, 'octocat', 'member');
        const resolve = createTaskCallerOf({
            attemptOf: attemptOf({
                free: attempt({ executionUserId: member.user.id }),
                bound: attempt({ rootRepo: 'acme/web', executionUserId: member.user.id }),
                agent: attempt({ agent: true, executionUserId: member.user.id }),
                review: attempt({ review: true, executionUserId: member.user.id }),
                replay: attempt({ isReplay: true, executionUserId: member.user.id }),
                wait: { ok: false, pending: true },
                stranger: attempt({ executionUserId: 'U2' }),
            }),
            store,
        });
        expect(await resolve('free')).toEqual({
            ok: true,
            caller: {
                ...member,
                scopes: ['factory:read', 'factory:write'],
                task: { jobId: JOB, rootJobId: 'root-1', claimSeq: 1, kind: 'coordinator', delegation: true },
            },
        });
        expect(await resolve('bound')).toMatchObject({ ok: true, caller: { task: { kind: 'task' } } });
        expect(await resolve('agent')).toMatchObject({ ok: false, reason: 'forbidden' });
        expect(await resolve('review')).toMatchObject({ ok: false, reason: 'forbidden' });
        expect(await resolve('replay')).toMatchObject({ ok: true, caller: { scopes: ['factory:read'] } });
        expect(await resolve('wait')).toEqual({ ok: false, reason: 'pending' });
        expect(await resolve('gone')).toEqual({ ok: false, reason: 'unknown' });
        expect(await resolve('stranger')).toEqual({ ok: false, reason: 'unknown' });
    });
});

describe('a task that has a repository, and a subtask (204)', () => {
    const task = attempt({ repo: 'acme/web', rootRepo: 'acme/web' });

    it('refuses a subtask with and without a repository, with its own text, whichever check comes first', async () => {
        for (const over of [{ rootRepo: 'acme/web' }, { rootRepo: null }]) {
            for (const readOnlyRun of [true, false]) {
                const access = boardAccessOf({
                    ...(attempt({ subtask: true, readOnlyRun, ...over }) as GatewayAttempt),
                });
                expect(access).toMatchObject({ ok: false, code: 'FORBIDDEN' });
            }
        }
        const sealed = boardAccessOf(attempt({ subtask: true, readOnlyRun: false }) as GatewayAttempt);
        expect(sealed).toMatchObject({ message: 'A subtask may not call the board' });
    });

    it('admits a task that has a repository as one that starts tasks and subtasks, a subtask, an agent and a review stay refused', () => {
        expect(boardAccessOf(task as GatewayAttempt)).toEqual({ ok: true, readOnly: false, role: 'task' });
        expect(boardAccessOf(attempt({ subtask: true }) as GatewayAttempt)).toMatchObject({ ok: false });
        expect(boardAccessOf(attempt({ agent: true, rootRepo: 'acme/web' }) as GatewayAttempt)).toMatchObject({
            ok: false,
        });
        expect(boardAccessOf(attempt({ review: true, rootRepo: 'acme/web' }) as GatewayAttempt)).toMatchObject({
            ok: false,
        });
    });

    it('a coordinator and a repository task are offered the question tools, a replay only the list', async () => {
        const member = memoryAuthStore().seedMember(ORG, 'octocat', 'member');
        const asTask = (kind: 'coordinator' | 'task', scopes: ('factory:read' | 'factory:write')[]) => ({
            ...member,
            scopes,
            task: { jobId: JOB, rootJobId: JOB, claimSeq: 1, kind, delegation: true },
        });
        const names = (caller: Parameters<typeof toolsForCaller>[0]) => toolsForCaller(caller).map((tool) => tool.name);
        const both = ['list_questions', 'answer_question'];
        for (const kind of ['coordinator', 'task'] as const) {
            expect(names(asTask(kind, ['factory:read', 'factory:write']))).toEqual(expect.arrayContaining(both));
        }
        // A replay holds the read scope alone: it may see a question and answers none.
        const replay = names(asTask('coordinator', ['factory:read']));
        expect(replay).toContain('list_questions');
        expect(replay).not.toContain('answer_question');
    });

    it('offers a running task executors and subagents, and never saved agents', () => {
        const member = memoryAuthStore().seedMember(ORG, 'octocat', 'member');
        const asTask = (kind: 'coordinator' | 'task', scopes: ('factory:read' | 'factory:write')[]) => ({
            ...member,
            scopes,
            task: { jobId: JOB, rootJobId: JOB, claimSeq: 1, kind, delegation: true },
        });
        for (const caller of [
            asTask('coordinator', ['factory:read', 'factory:write']),
            asTask('task', ['factory:read', 'factory:write']),
            asTask('coordinator', ['factory:read']),
        ]) {
            const names = toolsForCaller(caller).map((tool) => tool.name);
            expect(names).toEqual(expect.arrayContaining(['list_executors', 'list_subagents']));
            for (const agentTool of ['list_agents', 'invoke_agent']) expect(names).not.toContain(agentTool);
        }
    });

    it('offers a task with a repository the tools of a coordinator and publish_pull_request, and a person neither start_subtask nor await_children', () => {
        const member = memoryAuthStore().seedMember(ORG, 'octocat', 'member');
        const asTask = (kind: 'coordinator' | 'task') => ({
            ...member,
            scopes: ['factory:read', 'factory:write'] as const,
            task: { jobId: JOB, rootJobId: JOB, claimSeq: 1, kind, delegation: true },
        });
        const names = (caller: Parameters<typeof toolsForCaller>[0]) => toolsForCaller(caller).map((tool) => tool.name);
        expect(names(asTask('task'))).toEqual(expect.arrayContaining(['create_task', 'start_subtask']));
        expect(names(asTask('task'))).toEqual([...names(asTask('coordinator')), 'publish_pull_request'].sort());
        expect(names(asTask('coordinator'))).not.toContain('publish_pull_request');
        expect(names(member)).not.toContain('publish_pull_request');
        expect(names(asTask('coordinator'))).toEqual(expect.arrayContaining(['create_task', 'start_subtask']));
        expect(names(member)).not.toContain('start_subtask');
        // A request is awaited by the task that asked for it: a person has no run.
        expect(names(asTask('coordinator'))).toContain('await_children');
        expect(names(asTask('task'))).toContain('await_children');
        expect(names(member)).not.toContain('await_children');
        // The whole list a task may use, written down once: a change to it is a decision.
        expect(names(asTask('task')).sort()).toEqual([
            'answer_question',
            'await_children',
            'create_task',
            'follow_up_task',
            'get_task',
            'get_task_result',
            'list_executors',
            'list_questions',
            'list_repos',
            'list_subagents',
            'list_tasks',
            'preflight_task',
            'publish_artifact',
            'publish_pull_request',
            'read_artifact',
            'read_result',
            'retry_task',
            'start_subtask',
            'stop_task',
            'submit_result',
            'wait_task',
        ]);
        // Every other tool a coordinator has, a task has: follow up, retry, stop, wait and read its result.
        for (const name of ['follow_up_task', 'retry_task', 'stop_task', 'wait_task', 'get_task_result']) {
            expect(names(asTask('task'))).toContain(name);
        }
    });
});
