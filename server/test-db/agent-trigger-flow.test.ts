import { randomInt } from 'node:crypto';
import type { Sql } from 'postgres';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAgentTriggerRetry, handleCommentEvent, type CommentPayload } from '../src/agents/comment-trigger.js';
import {
    createAgentTriggerStore,
    type AgentTriggerStore,
    type CommentCommand,
} from '../src/db/agents/agent-trigger-store.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import type { CommentTriggerGitHub, PermissionRead } from '../src/github/trigger-client.js';
import { LEASE_MS } from '../src/notifications/delivery-loop.js';
import type { OrgRegistry } from '../src/orgs.js';
import { INVOKE_CHECKS } from '../src/routes/agent-invoke.js';
import { agentViewOf, stubInvokeJobs } from '../test/helpers-agent-invoke.js';
import { captureLogs } from '../test/helpers-log.js';
import { testOrg } from './fixtures-accounts.js';
import { insertAgent } from './fixtures-agent-replies.js';
import { useTestDb } from './harness.js';

/** The comment trigger end to end over the real tables: the webhook entry, the pending queue and the retry loop. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORGS = Array.from({ length: 6 }, () => testOrg());
const SECOND_MS = 1000;
const BACKOFF_PLUS_MS = 31 * SECOND_MS;
const db = useTestDb({ max: 4, orgs: ORGS });

let sql: Sql;
const clock = { t: Date.now() };
const now = () => new Date(clock.t);

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
});

beforeEach(() => {
    clock.t = Date.now();
});

const commentId = () => randomInt(1, 2_000_000_000);

const payloadOf = (id: number, body = '@bellows triage check the tests'): CommentPayload => ({
    action: 'created',
    installation: { id: Number(ORGS[0]) },
    repository: { full_name: 'acme/web' },
    issue: { number: 7, title: 'Fix login', body: 'The PR body', labels: [], pull_request: {} },
    comment: {
        id,
        html_url: `https://github.com/acme/web/pull/7#issuecomment-${id}`,
        body,
        user: { login: 'octocat', id: 101, type: 'User' },
    },
});

const commandOf = (id: number): CommentCommand => ({
    repo: 'acme/web',
    number: 7,
    target: 'pr',
    commentId: id,
    commentUrl: `https://github.com/acme/web/pull/7#issuecomment-${id}`,
    command: 'triage',
    rest: 'check the tests',
    author: { login: 'octocat', id: 101 },
    title: 'Fix login',
    body: 'The PR body',
    labels: [],
});

/** One organization's world: its agent and trigger rows, the funnel double and a GitHub stub fed by a permission queue. */
async function arena(org: string, permissions: PermissionRead[] = []) {
    const agentRow = await insertAgent(sql, org);
    const store = createAgentTriggerStore({ sql, orgId: org, now });
    const created = await store.create(
        agentRow,
        {
            kind: 'github_comment',
            on: 'pr',
            repos: ['acme/web'],
            command: 'triage',
            minPermission: 'write',
            enabled: true,
        },
        null
    );
    if (!('id' in created)) throw new Error('trigger was refused');
    const agent = agentViewOf({
        id: agentRow,
        repos: ['acme/web'],
        repo: 'acme/web',
        promptTemplate: 'Handle {{param.comment}}',
        params: ['title', 'body', 'labels', 'comment', 'pr', 'head', 'base', 'author'].map((name) => ({
            name,
            type: 'string' as const,
            required: false,
            untrusted: ['title', 'body', 'labels', 'comment'].includes(name),
        })),
    });
    const jobs = {
        ...stubInvokeJobs(),
        openAgentLinks: async () => [],
        followUpAgent: async () => ({ kind: 'not_linked' as const }),
    };
    const queue = [...permissions];
    const github = {
        permissionCalls: 0,
        reactions: [] as number[],
        onPermission: null as null | (() => Promise<void>),
        async permissionOf(): Promise<PermissionRead> {
            github.permissionCalls += 1;
            await github.onPermission?.();
            return queue.shift() ?? { kind: 'known', permission: 'write' };
        },
        async pullOf() {
            return { kind: 'known' as const, head: 'feature', base: 'main' };
        },
        async acknowledge(_repo: string, id: number) {
            github.reactions.push(id);
            return true;
        },
    } satisfies CommentTriggerGitHub & Record<string, unknown>;
    const runtimeOf = (triggers: AgentTriggerStore) => ({
        agents: { get: async () => agent, getBySlug: async () => null },
        agentTriggers: triggers,
        agentTriggerGitHub: github,
        jobs,
        repos: staticRepoSource([{ owner: 'acme', name: 'web' }]),
    });
    const orgsOf = (triggers: AgentTriggerStore) =>
        ({ list: async () => [{ id: org }], for: async () => runtimeOf(triggers) }) as unknown as Pick<
            OrgRegistry,
            'list' | 'for'
        >;
    const passOf = (triggers: AgentTriggerStore = store) =>
        createAgentTriggerRetry({
            orgs: orgsOf(triggers),
            checks: INVOKE_CHECKS,
            now: () => clock.t,
            passBudgetMs: 60_000,
            itemTimeoutMs: 1_000,
        });
    const handle = (payload: CommentPayload, triggers: AgentTriggerStore = store) =>
        handleCommentEvent({
            orgs: { for: async () => runtimeOf(triggers) } as never,
            payload: { ...payload, installation: { id: Number(org) } },
            checks: INVOKE_CHECKS,
        });
    const pendingRows = (id: number) =>
        sql<{ attempts: number; claim_token: string | null }[]>`
            select attempts, claim_token from agent_trigger_pending where org_id = ${org} and comment_id = ${id}
        `;
    return { store, github, jobs, passOf, handle, pendingRows, orgsOf, runtimeOf, agent };
}

/** A queued command that has already failed once and is due again. */
async function dueCommand(store: AgentTriggerStore, id: number) {
    const claim = await store.enqueue(commandOf(id), LEASE_MS);
    await store.settle(claim!.token, claim!.id, { kind: 'retry', reason: 'upstream-error', retryAfterMs: null });
    clock.t += BACKOFF_PLUS_MS;
}

describe.skipIf(!enabled)('the comment trigger flow', () => {
    it('retries an unconfirmed permission read later and then invokes once', async () => {
        const a = await arena(ORGS[0] as string, [
            { kind: 'unconfirmed', reason: 'upstream-error', retryAfterMs: null },
        ]);
        const id = commentId();
        await a.handle(payloadOf(id));
        expect(await a.pendingRows(id)).toMatchObject([{ attempts: 1 }]);
        expect(a.jobs.invoked).toEqual([]);

        clock.t += BACKOFF_PLUS_MS;
        await a.passOf()();
        expect(a.jobs.invoked).toHaveLength(1);
        expect(a.jobs.invoked[0]).toMatchObject({ dedupeKey: `comment-${id}` });
        expect(a.github.reactions).toEqual([id]);
        expect(await a.pendingRows(id)).toEqual([]);
    });

    it('does not retry a command before its backoff', async () => {
        const a = await arena(ORGS[1] as string);
        const id = commentId();
        const claim = await a.store.enqueue(commandOf(id), LEASE_MS);
        await a.store.settle(claim!.token, claim!.id, { kind: 'retry', reason: 'upstream-error', retryAfterMs: null });
        clock.t += 10 * SECOND_MS;
        await a.passOf()();
        expect(a.github.permissionCalls).toBe(0);
        expect(a.jobs.invoked).toEqual([]);
        expect(await a.pendingRows(id)).toHaveLength(1);
    });

    it('drops a command that stayed unconfirmed for six hours', async () => {
        const captured = captureLogs();
        const a = await arena(ORGS[2] as string);
        const id = commentId();
        const claim = await a.store.enqueue(commandOf(id), LEASE_MS);
        await a.store.settle(claim!.token, claim!.id, { kind: 'retry', reason: 'upstream-error', retryAfterMs: null });
        await sql`
            update agent_trigger_pending
            set created_at = now() - interval '6 hours 1 second', next_attempt_at = null
            where org_id = ${ORGS[2] as string} and comment_id = ${id}
        `;
        clock.t = Date.now();
        await a.passOf()();
        expect(await a.pendingRows(id)).toEqual([]);
        expect(a.github.permissionCalls).toBe(0);
        expect(a.jobs.invoked).toEqual([]);
        const logged = captured.everything();
        expect(logged).toContain('agent command expired');
        expect(logged).toContain(String(id));
        expect(logged).toContain('upstream-error');
        captured.stop();
    });

    it('lets two replicas share the queue without running a command twice', async () => {
        const a = await arena(ORGS[3] as string);
        const id = commentId();
        await dueCommand(a.store, id);
        const replica = createAgentTriggerStore({ sql, orgId: ORGS[3] as string, now });
        await Promise.all([a.passOf(a.store)(), a.passOf(replica)()]);
        expect(a.github.permissionCalls).toBe(1);
        expect(a.jobs.invoked).toHaveLength(1);
    });

    it('starts one task when the same comment arrives twice at once', async () => {
        const a = await arena(ORGS[4] as string);
        const payload = payloadOf(commentId());
        await Promise.all([a.handle(payload), a.handle(payload)]);
        expect(a.github.permissionCalls).toBe(1);
        expect(a.jobs.invoked).toHaveLength(1);
    });

    it('deletes a denied command and ignores a settle after the lease was lost', async () => {
        const denied = await arena(ORGS[5] as string, [{ kind: 'known', permission: 'read' }]);
        const deniedId = commentId();
        await dueCommand(denied.store, deniedId);
        await denied.passOf()();
        expect(await denied.pendingRows(deniedId)).toEqual([]);
        expect(denied.jobs.invoked).toEqual([]);

        const lostId = commentId();
        await dueCommand(denied.store, lostId);
        const second = createAgentTriggerStore({ sql, orgId: ORGS[5] as string, now });
        const settles: boolean[] = [];
        const first: AgentTriggerStore = {
            ...denied.store,
            settle: async (token, id, result) => {
                const applied = await denied.store.settle(token, id, result);
                settles.push(applied);
                return applied;
            },
        };
        let takenOver: string | null = null;
        denied.github.onPermission = async () => {
            clock.t += LEASE_MS + 1;
            takenOver = (await second.lease(10, LEASE_MS))?.token ?? null;
        };
        await denied.passOf(first)();
        denied.github.onPermission = null;

        expect(takenOver).not.toBeNull();
        expect(settles).toEqual([false]);
        const [row] = await denied.pendingRows(lostId);
        expect(row).toMatchObject({ attempts: 1, claim_token: takenOver });
    });
});
