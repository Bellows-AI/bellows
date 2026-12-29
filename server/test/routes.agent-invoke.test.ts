import { type AgentView, ERROR_CODES } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { createBaseApp } from '../src/app-base.js';
import type { AppConfig } from '../src/config.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import type { OrgRuntime } from '../src/orgs.js';
import { agentInvokeRoutes } from '../src/routes/agent-invoke.js';
import { agentRoutes } from '../src/routes/agents.js';
import { agentViewOf, NOW, stubInvokeAgents, stubInvokeJobs, stubInvokeReplies } from './helpers-agent-invoke.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { memoryEnvVarStore } from './helpers-env-var-store.js';
import {
    HTTP_ACCEPTED,
    HTTP_BAD_REQUEST,
    HTTP_CONFLICT,
    HTTP_NOT_FOUND,
    HTTP_OK,
    HTTP_SERVICE_UNAVAILABLE,
    HTTP_UNPROCESSABLE,
    trackApps,
} from './helpers-http.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';

/** Offline: the HTTP contract of the invoke and invocation routes over in-memory store doubles. */

const track = trackApps();
const ORG = 'test-org';
const ORIGIN = 'https://board.example.test';
const WEB = { owner: 'acme', name: 'web' };
const API = { owner: 'acme', name: 'api' };
const RUN_URL = 'https://github.com/acme/web/actions/runs/9';

const configOf = (over: Partial<AppConfig> = {}) =>
    testConfig({
        auth: githubAuth(),
        integrations: { callbackOrigin: ORIGIN, jira: null, linear: null },
        ...over,
    });

/** `configFor` only, recording each call: a usable claude-code profile for every name. */
function stubExecutors() {
    const stub = {
        calls: 0,
        async configFor() {
            stub.calls += 1;
            return { type: 'claude-code', config: {}, suspended: false, gateFixRounds: 0, runnerClass: null };
        },
    };
    return stub as unknown as NonNullable<OrgRuntime['userExecutors']> & typeof stub;
}

async function boot(
    parts: {
        agents?: AgentView[];
        config?: AppConfig;
        tracked?: { owner: string; name: string }[];
        envVars?: OrgRuntime['envVars'];
        branchHead?: OrgRuntime['branchHead'];
        agentReplies?: OrgRuntime['agentReplies'];
    } = {}
) {
    const auth = memoryAuthStore();
    const member = auth.seedMember(ORG, 'octocat');
    const config = parts.config ?? configOf();
    const views = parts.agents ?? [agentViewOf()];
    const agent = views[0] as AgentView;
    const agents = stubInvokeAgents(...views);
    const jobs = stubInvokeJobs();
    const executors = stubExecutors();
    const registry = staticRegistry({
        config,
        agents,
        jobs,
        agentReplies: parts.agentReplies ?? stubInvokeReplies(),
        userExecutors: executors,
        envVars: parts.envVars,
        branchHead: parts.branchHead,
        repos: staticRepoSource(parts.tracked ?? [WEB, API]),
        telemetry: stubTelemetryClient(),
    });
    const app = await createBaseApp({ config, auth });
    await app.register(agentRoutes({ orgs: registry }));
    await app.register(agentInvokeRoutes({ orgs: registry, publicUrl: config.integrations.callbackOrigin }));
    track(app);
    return { app, auth, member, agent, jobs, executors, cookie: await signedIn(auth, member) };
}

const invokePath = (agent: AgentView) => `/api/agents/${agent.id}/invoke`;

describe('POST /api/agents/:id/invoke', () => {
    it('answers 202 with the invocation, the task and its link', async () => {
        const { app, member, agent, jobs, cookie } = await boot();
        const response = await app.inject({
            method: 'POST',
            url: invokePath(agent),
            payload: { input: { issue: 'x' }, dedupe_key: 'k1' },
            headers: { cookie },
        });
        expect(response.statusCode).toBe(HTTP_ACCEPTED);
        const body = response.json();
        expect(body).toMatchObject({ url: `${ORIGIN}/tasks/${body.task_id}` });
        expect(body.invocation_id).toBeTruthy();
        expect(jobs.invoked[0]).toMatchObject({
            source: 'ui',
            createdBy: member.user.id,
            actor: { kind: 'user', userId: member.user.id, login: member.user.login },
        });
    });

    it('derives the source and actor from the credential', async () => {
        const { app, auth, member, agent, jobs, cookie } = await boot();
        const personal = auth.seedAccessToken(ORG, 'personal', { userId: member.user.id });
        const agentToken = auth.seedAgentToken(ORG, agent.id, { label: 'ci' });
        const post = (headers: Record<string, string>, key: string) =>
            app.inject({
                method: 'POST',
                url: invokePath(agent),
                payload: { input: { issue: 'x' }, dedupe_key: key, source: 'ui', actor: { kind: 'x' } },
                headers,
            });
        for (const [headers, key] of [
            [{ cookie }, 'a'],
            [{ authorization: `Bearer ${personal}` }, 'b'],
            [{ authorization: `Bearer ${agentToken}` }, 'c'],
        ] as const) {
            expect((await post({ ...headers }, key)).statusCode).toBe(HTTP_ACCEPTED);
        }
        expect(jobs.invoked.map((i) => i.source)).toEqual(['ui', 'api', 'github_action']);
        const [, , byToken] = jobs.invoked;
        expect(byToken).toMatchObject({ createdBy: null, actor: { kind: 'agent_token', label: 'ci' } });
        expect(byToken!.actor).toHaveProperty('tokenId');
    });

    it('replays a repeated call and refuses a changed one', async () => {
        const { app, agent, executors, cookie } = await boot();
        const post = (input: Record<string, string>) =>
            app.inject({
                method: 'POST',
                url: invokePath(agent),
                payload: { input, dedupe_key: 'k1' },
                headers: { cookie },
            });
        const first = await post({ issue: 'x' });
        const callsAfterFirst = executors.calls;
        const again = await post({ issue: 'x' });
        expect(again.statusCode).toBe(HTTP_OK);
        expect(again.json()).toMatchObject({
            invocation_id: first.json().invocation_id,
            task_id: first.json().task_id,
            replayed: true,
        });
        expect(executors.calls).toBe(callsAfterFirst);
        const changed = await post({ issue: 'y' });
        expect(changed.statusCode).toBe(HTTP_CONFLICT);
        expect(changed.json().code).toBe(ERROR_CODES.DEDUPE_KEY_REUSED);
    });

    it('takes a revision for a read-only agent, and refuses it for any other', async () => {
        const revision = 'a'.repeat(40);
        const readOnly = await boot({ agents: [agentViewOf({ access: 'read' })] });
        const post = (on: Awaited<ReturnType<typeof boot>>, payload: object) =>
            on.app.inject({
                method: 'POST',
                url: invokePath(on.agent),
                payload: { input: { issue: 'x' }, ...payload },
                headers: { cookie: on.cookie },
            });
        const first = await post(readOnly, { revision, dedupe_key: 'k1' });
        expect(first.statusCode).toBe(HTTP_ACCEPTED);
        expect(readOnly.jobs.invoked[0]).toMatchObject({ revision });
        expect((await post(readOnly, { revision, dedupe_key: 'k1' })).json()).toMatchObject({ replayed: true });
        const other = await post(readOnly, { revision: 'b'.repeat(40), dedupe_key: 'k1' });
        expect([other.statusCode, other.json().code]).toEqual([HTTP_CONFLICT, ERROR_CODES.DEDUPE_KEY_REUSED]);
        expect((await post(readOnly, { revision: 'main' })).json().code).toBe('BAD_REVISION');

        const writable = await boot();
        const refused = await post(writable, { revision });
        expect([refused.statusCode, refused.json().code]).toEqual([400, 'BAD_REVISION']);
        expect(writable.jobs.invoked).toHaveLength(0);
        expect((await post(writable, {})).statusCode).toBe(HTTP_ACCEPTED);
        expect(writable.jobs.invoked[0]).toMatchObject({ revision: null });
    });

    it('changes neither the workflow, the executor nor the access an invocation names', async () => {
        const on = await boot({ agents: [agentViewOf({ access: 'read' })] });
        const response = await on.app.inject({
            method: 'POST',
            url: invokePath(on.agent),
            payload: { input: { issue: 'x' }, access: 'write', executor: 'other', workflow: 'w', workflowId: 'w' },
            headers: { cookie: on.cookie },
        });
        expect(response.statusCode).toBe(HTTP_ACCEPTED);
        expect(on.jobs.invoked[0]).toMatchObject({ workflow: null, snapshot: { executor: 'default', workflow: null } });
        expect(JSON.stringify(on.jobs.invoked[0])).not.toContain('other');
    });

    it('maps every refusal to its status and code', async () => {
        const disabled = agentViewOf({ slug: 'off', enabled: false });
        const first = agentViewOf();
        const { app, auth, agent, cookie } = await boot({ agents: [first, disabled] });
        const agentToken = auth.seedAgentToken(ORG, agent.id);
        const call = (url: string, payload: Record<string, unknown>, headers: Record<string, string> = { cookie }) =>
            app.inject({ method: 'POST', url, payload, headers });
        const known = `/api/agents/${agent.id}/invoke`;
        const cases: [Awaited<ReturnType<typeof call>>, number, string][] = [
            [await call(known, { input: { issue: 5 } }), HTTP_BAD_REQUEST, 'BAD_AGENT_INPUT'],
            [await call(known, { dedupe_key: '' }), HTTP_BAD_REQUEST, 'BAD_DEDUPE_KEY'],
            [await call(known, { repo: 'acme/other', dedupe_key: 'k' }), HTTP_BAD_REQUEST, 'AGENT_REPO_NOT_ALLOWED'],
            [await call(known, { reply: { github_pr: 'bad' }, dedupe_key: 'k' }), HTTP_BAD_REQUEST, 'BAD_REPLY_TARGET'],
            [await call('/api/agents/off/invoke', { input: { issue: 'x' } }), HTTP_CONFLICT, 'AGENT_DISABLED'],
            [
                await call('/api/agents/00000000-0000-4000-8000-000000000000/invoke', {}),
                HTTP_NOT_FOUND,
                'UNKNOWN_AGENT',
            ],
            [
                await call(known, { input: { issue: 'x' } }, { authorization: `Bearer ${agentToken}` }),
                HTTP_BAD_REQUEST,
                'BAD_DEDUPE_KEY',
            ],
        ];
        for (const [response, status, code] of cases) {
            expect(response.statusCode, code).toBe(status);
            expect(response.json().code).toBe(code);
        }
    });

    it('runs the launch preflight as the bot before committing', async () => {
        const post = (app: Awaited<ReturnType<typeof boot>>['app'], agent: AgentView, cookie: string, extra = {}) =>
            app.inject({
                method: 'POST',
                url: invokePath(agent),
                payload: { input: { issue: 'x' }, dedupe_key: 'k', ...extra },
                headers: { cookie },
            });

        const untracked = await boot({ tracked: [API] });
        const a = await post(untracked.app, untracked.agent, untracked.cookie);
        expect([a.statusCode, a.json().code]).toEqual([HTTP_BAD_REQUEST, 'UNKNOWN_REPO']);
        expect(untracked.jobs.invoked).toHaveLength(0);

        const asked: (string | null)[] = [];
        const envVars = memoryEnvVarStore();
        const recording = {
            ...envVars,
            namesFor: async (target: { userId: string | null; repo: string | null }) => {
                asked.push(target.userId);
                return [];
            },
        } as unknown as OrgRuntime['envVars'];
        const cloud = await boot({ config: configOf({ deploymentMode: 'cloud' }), envVars: recording });
        const b = await post(cloud.app, cloud.agent, cloud.cookie);
        expect([b.statusCode, b.json().code]).toEqual([HTTP_CONFLICT, 'NO_MODEL']);
        expect(asked[0]).toBe(cloud.agent.botUserId);
        expect(asked[0]).not.toBe(cloud.member.user.id);
        expect(cloud.jobs.invoked).toHaveLength(0);

        const noBranch = await boot({ branchHead: async () => null });
        const c = await post(noBranch.app, noBranch.agent, noBranch.cookie, { base_branch: 'gone' });
        expect([c.statusCode, c.json().code]).toEqual([HTTP_UNPROCESSABLE, 'UNKNOWN_BASE_BRANCH']);
        expect(noBranch.jobs.invoked).toHaveLength(0);

        const reply = await boot({ tracked: [WEB] });
        const d = await post(reply.app, reply.agent, reply.cookie, { reply: { github_pr: 'acme/api#7' } });
        expect([d.statusCode, d.json().code]).toEqual([HTTP_BAD_REQUEST, 'UNKNOWN_REPO']);
        expect(reply.jobs.invoked).toHaveLength(0);
    });

    it('keeps the Action run url only for an agent token', async () => {
        const { app, auth, agent, jobs, cookie } = await boot();
        const agentToken = auth.seedAgentToken(ORG, agent.id);
        const post = (headers: Record<string, string>, key: string, url: string) =>
            app.inject({
                method: 'POST',
                url: invokePath(agent),
                payload: { input: { issue: 'x' }, dedupe_key: key, source_url: url },
                headers,
            });
        expect((await post({ cookie }, 'm', RUN_URL)).statusCode).toBe(HTTP_ACCEPTED);
        const bearer = { authorization: `Bearer ${agentToken}` };
        expect((await post(bearer, 't', RUN_URL)).statusCode).toBe(HTTP_ACCEPTED);
        const other = await post(bearer, 'o', 'https://github.com/acme/other/actions/runs/9');
        expect([other.statusCode, other.json().code]).toEqual([HTTP_BAD_REQUEST, 'BAD_SOURCE_URL']);
        expect(jobs.invoked.map((i) => i.sourceRef)).toEqual([null, RUN_URL]);
    });

    it('ignores the Idempotency-Key header', async () => {
        const { app, agent, cookie } = await boot();
        const post = (key: string, header: string) =>
            app.inject({
                method: 'POST',
                url: invokePath(agent),
                payload: { input: { issue: 'x' }, dedupe_key: key },
                headers: { cookie, 'idempotency-key': header },
            });
        const first = await post('k1', 'a');
        const second = await post('k1', 'b');
        const third = await post('k2', 'a');
        expect(first.statusCode).toBe(HTTP_ACCEPTED);
        expect(second.statusCode).toBe(HTTP_OK);
        expect(second.json()).toMatchObject({ replayed: true, invocation_id: first.json().invocation_id });
        expect(third.statusCode).toBe(HTTP_ACCEPTED);
        expect(third.json().invocation_id).not.toBe(first.json().invocation_id);
    });

    it('lists the input keys the agent does not declare', async () => {
        const { app, agent, cookie } = await boot();
        const post = (input: Record<string, string>, key: string) =>
            app.inject({
                method: 'POST',
                url: invokePath(agent),
                payload: { input, dedupe_key: key },
                headers: { cookie },
            });
        expect((await post({ issue: 'x', pr_title: 'y' }, 'a')).json().ignored_keys).toEqual(['pr_title']);
        expect(await post({ issue: 'x' }, 'b').then((r) => r.json())).not.toHaveProperty('ignored_keys');
    });
});

describe('the invocation reads', () => {
    const get = (app: Awaited<ReturnType<typeof boot>>['app'], url: string, cookie: string) =>
        app.inject({ method: 'GET', url, headers: { cookie } });

    it('reads one invocation with status, summary, pull request and reply', async () => {
        const { app, agent, jobs, cookie } = await boot();
        const row = jobs.seed(agent.id, {
            source: 'github_action',
            sourceRef: 'https://github.com/acme/web/actions/runs/1',
        });
        const response = await get(app, `/api/agents/${agent.id}/invocations/${row.id}`, cookie);
        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toEqual({
            invocation_id: row.id,
            agent_id: agent.id,
            status: 'succeeded',
            source: 'github_action',
            source_ref: 'https://github.com/acme/web/actions/runs/1',
            task_id: row.rootJobId,
            url: `${ORIGIN}/tasks/${row.rootJobId}`,
            summary: 'Done',
            pr_url: 'https://github.com/acme/web/pull/3',
            reply: {
                state: 'delivered',
                comment_url: 'https://github.com/acme/web/pull/3#issuecomment-1',
                error: null,
                version: 2,
                posted_version: 2,
                updated_at: NOW,
            },
            created_at: row.createdAt,
        });
    });

    it('lists invocations newest first with a keyset cursor', async () => {
        const { app, agent, jobs, cookie } = await boot();
        const [oldest, middle, newest] = [jobs.seed(agent.id), jobs.seed(agent.id), jobs.seed(agent.id)];
        const base = `/api/agents/${agent.id}/invocations`;
        const page = await get(app, `${base}?limit=2`, cookie);
        expect(page.json().invocations.map((i: { invocation_id: string }) => i.invocation_id)).toEqual([
            newest!.id,
            middle!.id,
        ]);
        expect(page.json().next_before).toBe(middle!.id);
        const rest = await get(app, `${base}?limit=2&before=${page.json().next_before}`, cookie);
        expect(rest.json().invocations.map((i: { invocation_id: string }) => i.invocation_id)).toEqual([oldest!.id]);
        expect(rest.json().next_before).toBeNull();
        for (const limit of ['0', '51']) {
            const bad = await get(app, `${base}?limit=${limit}`, cookie);
            expect([bad.statusCode, bad.json().code]).toEqual([HTTP_BAD_REQUEST, 'BAD_LIMIT']);
        }
        const notUuid = await get(app, `${base}?before=x`, cookie);
        expect([notUuid.statusCode, notUuid.json().code]).toEqual([HTTP_BAD_REQUEST, 'BAD_ID']);
    });

    it('answers 404 for an invocation of another agent', async () => {
        const other = agentViewOf({ slug: 'other' });
        const mine = agentViewOf();
        const { app, agent, jobs, cookie } = await boot({ agents: [mine, other] });
        const theirs = jobs.seed(other.id);
        for (const id of [theirs.id, '00000000-0000-4000-8000-000000000000']) {
            const response = await get(app, `/api/agents/${agent.id}/invocations/${id}`, cookie);
            expect([response.statusCode, response.json().code]).toEqual([HTTP_NOT_FOUND, 'UNKNOWN_INVOCATION']);
        }
    });

    it('reads the thread root as the task of every invocation', async () => {
        const { app, agent, jobs, cookie } = await boot();
        const first = jobs.seed(agent.id);
        const followUp = jobs.seed(agent.id, { rootJobId: first.rootJobId });
        for (const row of [first, followUp]) {
            const one = await get(app, `/api/agents/${agent.id}/invocations/${row.id}`, cookie);
            expect(one.json()).toMatchObject({ task_id: first.rootJobId, url: `${ORIGIN}/tasks/${first.rootJobId}` });
        }
        const list = await get(app, `/api/agents/${agent.id}/invocations`, cookie);
        expect(list.json().invocations.map((i: { task_id: string }) => i.task_id)).toEqual([
            first.rootJobId,
            first.rootJobId,
        ]);
    });

    it('answers 503 instead of a verdict when the facts of an existing invocation are unconfirmed', async () => {
        const replies = { ...stubInvokeReplies(), facts: async () => null } as unknown as OrgRuntime['agentReplies'];
        const { app, agent, jobs, cookie } = await boot({ agentReplies: replies });
        const row = jobs.seed(agent.id);
        const one = await get(app, `/api/agents/${agent.id}/invocations/${row.id}`, cookie);
        expect([one.statusCode, one.json().code]).toEqual([HTTP_SERVICE_UNAVAILABLE, 'UNAVAILABLE']);
        const list = await get(app, `/api/agents/${agent.id}/invocations`, cookie);
        expect([list.statusCode, list.json().code]).toEqual([HTTP_SERVICE_UNAVAILABLE, 'UNAVAILABLE']);
    });
});
