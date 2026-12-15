import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AgentWrite } from '@factory-ai/core/contract';
import { mintAgentToken } from '../src/auth/access-token.js';
import { hashToken } from '../src/auth/session.js';
import { createAuthStore, type AuthStore } from '../src/auth/store.js';
import { createAgentStore } from '../src/db/agents/agent-store.js';
import { EXPORT_OMITTED_COLUMNS } from '../src/db/org-export.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';

const enabled = Boolean(process.env.DATABASE_URL);

const ORG = testOrg();
const SECOND_ORG = testOrg();
const ACTOR = testUser('token-admin');

const db = useTestDb({ orgs: [ORG, SECOND_ORG], users: [ACTOR] });

let auth: AuthStore;
let agents: ReturnType<typeof createAgentStore>;
let otherOrgAgents: ReturnType<typeof createAgentStore>;

beforeAll(() => {
    if (!enabled) return;
    auth = createAuthStore({ sql: db.sql });
    agents = createAgentStore({ sql: db.sql, orgId: ORG });
    otherOrgAgents = createAgentStore({ sql: db.sql, orgId: SECOND_ORG });
});

const write = (overrides: Partial<AgentWrite> = {}): AgentWrite => ({
    slug: `agent-${randomUUID().slice(0, 8)}`,
    name: 'Triage',
    description: '',
    promptTemplate: 'Look at the issue',
    params: [],
    workflowId: null,
    paramMap: null,
    repos: ['acme/web'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'default',
    skills: [],
    model: null,
    ...overrides,
});

const newAgent = async (store = agents, overrides: Partial<AgentWrite> = {}): Promise<string> => {
    const made = await store.create(write(overrides), ACTOR.id);
    if ('refused' in made) throw new Error(`agent refused: ${made.code}`);
    return made.id;
};

/** Mints a token for the agent and returns its secret and row id. */
const issue = async (orgId: string, agentId: string, expiresAt: Date | null = null) => {
    const token = mintAgentToken();
    const row = await auth.createAgentToken({
        orgId,
        agentId,
        createdBy: ACTOR.id,
        label: 'ci',
        tokenHash: hashToken(token),
        expiresAt,
    });
    if (row === 'unknown_agent') throw new Error('agent missing');
    return { token, id: row.id, hash: hashToken(token) };
};

describe.skipIf(!enabled)('agent tokens', () => {
    it('binds a token to an existing agent, refuses a repeated hash and removes tokens with their agent', async () => {
        const agentId = await newAgent();
        const missing = await auth.createAgentToken({
            orgId: ORG,
            agentId: randomUUID(),
            createdBy: ACTOR.id,
            label: 'ci',
            tokenHash: hashToken(mintAgentToken()),
            expiresAt: null,
        });
        expect(missing).toBe('unknown_agent');

        const hash = hashToken(mintAgentToken());
        const input = { orgId: ORG, agentId, createdBy: ACTOR.id, label: 'ci', tokenHash: hash, expiresAt: null };
        const first = await auth.createAgentToken(input);
        expect(first).not.toBe('unknown_agent');
        await expect(auth.createAgentToken(input)).rejects.toMatchObject({
            constraint_name: 'agent_token_hash_uk',
        });

        const tokenId = (first as { id: string }).id;
        expect(await auth.listAgentTokens(ORG, agentId)).toHaveLength(1);
        expect(await agents.remove(agentId)).toBe('removed');
        const left = await db.sql`select id from agent_token where org_id = ${ORG} and id = ${tokenId}`;
        expect(left).toHaveLength(0);
    });

    it('resolves an active token to its org and agent and touches last use once a minute', async () => {
        const agentId = await newAgent();
        const { id, hash } = await issue(ORG, agentId);
        await db.sql`update agent_token set last_used_at = now() - interval '2 minutes' where id = ${id}`;
        const before = (await db.sql`select last_used_at from agent_token where id = ${id}`)[0]!.last_used_at as Date;

        const first = await auth.findAgentToken(hash);
        expect(first).toEqual({ orgId: ORG, agentId, id, label: 'ci' });
        const touched = (await db.sql`select last_used_at from agent_token where id = ${id}`)[0]!.last_used_at as Date;
        expect(touched.getTime()).toBeGreaterThan(before.getTime());

        expect(await auth.findAgentToken(hash)).toEqual(first);
        const again = (await db.sql`select last_used_at from agent_token where id = ${id}`)[0]!.last_used_at as Date;
        expect(again.getTime()).toBe(touched.getTime());
    });

    it('refuses a revoked, an expired and an unknown token and accepts an unexpired one', async () => {
        const agentId = await newAgent();
        const revoked = await issue(ORG, agentId);
        expect(await auth.revokeAgentToken(ORG, agentId, revoked.id, ACTOR.id)).toBe('revoked');
        const expired = await issue(ORG, agentId);
        await db.sql`update agent_token set expires_at = now() - interval '1 day' where id = ${expired.id}`;
        const future = await issue(ORG, agentId, new Date(Date.now() + 86_400_000));

        expect(await auth.findAgentToken(revoked.hash)).toBeNull();
        expect(await auth.findAgentToken(expired.hash)).toBeNull();
        expect(await auth.findAgentToken(future.hash)).toMatchObject({ id: future.id, agentId });
        expect(await auth.findAgentToken(hashToken(mintAgentToken()))).toBeNull();
    });

    it('revokes every token when an agent is disabled and never revives them on enable', async () => {
        const agentId = await newAgent();
        const one = await issue(ORG, agentId);
        const two = await issue(ORG, agentId);
        expect(await agents.setEnabled(agentId, false)).toBe(true);
        expect(await agents.setEnabled(agentId, true)).toBe(true);
        for (const t of [one, two]) {
            const row = (await db.sql`select revoked_at from agent_token where id = ${t.id}`)[0]!;
            expect(row.revoked_at).not.toBeNull();
            expect(await auth.findAgentToken(t.hash)).toBeNull();
        }

        const secondId = await newAgent();
        const third = await issue(ORG, secondId);
        const result = await agents.update(secondId, { ...write(), enabled: false });
        expect(result).toEqual({ id: secondId });
        const row = (await db.sql`select revoked_at from agent_token where id = ${third.id}`)[0]!;
        expect(row.revoked_at).not.toBeNull();

        // A token created while the agent is disabled is inert until the agent is enabled.
        const inert = await issue(ORG, secondId);
        expect(await auth.findAgentToken(inert.hash)).toBeNull();
        await agents.setEnabled(secondId, true);
        expect(await auth.findAgentToken(inert.hash)).toMatchObject({ id: inert.id });
    });

    it('does not let a new agent with a reused slug inherit tokens', async () => {
        const slug = `triage-${randomUUID().slice(0, 8)}`;
        const oldId = await newAgent(agents, { slug });
        const old = await issue(ORG, oldId);
        expect(await agents.remove(oldId)).toBe('removed');
        const newId = await newAgent(agents, { slug });

        expect(await auth.findAgentToken(old.hash)).toBeNull();
        expect(await auth.listAgentTokens(ORG, newId)).toEqual([]);
    });

    it('scopes list and revoke to the organization and the agent', async () => {
        const agentX = await newAgent();
        const agentY = await newAgent();
        const token = await issue(ORG, agentX);
        // The other organization needs an agent of its own only to prove it sees nothing of ORG's.
        await newAgent(otherOrgAgents);

        expect(await auth.listAgentTokens(SECOND_ORG, agentX)).toEqual([]);
        expect(await auth.revokeAgentToken(SECOND_ORG, agentX, token.id, ACTOR.id)).toBe('missing');
        expect(await auth.revokeAgentToken(ORG, agentY, token.id, ACTOR.id)).toBe('missing');
        expect(await auth.findAgentToken(token.hash)).toMatchObject({ id: token.id });
    });

    it('audits issue and revoke without a secret and omits the hash from the export', async () => {
        const agentId = await newAgent();
        const { token, id } = await issue(ORG, agentId);
        expect(await auth.revokeAgentToken(ORG, agentId, id, ACTOR.id)).toBe('revoked');

        const rows = await db.sql<{ action: string; target: string; detail: unknown }[]>`
            select action, target, detail from audit_event where org_id = ${ORG} and target = ${id} order by at
        `;
        expect(rows.map((r) => r.action)).toEqual(['token.agent.mint', 'token.agent.revoke']);
        expect(rows.every((r) => r.target === id)).toBe(true);
        expect(rows[0]!.detail).toEqual({ label: 'ci', agentId });
        expect(JSON.stringify(rows)).not.toContain(token);
        expect(EXPORT_OMITTED_COLUMNS.agent_token).toEqual(['token_hash']);
    });
});
