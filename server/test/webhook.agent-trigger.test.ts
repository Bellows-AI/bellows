import { createHmac, randomUUID } from 'node:crypto';
import type { AgentTriggerView } from '@factory-ai/core/contract';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    commentTriggerDepsOf,
    handleCommentEvent,
    parseCommentEvent,
    routeLinkedFollowUp,
    type CommentPayload,
} from '../src/agents/comment-trigger.js';
import type { AgentInvokeResult } from '../src/db/agents/agent-invoke.js';
import type { AgentTriggerStore, CommentCommand, CommandSettle } from '../src/db/agents/agent-trigger-store.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import type { CommentTriggerGitHub, PermissionRead, PullRead } from '../src/github/trigger-client.js';
import { NOTIFICATION_INTERVAL_MS } from '../src/notifications/delivery-loop.js';
import type { OrgRegistry } from '../src/orgs.js';
import type { Track } from '../src/shutdown.js';
import { INVOKE_CHECKS } from '../src/routes/agent-invoke.js';
import { agentViewOf, stubInvokeAgents, stubInvokeJobs } from './helpers-agent-invoke.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { HTTP_OK } from './helpers-http.js';
import { captureLogs } from './helpers-log.js';
import { memoryPrLifecycleStore } from './helpers-pr-lifecycle-store.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';
import { buildAuthApp } from './harness-settings.js';

/** Offline: a signed `@bellows` comment through the real webhook route, over in-memory doubles. */
const SECRET = 'webhook-secret-for-the-comment-trigger';
const ORG = '424242';
const PR = 7;
const ISSUE = 12;
const COMMENT = 9001;

let app: FastifyInstance | null = null;
afterEach(async () => {
    await app?.close();
    app = null;
});

const signature = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

interface CommenterInput {
    target: 'pr' | 'issue';
    commentId?: number;
    body: string;
    user?: { login: string; id: number; type: string };
    number?: number;
}

const commentPayload = ({
    target,
    commentId = COMMENT,
    body,
    user = { login: 'octocat', id: 101, type: 'User' },
    number = target === 'pr' ? PR : ISSUE,
}: CommenterInput) => ({
    action: 'created',
    installation: { id: Number(ORG) },
    repository: { full_name: 'acme/web' },
    issue: {
        number,
        title: 'Fix login',
        body: 'The PR body',
        state: 'open',
        labels: [{ name: 'bug' }, { name: 'ui' }],
        ...(target === 'pr' ? { pull_request: { url: 'https://api.example.test/pulls/7' } } : {}),
    },
    comment: {
        id: commentId,
        html_url: `https://github.com/acme/web/${target === 'pr' ? 'pull' : 'issues'}/${number}#issuecomment-${commentId}`,
        body,
        user,
    },
    sender: { login: user.login },
});
const commentDelivery = (input: CommenterInput) => JSON.stringify(commentPayload(input));

/** No agent link on any thread: every comment is the new-invocation path's. */
const noThreads = {
    openAgentLinks: async () => [],
    followUpAgent: async () => ({ kind: 'not_linked' as const }),
};

const param = (name: string, untrusted: boolean) => ({ name, type: 'string' as const, required: false, untrusted });
const EXTERNAL = ['title', 'body', 'labels', 'comment'];
const PLAIN = ['pr', 'issue', 'head', 'base', 'author'];
const paramsOf = (trustedExternal: string[] = []) => [
    ...EXTERNAL.map((n) => param(n, !trustedExternal.includes(n))),
    ...PLAIN.map((n) => param(n, false)),
];
const agentOf = (trustedExternal: string[] = []) =>
    agentViewOf({
        repos: ['acme/web'],
        params: paramsOf(trustedExternal),
        promptTemplate: 'Handle {{param.comment}}',
    });

interface Pending {
    id: string;
    command: CommentCommand;
}

/** The trigger store over arrays: `match` as the SQL does, one pending row per comment id, every settle recorded. */
function memoryTriggers(agentId: string, over: Partial<AgentTriggerView> = {}) {
    const trigger: AgentTriggerView = {
        id: randomUUID(),
        agentId,
        kind: 'github_comment',
        on: 'pr',
        repos: ['acme/web'],
        command: 'triage',
        minPermission: 'write',
        enabled: true,
        createdAt: '2026-12-13T00:00:00.000Z',
        updatedAt: '2026-12-13T00:00:00.000Z',
        ...over,
    };
    const triggers = [trigger];
    const stub = {
        matched: [] as string[],
        pending: [] as Pending[],
        settled: [] as { result: CommandSettle }[],
        add(extra: Partial<AgentTriggerView>) {
            triggers.push({ ...trigger, id: randomUUID(), ...extra });
        },
        async match(request: { kind: string; command: string; on: 'pr' | 'issue'; repo: string }) {
            stub.matched.push(request.command);
            return (
                triggers.find(
                    (t) =>
                        t.enabled &&
                        t.kind === request.kind &&
                        t.command === request.command &&
                        (t.on === 'both' || t.on === request.on) &&
                        t.repos.includes(request.repo.toLowerCase())
                ) ?? null
            );
        },
        async enqueue(command: CommentCommand) {
            if (stub.pending.some((p) => p.command.commentId === command.commentId)) return null;
            const id = randomUUID();
            stub.pending.push({ id, command });
            return { token: randomUUID(), id };
        },
        async settle(_token: string, id: string, result: CommandSettle) {
            stub.settled.push({ result });
            if (result.kind === 'done') stub.pending = stub.pending.filter((p) => p.id !== id);
            return true;
        },
        async list() {
            return [];
        },
        async lease() {
            return null;
        },
        async release() {},
    };
    return stub as unknown as AgentTriggerStore & typeof stub;
}

/** A GitHub double whose answers a test can change; every call is recorded. */
function githubDouble() {
    const stub = {
        permission: { kind: 'known', permission: 'write' } as PermissionRead,
        pull: { kind: 'known', head: 'feature', base: 'main' } as PullRead,
        acknowledged: true,
        permissionCalls: [] as string[],
        pullCalls: [] as number[],
        reactions: [] as number[],
        async permissionOf(_repo: string, login: string) {
            stub.permissionCalls.push(login);
            return stub.permission;
        },
        async pullOf(_repo: string, number: number) {
            stub.pullCalls.push(number);
            return stub.pull;
        },
        async acknowledge(_repo: string, commentId: number) {
            stub.reactions.push(commentId);
            return stub.acknowledged;
        },
    };
    return stub satisfies CommentTriggerGitHub;
}

interface Parts {
    agent?: ReturnType<typeof agentOf>;
    trigger?: Partial<AgentTriggerView>;
    jobs?: ReturnType<typeof stubInvokeJobs>;
}

function world(parts: Parts = {}) {
    const agent = parts.agent ?? agentOf();
    const triggers = memoryTriggers(agent.id, parts.trigger);
    const github = githubDouble();
    const jobs = parts.jobs ?? { ...stubInvokeJobs(), ...noThreads };
    const prs = memoryPrLifecycleStore();
    const config = testConfig({ auth: githubAuth(), webhookSecret: SECRET });
    const registry = staticRegistry({
        config,
        telemetry: stubTelemetryClient(),
        prs,
        agents: stubInvokeAgents(agent),
        agentTriggers: triggers,
        agentTriggerGitHub: github,
        jobs,
        repos: staticRepoSource([{ owner: 'acme', name: 'web' }]),
    });
    return { agent, triggers, github, jobs, prs, config, registry };
}

async function build(w: ReturnType<typeof world>) {
    app = await buildAuthApp({ config: w.config, orgs: w.registry, auth: memoryAuthStore() });
}

const deliver = async (body: string, deliveryId: string = randomUUID()) => {
    const response = await app!.inject({
        method: 'POST',
        url: '/api/github/webhook',
        payload: body,
        headers: {
            'content-type': 'application/json',
            'x-github-event': 'issue_comment',
            'x-hub-signature-256': signature(body),
            'x-github-delivery': deliveryId,
        },
    });
    expect(response.statusCode).toBe(HTTP_OK);
    expect(response.json()).toEqual({ ok: true });
};

describe('the @bellows comment trigger', () => {
    it('starts the agent from a pull request comment and still folds the PR wait', async () => {
        const w = world();
        await build(w);
        await deliver(commentDelivery({ target: 'pr', body: '@bellows triage check the tests' }));
        expect(w.jobs.invoked).toHaveLength(1);
        expect(w.jobs.invoked[0]).toMatchObject({
            source: 'github_comment',
            dedupeKey: `comment-${COMMENT}`,
            sourceRef: `https://github.com/acme/web/pull/${PR}#issuecomment-${COMMENT}`,
            repo: 'acme/web',
            createdBy: null,
            actor: { kind: 'github', login: 'octocat', id: 101 },
            replyTarget: { github_pr: `acme/web#${PR}` },
            link: { kind: 'github_pr', repo: 'acme/web', number: PR },
            input: {
                pr: String(PR),
                title: 'Fix login',
                body: 'The PR body',
                head: 'feature',
                base: 'main',
                comment: 'check the tests',
                author: 'octocat',
            },
        });
        expect(w.github.reactions).toEqual([COMMENT]);
        expect(w.prs.deliveries()).toHaveLength(1);
    });

    it('starts the agent from an issue comment', async () => {
        const w = world({ trigger: { on: 'issue' } });
        await build(w);
        w.github.permission = { kind: 'known', permission: 'admin' };
        await deliver(commentDelivery({ target: 'issue', body: '@bellows triage look' }));
        expect(w.jobs.invoked).toHaveLength(1);
        expect(w.jobs.invoked[0]).toMatchObject({
            replyTarget: { github_issue: `acme/web#${ISSUE}` },
            link: { kind: 'github_issue', repo: 'acme/web', number: ISSUE },
            input: {
                issue: String(ISSUE),
                title: 'Fix login',
                body: 'The PR body',
                labels: 'bug,ui',
                comment: 'look',
                author: 'octocat',
            },
        });
        expect(w.github.pullCalls).toEqual([]);
        expect(w.prs.deliveries()).toEqual([]);
    });

    it('ignores a command whose trigger is for the other target kind', async () => {
        const w = world({ trigger: { on: 'pr', command: 'triage' } });
        w.triggers.add({ on: 'issue', command: 'review' });
        await build(w);
        await deliver(commentDelivery({ target: 'issue', commentId: 1, body: '@bellows triage' }));
        await deliver(commentDelivery({ target: 'pr', commentId: 2, body: '@bellows review' }));
        expect(w.jobs.invoked).toEqual([]);
        expect(w.github.permissionCalls).toEqual([]);
        expect(w.github.reactions).toEqual([]);
    });

    it('stays silent for an unknown command, a disabled trigger and an unauthorized commenter', async () => {
        const w = world();
        w.triggers.add({ command: 'off', enabled: false });
        await build(w);
        const permissions: PermissionRead[] = [
            { kind: 'known', permission: 'write' },
            { kind: 'known', permission: 'write' },
            { kind: 'known', permission: 'read' },
            { kind: 'known', permission: 'none' },
            { kind: 'absent' },
            { kind: 'known', permission: 'triage' },
        ];
        const commands = ['unknown', 'off', 'triage', 'triage', 'triage', 'triage'];
        for (const [index, command] of commands.entries()) {
            w.github.permission = permissions[index] as PermissionRead;
            await deliver(commentDelivery({ target: 'pr', commentId: 100 + index, body: `@bellows ${command}` }));
        }
        expect(w.jobs.invoked).toEqual([]);
        expect(w.github.reactions).toEqual([]);
        expect(w.triggers.pending).toEqual([]);
    });

    it('ignores bot authors before any read', async () => {
        const w = world();
        await build(w);
        await deliver(
            commentDelivery({
                target: 'pr',
                body: '@bellows triage',
                user: { login: 'bellows[bot]', id: 5, type: 'Bot' },
            })
        );
        await deliver(
            commentDelivery({
                target: 'pr',
                commentId: 2,
                body: '@bellows triage',
                user: { login: 'ci[bot]', id: 6, type: 'User' },
            })
        );
        expect(w.triggers.matched).toEqual([]);
        expect(w.github.permissionCalls).toEqual([]);
        expect(w.jobs.invoked).toEqual([]);
    });

    it('starts one task for a redelivered comment', async () => {
        const w = world();
        await build(w);
        const body = commentDelivery({ target: 'pr', body: '@bellows triage go' });
        await deliver(body, 'same-delivery');
        await deliver(body, 'same-delivery');
        await deliver(body, 'new-delivery');
        expect(w.jobs.invoked).toHaveLength(1);
        expect(w.github.reactions).toEqual([COMMENT]);
    });

    it('keeps the command pending when the permission read is unconfirmed', async () => {
        const w = world();
        await build(w);
        w.github.permission = { kind: 'unconfirmed', reason: 'upstream-error', retryAfterMs: null };
        await deliver(commentDelivery({ target: 'pr', body: '@bellows triage go' }));
        expect(w.jobs.invoked).toEqual([]);
        expect(w.github.reactions).toEqual([]);
        expect(w.triggers.pending.map((p) => p.command.commentId)).toEqual([COMMENT]);
        expect(w.triggers.settled).toEqual([
            { result: { kind: 'retry', reason: 'upstream-error', retryAfterMs: null } },
        ]);
    });

    it('answers within the inline budget and keeps the command pending when the invoke hangs', async () => {
        const w = world();
        const hanging = { detail: () => new Promise(() => undefined), invalidate: () => undefined };
        const rt = (await w.registry.for(ORG)) as unknown as Record<string, unknown>;
        const registry = { for: async () => ({ ...rt, repos: hanging }) } as never;
        const payload = commentPayload({ target: 'pr', body: '@bellows triage go' }) as CommentPayload;
        const started = Date.now();
        await handleCommentEvent({ orgs: registry, payload, checks: INVOKE_CHECKS, inlineBudgetMs: 50 });
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(w.jobs.invoked).toEqual([]);
        expect(w.triggers.settled).toEqual([]);
        expect(w.triggers.pending.map((p) => p.command.commentId)).toEqual([COMMENT]);
    });

    it('leaves PR-wait folding unchanged for comments that carry no command', async () => {
        const w = world();
        await build(w);
        await deliver(commentDelivery({ target: 'pr', commentId: 1, body: 'LGTM' }));
        await deliver(commentDelivery({ target: 'issue', commentId: 2, body: 'LGTM' }));
        expect(w.prs.deliveries()).toHaveLength(1);
        expect(w.triggers.matched).toEqual([]);
        expect(w.triggers.pending).toEqual([]);
    });

    it('refuses to run an agent that declares external text as trusted', async () => {
        const captured = captureLogs();
        const w = world({ agent: agentOf(['comment']) });
        await build(w);
        await deliver(commentDelivery({ target: 'pr', body: '@bellows triage go' }));
        expect(w.jobs.invoked).toEqual([]);
        expect(w.github.reactions).toEqual([]);
        expect(w.triggers.pending).toEqual([]);
        const logged = captured.everything();
        expect(logged).toContain('agent command refused');
        expect(logged).toContain(w.agent.id);
        expect(logged).toContain('untrusted-input');
        captured.stop();
    });

    it('acknowledges only a created invocation and logs a refusal', async () => {
        const captured = captureLogs();
        const answers: AgentInvokeResult[] = [
            { kind: 'replayed', invocationId: randomUUID(), taskId: randomUUID() },
            { kind: 'refused', status: 409, code: 'AGENT_DISABLED', message: 'disabled' },
            { kind: 'created', invocationId: randomUUID(), taskId: randomUUID() },
        ];
        const jobs = {
            ...stubInvokeJobs(),
            ...noThreads,
            invokeAgent: async () => answers.shift() as AgentInvokeResult,
        };
        const w = world({ jobs: jobs as unknown as ReturnType<typeof stubInvokeJobs> });
        await build(w);
        for (const commentId of [1, 2, 3]) {
            await deliver(commentDelivery({ target: 'pr', commentId, body: '@bellows triage go' }));
        }
        expect(w.github.reactions).toEqual([3]);
        const logged = captured.everything();
        expect(logged.match(/agent command refused/g)).toHaveLength(1);
        expect(logged).toContain('AGENT_DISABLED');
        captured.stop();
    });

    it('runs the linked follow-up hook before trigger matching', async () => {
        const w = world();
        const payload = commentPayload({ target: 'pr', body: '@bellows triage go' }) as CommentPayload;
        await handleCommentEvent({
            orgs: w.registry,
            payload,
            checks: INVOKE_CHECKS,
            followUp: async () => ({ kind: 'handled' }),
        });
        expect(w.triggers.matched).toEqual([]);
        expect(w.jobs.invoked).toEqual([]);

        await handleCommentEvent({
            orgs: w.registry,
            payload,
            checks: INVOKE_CHECKS,
            followUp: async () => ({ kind: 'not_linked' }),
        });
        expect(w.jobs.invoked).toHaveLength(1);
    });

    it('the linked follow-up hook declines a comment on a thread with no open link', async () => {
        const w = world();
        const deps = commentTriggerDepsOf(await w.registry.for(ORG), INVOKE_CHECKS);
        const event = parseCommentEvent(commentPayload({ target: 'pr', body: '@bellows triage go' }) as CommentPayload);
        expect(deps).not.toBeNull();
        expect(event).not.toBeNull();
        expect(await routeLinkedFollowUp({ deps: deps!, event: event! })).toEqual({ kind: 'not_linked' });
    });

    it('starts the retry loop only after the migrations', async () => {
        // The workers share one module cache, so the module under test is loaded fresh over the loop spy.
        const startIntervalLoop = vi.fn(() => async () => undefined);
        vi.resetModules();
        vi.doMock('../src/interval-loop.js', () => ({ startIntervalLoop }));
        const { startAgentTriggerRetry } = await import('../src/agents/comment-trigger.js');
        const w = world();
        let migrated!: () => void;
        const ready = new Promise<void>((resolve) => {
            migrated = resolve;
        });
        const metrics = { timedPass: async <T>(_loop: string, fn: () => Promise<T>) => fn() };
        const track = vi.fn<Track>((start) => void start());
        startAgentTriggerRetry({
            orgs: w.registry as unknown as OrgRegistry,
            checks: INVOKE_CHECKS,
            metrics,
            ready,
            track,
        });
        await Promise.resolve();
        expect(startIntervalLoop).not.toHaveBeenCalled();
        migrated();
        await ready;
        await Promise.resolve();
        expect(startIntervalLoop).toHaveBeenCalledWith(
            'agent-trigger-retry',
            expect.any(Function),
            NOTIFICATION_INTERVAL_MS
        );
        vi.doUnmock('../src/interval-loop.js');
        vi.resetModules();
    });
});
