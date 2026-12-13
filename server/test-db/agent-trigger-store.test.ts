import { randomInt } from 'node:crypto';
import type { AgentTriggerWrite } from '@factory-ai/core/contract';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import {
    createAgentTriggerStore,
    type AgentTriggerStore,
    type CommentCommand,
} from '../src/db/agents/agent-trigger-store.js';
import { testOrg } from './fixtures-accounts.js';
import { insertAgent } from './fixtures-agent-replies.js';
import { useTestDb } from './harness.js';

/** The comment triggers and the pending-command queue against the real tables. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER = testOrg();
const QUEUE_ONE = testOrg();
const QUEUE_TWO = testOrg();
const QUEUE_THREE = testOrg();
const QUEUE_FOUR = testOrg();
const LEASE_MS = 300_000;
const SECOND_MS = 1000;
const db = useTestDb({ max: 4, orgs: [ORG, OTHER, QUEUE_ONE, QUEUE_TWO, QUEUE_THREE, QUEUE_FOUR] });

const EVENT: CommentCommand = {
    repo: 'acme/web',
    number: 7,
    target: 'pr',
    commentId: 9001,
    commentUrl: 'https://github.com/acme/web/pull/7#issuecomment-9001',
    command: 'triage',
    rest: 'x',
    author: { login: 'octocat', id: 101 },
    title: 't',
    body: 'b',
    labels: [],
};

const write = (over: Partial<AgentTriggerWrite> = {}): AgentTriggerWrite => ({
    kind: 'github_comment',
    on: 'pr',
    repos: ['acme/web'],
    command: 'triage',
    minPermission: 'write',
    enabled: true,
    ...over,
});

let sql: Sql;
let store: AgentTriggerStore;
const clock = { t: Date.now() };
const now = () => new Date(clock.t);
const storeOf = (orgId: string) => createAgentTriggerStore({ sql, orgId, now });
const commentId = () => randomInt(1, 2_000_000_000);
const created = (r: { id: string } | { refused: true }): string => {
    if (!('id' in r)) throw new Error('create was refused');
    return r.id;
};

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = storeOf(ORG);
});

beforeEach(() => {
    clock.t = Date.now();
});

describe.skipIf(!enabled)('agent trigger store', () => {
    it('creates, reads, replaces and removes a trigger', async () => {
        const agent = await insertAgent(sql, ORG);
        const id = created(await store.create(agent, write({ repos: ['Acme/Web'] }), null));
        const view = await store.get(agent, id);
        expect(view).toMatchObject({ id, agentId: agent, repos: ['acme/web'], on: 'pr', enabled: true });
        expect(view?.createdAt).toBeTruthy();
        expect(await store.list(agent)).toEqual([view]);

        clock.t += SECOND_MS;
        expect(await store.update(agent, id, write({ on: 'both', enabled: false }))).toEqual({ id });
        const replaced = await store.get(agent, id);
        expect(replaced).toMatchObject({ on: 'both', enabled: false });
        expect(Date.parse(replaced!.updatedAt)).toBeGreaterThan(Date.parse(view!.updatedAt));

        expect(await store.remove(agent, id)).toBe('removed');
        expect(await store.get(agent, id)).toBeNull();
        expect(await store.list(agent)).toEqual([]);
        expect(await store.remove(agent, id)).toBe('not_found');
    });

    it('refuses an overlapping command and lets disjoint ones coexist', async () => {
        const a = await insertAgent(sql, ORG);
        const b = await insertAgent(sql, ORG);
        const command = `c${commentId()}`;
        const first = await store.create(a, write({ command }), null);
        expect(first).toHaveProperty('id');
        expect(
            await store.create(b, write({ command, on: 'both', repos: ['acme/web', 'acme/api'] }), null)
        ).toMatchObject({
            refused: true,
            code: 'AGENT_TRIGGER_CONFLICT',
        });
        expect(await store.create(b, write({ command, on: 'issue' }), null)).toHaveProperty('id');
        expect(await store.create(b, write({ command, on: 'issue', repos: ['acme/api'] }), null)).toHaveProperty('id');
        expect(await store.create(b, write({ command: `${command}-review` }), null)).toHaveProperty('id');

        const racing = `r${commentId()}`;
        const results = await Promise.all([
            store.create(a, write({ command: racing }), null),
            storeOf(ORG).create(b, write({ command: racing }), null),
        ]);
        expect(results.filter((r) => 'id' in r)).toHaveLength(1);
    });

    it('matches an enabled trigger by command, target kind and repository', async () => {
        const agent = await insertAgent(sql, ORG);
        const triage = `t${commentId()}`;
        const issues = `i${commentId()}`;
        const off = `o${commentId()}`;
        const triageId = created(await store.create(agent, write({ command: triage }), null));
        const issuesId = created(await store.create(agent, write({ command: issues, on: 'issue' }), null));
        created(await store.create(agent, write({ command: off, on: 'both', enabled: false }), null));

        const ask = (command: string, on: 'pr' | 'issue', repo: string) =>
            store.match({ kind: 'github_comment', command, on, repo });
        expect((await ask(triage, 'pr', 'Acme/Web'))?.id).toBe(triageId);
        expect(await ask(triage, 'issue', 'Acme/Web')).toBeNull();
        expect(await ask(off, 'pr', 'acme/web')).toBeNull();
        expect(await ask(triage, 'pr', 'acme/api')).toBeNull();
        expect((await ask(issues, 'issue', 'acme/web'))?.id).toBe(issuesId);
    });

    it('isolates organizations and cascades from the agent', async () => {
        const agent = await insertAgent(sql, ORG);
        const command = `x${commentId()}`;
        const id = created(await store.create(agent, write({ command }), null));
        const other = storeOf(OTHER);
        expect(await other.list(agent)).toEqual([]);
        expect(await other.get(agent, id)).toBeNull();
        expect(await other.match({ kind: 'github_comment', command, on: 'pr', repo: 'acme/web' })).toBeNull();

        await sql`delete from agent where org_id = ${ORG} and id = ${agent}`;
        const rows = await sql`select 1 from agent_trigger where org_id = ${ORG} and id = ${id}`;
        expect(rows).toHaveLength(0);
    });

    it('queues one pending command per comment', async () => {
        const queue = storeOf(QUEUE_ONE);
        const id = commentId();
        const first = await queue.enqueue({ ...EVENT, commentId: id }, LEASE_MS);
        expect(first).toMatchObject({ token: expect.any(String), id: expect.any(String) });
        expect(await queue.enqueue({ ...EVENT, commentId: id }, LEASE_MS)).toBeNull();
        expect(await queue.enqueue({ ...EVENT, commentId: id + 1 }, LEASE_MS)).not.toBeNull();
        const rows = await sql`select 1 from agent_trigger_pending where org_id = ${QUEUE_ONE}`;
        expect(rows).toHaveLength(2);
    });

    it('leases a pending command to one replica until the lease lapses', async () => {
        const replicaOne = storeOf(QUEUE_TWO);
        const replicaTwo = storeOf(QUEUE_TWO);
        const claim = await replicaOne.enqueue({ ...EVENT, commentId: commentId() }, LEASE_MS);
        // The enqueue claim is a lease too: settle it as a retry so the row is a plain due row.
        await replicaOne.settle(claim!.token, claim!.id, {
            kind: 'retry',
            reason: 'upstream-error',
            retryAfterMs: null,
        });
        clock.t += 31 * SECOND_MS;

        const one = await replicaOne.lease(10, LEASE_MS);
        expect(one?.items.map((i) => i.id)).toEqual([claim!.id]);
        expect(await replicaTwo.lease(10, LEASE_MS)).toBeNull();
        clock.t += LEASE_MS + 1;
        const two = await replicaTwo.lease(10, LEASE_MS);
        expect(two?.items.map((i) => i.id)).toEqual([claim!.id]);
        expect(two?.token).not.toBe(one?.token);
    });

    it('settles under the token, doubling the backoff and honouring retry-after', async () => {
        const queue = storeOf(QUEUE_THREE);
        const claim = (await queue.enqueue({ ...EVENT, commentId: commentId() }, LEASE_MS))!;
        const stateOf = async () => {
            const [row] = await sql<{ attempts: number; next_attempt_at: Date | null }[]>`
                select attempts, next_attempt_at from agent_trigger_pending where org_id = ${QUEUE_THREE} and id = ${claim.id}
            `;
            return row;
        };
        const retry = (retryAfterMs: number | null) => ({
            kind: 'retry' as const,
            reason: 'upstream-error',
            retryAfterMs,
        });

        expect(await queue.settle(crypto.randomUUID(), claim.id, retry(null))).toBe(false);
        expect((await stateOf())?.attempts).toBe(0);

        let token = claim.token;
        const expectations: [number | null, number, number][] = [
            [null, 1, 30 * SECOND_MS],
            [null, 2, 60 * SECOND_MS],
            [150_000, 3, 150_000],
        ];
        for (const [retryAfterMs, attempts, aheadMs] of expectations) {
            const at = clock.t;
            expect(await queue.settle(token, claim.id, retry(retryAfterMs))).toBe(true);
            const row = await stateOf();
            expect(row?.attempts).toBe(attempts);
            expect(row!.next_attempt_at!.getTime() - at).toBe(aheadMs);
            clock.t = row!.next_attempt_at!.getTime() + 1;
            token = (await queue.lease(10, LEASE_MS))!.token;
        }

        expect(await queue.settle(token, claim.id, { kind: 'done' })).toBe(true);
        expect(await stateOf()).toBeUndefined();
        expect(await queue.settle(token, claim.id, { kind: 'done' })).toBe(false);
    });
});
