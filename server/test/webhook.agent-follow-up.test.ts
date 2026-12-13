import { createHmac, randomUUID } from 'node:crypto';
import type { AgentTriggerView, AgentView } from '@factory-ai/core/contract';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentTriggerRetry } from '../src/agents/comment-trigger.js';
import { busyMarkerId } from '../src/agents/follow-up.js';
import type { AgentFollowUpInput, AgentFollowUpResult } from '../src/db/agents/agent-thread.js';
import type {
    AgentTriggerStore,
    CommandSettle,
    CommentCommand,
    PendingCommand,
} from '../src/db/agents/agent-trigger-store.js';
import type { IssueComment } from '../src/github/issue-comment.js';
import { GitHubCommentError } from '../src/github/issue-comment.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import type { CommentTriggerGitHub, PermissionRead, PullRead } from '../src/github/trigger-client.js';
import type { OrgRegistry } from '../src/orgs.js';
import { INVOKE_CHECKS } from '../src/routes/agent-invoke.js';
import { agentViewOf, stubInvokeAgents, stubInvokeJobs } from './helpers-agent-invoke.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { HTTP_OK } from './helpers-http.js';
import { memoryPrLifecycleStore } from './helpers-pr-lifecycle-store.js';
import { staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';
import { buildAuthApp } from './harness-settings.js';

/** Offline: a signed `@bellows` comment on a thread with agent links, through the real webhook route, over doubles. */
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

const param = (name: string, untrusted: boolean) => ({ name, type: 'string' as const, required: false, untrusted });
const EXTERNAL = ['title', 'body', 'labels', 'comment'];
const PLAIN = ['pr', 'issue', 'head', 'base', 'author'];
const paramsOf = (trustedExternal: string[] = []) => [
    ...EXTERNAL.map((n) => param(n, !trustedExternal.includes(n))),
    ...PLAIN.map((n) => param(n, false)),
];
const agentNamed = (slug: string) =>
    agentViewOf({
        slug,
        repos: ['acme/web'],
        params: paramsOf(),
        promptTemplate: 'Handle {{param.comment}}',
    });

const BACKOFF_MS = 31_000;
const START = Date.parse('2026-12-13T00:00:00.000Z');
const clock = { t: START };

interface PendingRow extends PendingCommand {
    leased: boolean;
    nextAttemptAt: number;
}

/** The trigger store over arrays: `match` and `list` as the SQL does, one pending row per comment id, retry and lease. */
function memoryTriggers(initial: AgentTriggerView[]) {
    const triggers = [...initial];
    const stub = {
        pending: [] as PendingRow[],
        settled: [] as CommandSettle[],
        async match(request: { kind: string; command: string; on: 'pr' | 'issue'; repo: string }) {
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
        async list(agentId: string) {
            return triggers.filter((t) => t.agentId === agentId);
        },
        async enqueue(command: CommentCommand) {
            if (stub.pending.some((p) => p.command.commentId === command.commentId)) return null;
            const row: PendingRow = {
                id: randomUUID(),
                command,
                attempts: 0,
                createdAt: new Date(clock.t),
                lastError: null,
                leased: true,
                nextAttemptAt: clock.t,
            };
            stub.pending.push(row);
            return { token: 'inline', id: row.id };
        },
        async settle(_token: string, id: string, result: CommandSettle) {
            stub.settled.push(result);
            const row = stub.pending.find((p) => p.id === id);
            if (!row) return false;
            if (result.kind === 'done') stub.pending = stub.pending.filter((p) => p !== row);
            else {
                row.attempts += 1;
                row.lastError = result.reason;
                row.leased = false;
                row.nextAttemptAt = clock.t + (result.retryAfterMs ?? 30_000);
            }
            return true;
        },
        async lease(limit: number) {
            const due = stub.pending.filter((p) => !p.leased && p.nextAttemptAt <= clock.t).slice(0, limit);
            if (due.length === 0) return null;
            for (const row of due) row.leased = true;
            return { token: 'loop', items: due };
        },
        async release(_token: string) {
            for (const row of stub.pending) row.leased = false;
        },
    };
    return stub as unknown as AgentTriggerStore & typeof stub;
}

const triggerOf = (agentId: string, over: Partial<AgentTriggerView> = {}): AgentTriggerView => ({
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
});

/** A GitHub double whose answers a test can change; every call is recorded. */
function githubDouble() {
    const stub = {
        permission: { kind: 'known', permission: 'write' } as PermissionRead,
        permissions: [] as PermissionRead[],
        pull: { kind: 'known', head: 'feature', base: 'main' } as PullRead,
        permissionCalls: [] as string[],
        reactions: [] as number[],
        async permissionOf(_repo: string, login: string) {
            stub.permissionCalls.push(login);
            return stub.permissions.shift() ?? stub.permission;
        },
        async pullOf() {
            return stub.pull;
        },
        async acknowledge(_repo: string, commentId: number) {
            stub.reactions.push(commentId);
            return true;
        },
    };
    return stub satisfies CommentTriggerGitHub;
}

interface Link {
    kind: 'github_issue' | 'github_pr';
    repo: string;
    number: number;
    agentId: string;
    rootJobId: string;
}

/** The linked-follow-up part of the job store: links read as the SQL does, answers settable, inputs recorded. */
function memoryThreads() {
    const stub = {
        links: [] as Link[],
        followUps: [] as AgentFollowUpInput[],
        calls: 0,
        answer: { kind: 'created', invocationId: 'inv-1', taskId: 'root-1' } as AgentFollowUpResult,
        async openAgentLinks(thread: { kind: string; repo: string; number: number }) {
            return stub.links
                .filter(
                    (l) => l.kind === thread.kind && l.repo === thread.repo.toLowerCase() && l.number === thread.number
                )
                .map((l) => ({ agentId: l.agentId, rootJobId: l.rootJobId }));
        },
        async followUpAgent(input: AgentFollowUpInput) {
            stub.calls += 1;
            if (stub.answer.kind === 'created') stub.followUps.push(input);
            return stub.answer;
        },
    };
    return stub;
}

/** The busy reply's comment client: scans and posts recorded, failures settable. */
function commentsDouble() {
    const stub = {
        created: [] as { repo: string; number: number; body: string }[],
        createCalls: 0,
        scans: 0,
        found: null as IssueComment | null,
        scanFailures: 0,
        postFailures: 0,
        async findMarked() {
            stub.scans += 1;
            if (stub.scanFailures > 0) {
                stub.scanFailures -= 1;
                throw new GitHubCommentError('scan ran out of pages', 'incomplete');
            }
            return stub.found;
        },
        async create(repo: string, number: number, body: string) {
            stub.createCalls += 1;
            if (stub.postFailures > 0) {
                stub.postFailures -= 1;
                throw new GitHubCommentError('post failed', 'transient' as never);
            }
            stub.created.push({ repo, number, body });
            return { id: '1', url: 'https://github.com/acme/web/pull/7#issuecomment-1', body, botAuthored: true };
        },
    };
    return stub;
}

interface Parts {
    agents?: AgentView[];
    triggers?: AgentTriggerView[];
}

const TRIAGE = agentNamed('triage');

function world(parts: Parts = {}) {
    const agents = parts.agents ?? [TRIAGE];
    const triggers = memoryTriggers(parts.triggers ?? [triggerOf(TRIAGE.id)]);
    const github = githubDouble();
    const threads = memoryThreads();
    const comments = commentsDouble();
    const invokes = stubInvokeJobs();
    const jobs = Object.assign(invokes, {
        openAgentLinks: threads.openAgentLinks,
        followUpAgent: threads.followUpAgent,
    });
    const config = testConfig({ auth: githubAuth(), webhookSecret: SECRET });
    const registry = staticRegistry({
        config,
        telemetry: stubTelemetryClient(),
        prs: memoryPrLifecycleStore(),
        agents: stubInvokeAgents(...agents),
        agentTriggers: triggers,
        agentTriggerGitHub: github,
        agentReplyComments: comments as never,
        jobs,
        repos: staticRepoSource([{ owner: 'acme', name: 'web' }]),
    });
    const link = (kind: Link['kind'], number: number, agent: AgentView = TRIAGE, rootJobId = 'root-1') =>
        threads.links.push({ kind, repo: 'acme/web', number, agentId: agent.id, rootJobId });
    return { triggers, github, threads, comments, invokes, config, registry, link };
}
type World = ReturnType<typeof world>;

async function build(w: World) {
    await app?.close();
    app = await buildAuthApp({ config: w.config, orgs: w.registry, auth: memoryAuthStore() });
}

const deliver = async (input: CommenterInput, deliveryId: string = randomUUID()) => {
    const body = commentDelivery(input);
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

/** The retry loop's pass over the world, after the clock moved past the backoff. */
async function retryPass(w: World, itemTimeoutMs?: number) {
    clock.t += BACKOFF_MS;
    const orgs = { list: async () => [{ id: ORG }], for: (id: string) => w.registry.for(id) } as unknown as Pick<
        OrgRegistry,
        'list' | 'for'
    >;
    await createAgentTriggerRetry({
        orgs,
        checks: INVOKE_CHECKS,
        now: () => clock.t,
        ...(itemTimeoutMs === undefined ? {} : { itemTimeoutMs }),
    })();
}

const PR_COMMENT = { target: 'pr', body: '@bellows triage also cover the empty case' } as const;
const BUSY_TEXT = '**triage** is still working on this thread. Comment again once it settles.';

describe('linked follow-ups from comments', () => {
    it('steers the linked thread from a pull request comment that names the agent', async () => {
        const w = world();
        w.link('github_pr', PR);
        await build(w);
        await deliver(PR_COMMENT);
        expect(w.threads.followUps).toHaveLength(1);
        const [followUp] = w.threads.followUps as [AgentFollowUpInput];
        expect(followUp).toMatchObject({
            agentId: TRIAGE.id,
            dedupeKey: `comment-${COMMENT}`,
            sourceRef: `https://github.com/acme/web/pull/${PR}#issuecomment-${COMMENT}`,
            link: { kind: 'github_pr', repo: 'acme/web', number: PR },
            replyTarget: { github_pr: `acme/web#${PR}` },
            actor: { kind: 'github', login: 'octocat', id: 101 },
            input: { comment: 'also cover the empty case', author: 'octocat' },
        });
        const lines = followUp.command.split('\n');
        expect(lines[0]).toBe(`Follow-up from GitHub user octocat on acme/web#${PR}.`);
        expect(lines.slice(-3)).toEqual(['~~~~', 'also cover the empty case', '~~~~']);
        expect(w.github.reactions).toEqual([COMMENT]);
        expect(w.invokes.invoked).toEqual([]);
    });

    it('steers the linked thread from an issue comment', async () => {
        const w = world();
        w.link('github_issue', ISSUE);
        await build(w);
        await deliver({ target: 'issue', body: '@bellows triage status?' });
        expect(w.threads.followUps).toHaveLength(1);
        expect(w.threads.followUps[0]).toMatchObject({
            link: { kind: 'github_issue', repo: 'acme/web', number: ISSUE },
            replyTarget: { github_issue: `acme/web#${ISSUE}` },
        });
    });

    it('gives the whole text to the only linked agent when no slug is named', async () => {
        const w = world();
        w.link('github_pr', PR);
        await build(w);
        await deliver({ target: 'pr', body: '@bellows Please rebase on main' });
        expect(w.threads.followUps).toHaveLength(1);
        expect(w.threads.followUps[0]!.input).toEqual({ comment: 'Please rebase on main', author: 'octocat' });
    });

    it('stays silent without a slug when two agents are linked', async () => {
        const review = agentNamed('review');
        const w = world({ agents: [TRIAGE, review] });
        w.link('github_pr', PR);
        w.link('github_pr', PR, review, 'root-2');
        await build(w);
        await deliver({ target: 'pr', body: '@bellows please rebase' });
        expect(w.threads.followUps).toEqual([]);
        expect(w.threads.calls).toBe(0);
        expect(w.invokes.invoked).toEqual([]);
        expect(w.github.reactions).toEqual([]);
        expect(w.comments.createCalls).toBe(0);
        expect(w.github.permissionCalls).toEqual([]);
        expect(w.triggers.pending).toEqual([]);
    });

    it('routes a slug to its own linked agent and lets an unlinked agent start a new task', async () => {
        const review = agentNamed('review');
        const docs = agentNamed('docs');
        const w = world({
            agents: [TRIAGE, review, docs],
            triggers: [triggerOf(TRIAGE.id), triggerOf(docs.id, { command: 'docs' })],
        });
        w.link('github_pr', PR);
        w.link('github_pr', PR, review, 'root-2');
        await build(w);
        await deliver({ target: 'pr', commentId: 1, body: '@bellows review check security' });
        expect(w.threads.followUps.map((f) => f.agentId)).toEqual([review.id]);
        await deliver({ target: 'pr', commentId: 2, body: '@bellows docs update the readme' });
        expect(w.threads.followUps).toHaveLength(1);
        expect(w.invokes.invoked).toHaveLength(1);
        expect(w.invokes.invoked[0]).toMatchObject({
            agentId: docs.id,
            link: { kind: 'github_pr', repo: 'acme/web', number: PR },
        });
    });

    it('treats a trigger command of the linked agent as a follow-up', async () => {
        const w = world({ triggers: [triggerOf(TRIAGE.id), triggerOf(TRIAGE.id, { command: 'triage-pr' })] });
        w.link('github_pr', PR);
        await build(w);
        await deliver({ target: 'pr', body: '@bellows triage-pr look again' });
        expect(w.threads.followUps).toHaveLength(1);
        expect(w.threads.followUps[0]).toMatchObject({ agentId: TRIAGE.id, input: { comment: 'look again' } });
        expect(w.invokes.invoked).toEqual([]);
    });

    it('stays silent for unauthorized commenters and for an empty follow-up', async () => {
        const w = world();
        w.link('github_pr', PR);
        await build(w);
        const permissions: PermissionRead[] = [
            { kind: 'known', permission: 'read' },
            { kind: 'known', permission: 'none' },
            { kind: 'absent' },
        ];
        for (const [index, permission] of permissions.entries()) {
            w.github.permission = permission;
            await deliver({ target: 'pr', commentId: 100 + index, body: PR_COMMENT.body });
        }
        // A trigger that needs `maintain` raises the bar of a follow-up for its agent.
        const strict = world({ triggers: [triggerOf(TRIAGE.id, { minPermission: 'maintain' })] });
        strict.link('github_pr', PR);
        await build(strict);
        strict.github.permission = { kind: 'known', permission: 'triage' };
        await deliver({ target: 'pr', commentId: 200, body: PR_COMMENT.body });
        // No text after the slug.
        w.github.permission = { kind: 'known', permission: 'write' };
        await build(w);
        await deliver({ target: 'pr', commentId: 300, body: '@bellows triage' });
        for (const each of [w, strict]) {
            expect(each.threads.followUps).toEqual([]);
            expect(each.comments.createCalls).toBe(0);
            expect(each.github.reactions).toEqual([]);
            expect(each.triggers.pending).toEqual([]);
        }
    });

    it('starts a new task when the thread closed between the plan and the follow-up', async () => {
        const w = world();
        w.link('github_pr', PR);
        w.threads.answer = { kind: 'not_linked' };
        await build(w);
        await deliver(PR_COMMENT);
        expect(w.invokes.invoked).toHaveLength(1);
        expect(w.invokes.invoked[0]).toMatchObject({ agentId: TRIAGE.id, dedupeKey: `comment-${COMMENT}` });
        expect(w.github.reactions).toEqual([COMMENT]);
    });

    it('leaves a comment on an unlinked thread to the new-invocation path', async () => {
        const w = world();
        await build(w);
        await deliver({ target: 'pr', commentId: 1, body: PR_COMMENT.body });
        expect(w.threads.followUps).toEqual([]);
        expect(w.invokes.invoked).toHaveLength(1);
        await deliver({ target: 'pr', commentId: 2, body: '@bellows please rebase' });
        expect(w.threads.followUps).toEqual([]);
        expect(w.invokes.invoked).toHaveLength(1);
    });

    it('lets a commenter at the trigger minimum follow up and keeps lower ones out', async () => {
        const w = world({ triggers: [triggerOf(TRIAGE.id, { on: 'both', minPermission: 'triage' })] });
        w.link('github_pr', PR);
        await build(w);
        w.github.permission = { kind: 'known', permission: 'triage' };
        await deliver({ target: 'pr', commentId: 1, body: '@bellows triage check again' });
        expect(w.threads.followUps).toHaveLength(1);
        w.github.permission = { kind: 'known', permission: 'read' };
        await deliver({ target: 'pr', commentId: 2, body: '@bellows triage check again' });
        expect(w.threads.followUps).toHaveLength(1);
        expect(w.comments.createCalls).toBe(0);
        expect(w.github.reactions).toEqual([1]);
    });
});

describe('the busy reply', () => {
    const busyWorld = () => {
        const w = world();
        w.link('github_pr', PR);
        w.threads.answer = { kind: 'busy', taskId: 'root-1' };
        return w;
    };

    it('replies once that the thread is busy', async () => {
        const w = busyWorld();
        await build(w);
        await deliver(PR_COMMENT);
        expect(w.comments.created).toHaveLength(1);
        const [posted] = w.comments.created as [{ repo: string; number: number; body: string }];
        expect(posted.repo).toBe('acme/web');
        expect(posted.number).toBe(PR);
        expect(posted.body.split('\n')).toEqual([
            `<!-- bellows:invocation:${busyMarkerId(COMMENT)} v=1 -->`,
            BUSY_TEXT,
        ]);
        expect(w.invokes.invoked).toEqual([]);
        expect(w.github.reactions).toEqual([]);
        expect(w.triggers.pending).toEqual([]);
    });

    it('does not tell an unauthorized commenter that the thread is busy', async () => {
        const w = busyWorld();
        await build(w);
        w.github.permission = { kind: 'known', permission: 'read' };
        await deliver(PR_COMMENT);
        expect(w.comments.createCalls).toBe(0);
        expect(w.comments.scans).toBe(0);
    });

    it('does not post the busy reply twice', async () => {
        const w = busyWorld();
        w.comments.found = {
            id: '5',
            url: 'https://github.com/acme/web/pull/7#issuecomment-5',
            body: 'x',
            botAuthored: true,
        };
        await build(w);
        await deliver(PR_COMMENT);
        await deliver(PR_COMMENT);
        expect(w.comments.createCalls).toBe(0);
        expect(w.comments.scans).toBe(2);
    });

    it('keeps the command pending until the busy reply is posted', async () => {
        const w = busyWorld();
        w.comments.scanFailures = 1;
        w.comments.postFailures = 1;
        await build(w);
        await deliver(PR_COMMENT);
        expect(w.comments.createCalls).toBe(0);
        expect(w.triggers.pending).toHaveLength(1);
        expect(w.triggers.pending[0]!.lastError).toBe(`busy-reply-failed:${TRIAGE.id}`);
        await retryPass(w);
        expect(w.comments.createCalls).toBe(1);
        expect(w.comments.created).toEqual([]);
        expect(w.triggers.pending).toHaveLength(1);
        await retryPass(w);
        expect(w.comments.created).toHaveLength(1);
        expect(w.triggers.pending).toEqual([]);
    });

    it('does not run a comment as a follow-up after its busy reply failed once', async () => {
        const w = busyWorld();
        w.comments.postFailures = 1;
        await build(w);
        await deliver(PR_COMMENT);
        expect(w.triggers.pending[0]!.lastError).toMatch(/^busy-reply-failed:/);
        w.threads.links.length = 0;
        w.threads.answer = { kind: 'created', invocationId: 'inv-1', taskId: 'root-1' };
        await retryPass(w);
        expect(w.comments.created).toHaveLength(1);
        expect(w.threads.calls).toBe(1);
        expect(w.threads.followUps).toEqual([]);
        expect(w.invokes.invoked).toEqual([]);
        expect(w.triggers.pending).toEqual([]);
    });

    it('keeps the busy reason when the retry loop cuts the reply short', async () => {
        const w = busyWorld();
        w.comments.postFailures = 1;
        await build(w);
        await deliver(PR_COMMENT);
        const reason = w.triggers.pending[0]!.lastError;
        expect(reason).toMatch(/^busy-reply-failed:/);
        w.comments.findMarked = () => new Promise(() => undefined) as never;
        await retryPass(w, 20);
        expect(w.triggers.pending[0]!.lastError).toBe(reason);
        w.comments.findMarked = async () => null;
        w.threads.links.length = 0;
        w.threads.answer = { kind: 'created', invocationId: 'inv-1', taskId: 'root-1' };
        await retryPass(w);
        expect(w.threads.followUps).toEqual([]);
        expect(w.invokes.invoked).toEqual([]);
        expect(w.comments.created).toHaveLength(1);
    });

    it('keeps a comment for the loop when the link lookup is unconfirmed', async () => {
        const w = world();
        w.link('github_pr', PR);
        let failures = 1;
        const lookup = w.threads.openAgentLinks;
        w.threads.openAgentLinks = async (thread) => {
            if (failures > 0) {
                failures -= 1;
                throw new Error('database unavailable');
            }
            return lookup(thread);
        };
        w.invokes.openAgentLinks = w.threads.openAgentLinks;
        await build(w);
        await deliver(PR_COMMENT);
        expect(w.threads.followUps).toEqual([]);
        expect(w.triggers.pending).toHaveLength(1);
        await retryPass(w);
        expect(w.threads.followUps).toHaveLength(1);
        expect(w.triggers.pending).toEqual([]);
    });

    it('keeps a comment for the loop when the trigger match is unconfirmed', async () => {
        const w = world();
        let failures = 1;
        const match = w.triggers.match.bind(w.triggers);
        w.triggers.match = async (request) => {
            if (failures > 0) {
                failures -= 1;
                throw new Error('database unavailable');
            }
            return match(request);
        };
        await build(w);
        await deliver(PR_COMMENT);
        expect(w.invokes.invoked).toEqual([]);
        expect(w.triggers.pending).toHaveLength(1);
        await retryPass(w);
        expect(w.invokes.invoked).toHaveLength(1);
    });
});
