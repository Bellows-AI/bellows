import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';
import type { McpCaller, OAuthStore } from '../src/auth/oauth-store.js';
import { hashToken } from '../src/auth/session.js';
import { createTaskCallerOf, type TaskCallerOf } from '../src/auth/task-caller.js';
import type { AttemptOfGatewayToken, GatewayAttempt } from '../src/db/attempt-of-gateway-token.js';
import { ORCHESTRATION_TOOL_NAMES, toolsFor } from '../src/mcp/registry.js';
import { registerAuthArea } from '../src/areas/auth.js';
import { registerMcpArea } from '../src/areas/mcp.js';
import { registerMiscArea } from '../src/areas/misc.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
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

async function boot(): Promise<{ port: number; url: URL }> {
    const port = await freePort();
    const publicUrl = `http://${LOCALHOST}:${port}`;
    const resource = `${publicUrl}/api/mcp`;
    const store = memoryAuthStore();
    const member = store.seedMember(ORG, 'octocat', 'member');
    const taskCallerOf: TaskCallerOf = async (token) => {
        if (token === 'gwt_TASK') {
            return {
                ok: true,
                caller: { ...member, scopes: ['factory:read', 'factory:write'], task: { jobId: JOB, rootJobId: JOB } },
            };
        }
        if (token === 'gwt_REPO') return { ok: false, reason: 'repo-bound' };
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
        auth: githubAuth({ publicUrl }),
        port,
        mcp: { enabled: true, resource, trustedOrigins: [TRUSTED] },
        batches: { enabled: true },
    });
    const app = track(
        await buildApp({
            config,
            orgs: staticRegistry({ config, telemetry: stubTelemetryClient() }),
            store: telemetryStoreStub(),
            auth: store,
            oauth: oauth as OAuthStore,
            taskCallerOf,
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
        const expected = toolsFor(true)
            .filter((tool) => ORCHESTRATION_TOOL_NAMES.includes(tool.name))
            .map((tool) => tool.name);
        expect(expected).toHaveLength(9);
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(expected);
        await client.close();
    });

    it('refuses a gwt_ whose thread has a repository with 403', async () => {
        const board = await boot();
        const reply = await post(board.port, bearer('gwt_REPO'));
        expect(reply.status).toBe(HTTP_FORBIDDEN);
        expect(JSON.parse(reply.text).error).toBe('Only a repository-free task may call the board');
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
    ...over,
});

describe('createTaskCallerOf', () => {
    it('maps an attempt to a task caller, refusing repository-bound and unknown attempts', async () => {
        const store = memoryAuthStore();
        const member = store.seedMember(ORG, 'octocat', 'member');
        const resolve = createTaskCallerOf({
            attemptOf: attemptOf({
                free: attempt({ executionUserId: member.user.id }),
                bound: attempt({ rootRepo: 'acme/web', executionUserId: member.user.id }),
                wait: { ok: false, pending: true },
                stranger: attempt({ executionUserId: 'U2' }),
            }),
            store,
        });
        expect(await resolve('free')).toEqual({
            ok: true,
            caller: { ...member, scopes: ['factory:read', 'factory:write'], task: { jobId: JOB, rootJobId: 'root-1' } },
        });
        expect(await resolve('bound')).toEqual({ ok: false, reason: 'repo-bound' });
        expect(await resolve('wait')).toEqual({ ok: false, reason: 'pending' });
        expect(await resolve('gone')).toEqual({ ok: false, reason: 'unknown' });
        expect(await resolve('stranger')).toEqual({ ok: false, reason: 'unknown' });
    });
});
