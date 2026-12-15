import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import {
    addBindingsInTx,
    bindingsOf,
    dismissRequirementInTx,
    liveOAuthConnectionsOf,
    lockThreadRootInTx,
    recordMissingInTx,
    requireAtRuntimeInTx,
    requirementsOf,
    resolveBindingsInTx,
    unboundProvidersInTx,
} from '../src/db/connection-bindings.js';
import { createConnectionGrants } from '../src/db/connection-grants.js';
import { createConnectionStore } from '../src/db/connection-store.js';
import { createCredentialResolver } from '../src/integrations/credential-resolver.js';
import { createGrantLineage } from '../src/integrations/grant-lineage.js';
import { contextOfExecution } from '../src/integrations/trusted-context.js';
import { createFakeOAuth } from '../test/integrations-fake-provider.js';
import { createMembershipStore } from '../src/auth/membership-store.js';
import { hashToken } from '../src/auth/session.js';
import { createAuthStore, type AuthStore } from '../src/auth/store.js';
import { insertBot } from '../src/db/agents/agent-bot.js';
import { createAgentStore } from '../src/db/agents/agent-store.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { agentWrite, newAgent } from './fixtures-agents.js';
import { legacyConnection, oauthConnection } from './fixtures-connections.js';
import { useTestDb } from './harness.js';
import { attachJira, bindConnections, lineageHarness, newRoot, seedGrantSecret } from './integration-store-faults.js';

const enabled = Boolean(process.env.DATABASE_URL);
const ORG_A = testOrg();
const ORG_B = testOrg();
const ORG_C = testOrg();
const ALICE = testUser('bot-alice');
const BOB = testUser('bot-bob');
const db = useTestDb({ orgs: [ORG_A, ORG_B, ORG_C], users: [ALICE, BOB], max: 8 });

let sql: Sql;
let store: AuthStore;
beforeAll(() => {
    if (enabled) {
        sql = db.sql;
        store = createAuthStore({ sql });
    }
});

const agentRow = (orgId: string, botUserId: string) => sql`
    insert into agent (org_id, slug, name, prompt_template, repos, repo, executor, bot_user_id)
    values (${orgId}, ${'a-' + randomUUID().slice(0, 8)}, 'Agent', 'go', ${sql.array(['acme/web'])}, 'acme/web',
            'default', ${botUserId})
`;

const newIdentity = () => ({
    githubUserId: Math.floor(Math.random() * 2 ** 31) + 1,
    login: 'octo-' + randomUUID().slice(0, 6),
    displayName: null,
    avatarUrl: null,
});

describe.skipIf(!enabled)('the agent bot identity', () => {
    it('allows a null github id only for an agent identity owned by an organization', async () => {
        const human = (githubUserId: number | null, botOrg: string | null) => sql`
            insert into app_user (github_login, github_user_id, kind, bot_org_id)
            values (${'l-' + randomUUID().slice(0, 8)}, ${githubUserId}, 'human', ${botOrg})
        `;
        const bot = (githubUserId: number | null, botOrg: string | null) => sql`
            insert into app_user (github_login, github_user_id, kind, bot_org_id)
            values (${'l-' + randomUUID().slice(0, 8)}, ${githubUserId}, 'agent', ${botOrg})
        `;
        const identityCk = { constraint_name: 'app_user_identity_ck' };
        await expect(human(null, null)).rejects.toMatchObject(identityCk);
        await expect(bot(Math.floor(Math.random() * 2 ** 31) + 1, ORG_A)).rejects.toMatchObject(identityCk);
        await expect(bot(null, null)).rejects.toMatchObject(identityCk);
        await expect(human(Math.floor(Math.random() * 2 ** 31) + 1, ORG_A)).rejects.toMatchObject(identityCk);
        await expect(bot(null, ORG_A)).resolves.toBeDefined();
    });

    it('binds a bot to one agent in its own organization', async () => {
        const bot = await insertBot(sql, ORG_A, 'Bot');
        await expect(agentRow(ORG_A, bot)).resolves.toBeDefined();
        await expect(agentRow(ORG_A, bot)).rejects.toMatchObject({ constraint_name: 'agent_bot_uk' });
        const other = await insertBot(sql, ORG_A, 'Other');
        await expect(agentRow(ORG_B, other)).rejects.toMatchObject({ constraint_name: 'agent_bot_fk' });
    });

    it('accepts the agent role only for a bot in its own organization', async () => {
        const bot = await insertBot(sql, ORG_A, 'Bot');
        await sql`delete from org_membership where user_id = ${bot}`;
        const [botRow] = await sql<{ github_login: string }[]>`
            select github_login from app_user where id = ${bot}
        `;
        const login = botRow!.github_login;
        const member = (orgId: string, userId: string, role: string) => sql`
            insert into org_membership (org_id, github_login, user_id, role)
            values (${orgId}, ${login}, ${userId}, ${role})
        `;
        const agentCk = { constraint_name: 'org_membership_agent_ck' };
        await expect(member(ORG_A, bot, 'agent')).resolves.toBeDefined();
        await sql`delete from org_membership where user_id = ${bot}`;
        await expect(member(ORG_A, bot, 'member')).rejects.toMatchObject(agentCk);
        await expect(member(ORG_B, bot, 'agent')).rejects.toMatchObject(agentCk);
        await expect(member(ORG_A, ALICE.id, 'agent')).rejects.toMatchObject(agentCk);
    });

    it('refuses a session, an access token and an oauth grant for a bot', async () => {
        const bot = await insertBot(sql, ORG_A, 'Bot');
        const credentialCk = { constraint_name: 'agent_identity_credential_ck' };
        const expires = new Date(Date.now() + 60_000);
        await expect(store.createSession(hashToken(randomUUID()), bot, expires, ORG_A)).rejects.toMatchObject(
            credentialCk
        );
        await expect(
            store.createAccessToken({
                orgId: ORG_A,
                kind: 'personal',
                userId: bot,
                createdBy: bot,
                label: 'x',
                tokenHash: hashToken(randomUUID()),
            })
        ).rejects.toMatchObject(credentialCk);
        await expect(
            store.createAccessToken({
                orgId: ORG_A,
                kind: 'org',
                userId: null,
                createdBy: bot,
                label: 'x',
                tokenHash: hashToken(randomUUID()),
            })
        ).rejects.toMatchObject(credentialCk);
        const clientId = `c-${randomUUID().slice(0, 8)}`;
        await sql`insert into oauth_client (client_id, kind, redirect_uris) values (${clientId}, 'dcr', '{http://127.0.0.1/cb}')`;
        const grant = (userId: string) => sql`
            insert into oauth_grant_family (client_id, user_id, org_id, resource, scopes, expires_at)
            values (${clientId}, ${userId}, ${ORG_A}, 'https://example.test/api', ${sql.array(['factory:full'])},
                    now() + interval '1 hour')
        `;
        await expect(grant(bot)).rejects.toMatchObject(credentialCk);

        const human = await store.signIn(newIdentity(), ORG_A, [{ id: ORG_A, name: ORG_A }]);
        await expect(
            store.createSession(hashToken(randomUUID()), human.user.id, expires, ORG_A)
        ).resolves.toBeUndefined();
        await expect(grant(human.user.id)).resolves.toBeDefined();
    });

    it('never matches a bot on sign-in', async () => {
        const bot = await insertBot(sql, ORG_A, 'Bot');
        const caller = await store.signIn(newIdentity(), ORG_A, [{ id: ORG_A, name: ORG_A }]);
        expect(caller.user.id).not.toBe(bot);
        const [row] = await sql<{ display_name: string; kind: string }[]>`
            select display_name, kind from app_user where id = ${bot}
        `;
        expect(row).toEqual({ display_name: 'Bot', kind: 'agent' });
        const [count] = await sql<{ n: number }[]>`
            select count(*)::int as n from org_membership where user_id = ${bot}
        `;
        expect(count!.n).toBe(1);
    });

    it('keeps bots out of the roster, the member count, the re-check pass and the invitation basis', async () => {
        const bot = await insertBot(sql, ORG_A, 'Bot');
        const identity = newIdentity();
        const human = await store.signIn(identity, ORG_A, [{ id: ORG_A, name: ORG_A }]);
        expect((await store.listMembers(ORG_A)).map((m) => m.userId)).toEqual([human.user.id]);
        expect((await store.describeOrganization(ORG_A))?.members).toBe(1);
        const due = await createMembershipStore({ sql }).due(new Date(Date.now() + 3_600_000), 100);
        expect(due.map((d) => d.userId)).not.toContain(bot);
        expect((await store.invitationBasis(ORG_A))?.githubUserIds).toEqual([identity.githubUserId]);
    });

    it('answers missing when an admin changes the role of, or removes, a bot', async () => {
        const bot = await insertBot(sql, ORG_A, 'Bot');
        const human = await store.signIn(newIdentity(), ORG_A, [{ id: ORG_A, name: ORG_A }]);
        await expect(store.setMemberRole(ORG_A, bot, 'admin', human.user.id)).resolves.toBe('missing');
        await expect(store.blockMember(ORG_A, bot, human.user.id)).resolves.toBe('missing');
        const [row] = await sql<{ role: string }[]>`select role from org_membership where user_id = ${bot}`;
        expect(row?.role).toBe('agent');
    });

    it('creates the bot, its membership and the agent in one transaction', async () => {
        const agents = createAgentStore({ sql, orgId: ORG_A });
        const created = await agents.create(agentWrite({ slug: 'triage', name: 'Triage' }), null);
        if ('refused' in created) throw new Error('create refused');
        const view = await agents.get(created.id);
        const bot = view!.botUserId!;
        const [row] = await sql<
            { kind: string; bot_org_id: string; display_name: string; github_user_id: string | null }[]
        >`
            select kind, bot_org_id, display_name, github_user_id from app_user where id = ${bot}
        `;
        expect(row).toEqual({ kind: 'agent', bot_org_id: ORG_A, display_name: 'Triage', github_user_id: null });
        const memberships = await sql<{ role: string }[]>`select role from org_membership where user_id = ${bot}`;
        expect(memberships).toEqual([{ role: 'agent' }]);
        await expect(agents.create(agentWrite({ slug: 'triage' }), null)).resolves.toMatchObject({
            refused: true,
            code: 'AGENT_SLUG_TAKEN',
        });
        const [count] = await sql<{ n: number }[]>`select count(*)::int as n from app_user where kind = 'agent'`;
        expect(count!.n).toBe(1);
    });

    it('renames the bot with the agent', async () => {
        const agent = await newAgent(sql, ORG_A, { name: 'Triage' });
        await agent.store.update(agent.id, agentWrite({ slug: agent.view.slug, name: 'Review' }));
        const [row] = await sql<{ display_name: string }[]>`
            select display_name from app_user where id = ${agent.botUserId}
        `;
        expect(row!.display_name).toBe('Review');
        expect((await agent.store.get(agent.id))!.botUserId).toBe(agent.botUserId);
    });

    it('removes the bot with an unreferenced agent and keeps it while a task references the agent', async () => {
        const used = await newAgent(sql, ORG_A);
        const spare = await newAgent(sql, ORG_A);
        const jobId = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, agent_id, agent_snapshot)
            values (${ORG_A}, ${jobId}, 'work', ${jobId}, ${used.id}, ${sql.json(used.snapshot as never)})
        `;
        await expect(used.store.remove(used.id)).resolves.toBe('in_use');
        const alive = (bot: string) => sql<{ n: number }[]>`
            select (select count(*) from app_user where id = ${bot})::int
                 + (select count(*) from org_membership where user_id = ${bot})::int as n
        `;
        expect((await alive(used.botUserId))[0]!.n).toBe(2);
        await expect(spare.store.remove(spare.id)).resolves.toBe('removed');
        expect((await alive(spare.botUserId))[0]!.n).toBe(0);
    });

    it('deletes an organization that holds an agent and its bot', async () => {
        await newAgent(sql, ORG_B);
        await expect(sql`delete from organization where id = ${ORG_B}`).resolves.toBeDefined();
        const [counts] = await sql<{ agents: number; bots: number; memberships: number }[]>`
            select (select count(*) from agent where org_id = ${ORG_B})::int as agents,
                   (select count(*) from app_user where bot_org_id = ${ORG_B})::int as bots,
                   (select count(*) from org_membership where org_id = ${ORG_B})::int as memberships
        `;
        expect(counts).toEqual({ agents: 0, bots: 0, memberships: 0 });
    });
});

describe.skipIf(!enabled)('the connections an admin lends an agent', () => {
    const audits = (action: string) => sql<{ target: string; detail: { agent: string } }[]>`
        select target, detail from audit_event where org_id = ${ORG_C} and action = ${action}
    `;
    const delegationRows = () => sql<{ delegated_by: string }[]>`
        select delegated_by from agent_connection_delegation where org_id = ${ORG_C}
    `;

    it('delegates an owned connection once and audits it', async () => {
        const agent = await newAgent(sql, ORG_C);
        const conn = await oauthConnection(sql, ORG_C, ALICE.id);
        await expect(agent.store.delegateConnection(agent.id, conn.id, ALICE.id)).resolves.toBe('delegated');
        await expect(agent.store.delegateConnection(agent.id, conn.id, ALICE.id)).resolves.toBe('already');
        expect(await delegationRows()).toEqual([{ delegated_by: ALICE.id }]);
        const rows = await audits('agent.connection.delegate');
        expect(rows).toHaveLength(1);
        expect(rows[0]!.target).toBe(conn.id);
        expect(rows[0]!.detail.agent).toBe(agent.id);
    });

    it('refuses to delegate a connection the admin does not own, an inactive one or an unknown one', async () => {
        const agent = await newAgent(sql, ORG_C);
        const good = await oauthConnection(sql, ORG_C, ALICE.id);
        const bobs = await oauthConnection(sql, ORG_C, BOB.id);
        const gone = await oauthConnection(sql, ORG_C, ALICE.id);
        await createConnectionStore({ sql, orgId: ORG_C }).disconnect(gone.id, { userId: ALICE.id });
        const legacy = await legacyConnection(sql, ORG_C, ALICE.id);
        for (const id of [bobs.id, gone.id, legacy, randomUUID()]) {
            await expect(agent.store.delegateConnection(agent.id, id, ALICE.id)).resolves.toBe('unknown_connection');
        }
        await expect(agent.store.delegateConnection(randomUUID(), good.id, ALICE.id)).resolves.toBe('unknown_agent');
        expect(await delegationRows()).toEqual([]);
        expect(await audits('agent.connection.delegate')).toEqual([]);
    });

    it('revokes a delegation and audits it, and answers not_found for a missing one', async () => {
        const agent = await newAgent(sql, ORG_C);
        const conn = await oauthConnection(sql, ORG_C, ALICE.id);
        await agent.store.delegateConnection(agent.id, conn.id, ALICE.id);
        await expect(agent.store.revokeConnection(agent.id, conn.id, ALICE.id)).resolves.toBe('revoked');
        const rows = await audits('agent.connection.revoke');
        expect(rows).toHaveLength(1);
        expect(rows[0]!.target).toBe(conn.id);
        await expect(agent.store.revokeConnection(agent.id, conn.id, ALICE.id)).resolves.toBe('not_found');
        expect(await audits('agent.connection.revoke')).toHaveLength(1);
    });

    it('binds a delegated connection for the bot, explicitly and as a default, and refuses an undelegated one', async () => {
        const agent = await newAgent(sql, ORG_C);
        const conn = await oauthConnection(sql, ORG_C, ALICE.id);
        await agent.store.delegateConnection(agent.id, conn.id, ALICE.id);
        const other = await oauthConnection(sql, ORG_C, ALICE.id);
        const resolve = (explicit: string[]) =>
            sql.begin((tx) =>
                resolveBindingsInTx(tx, {
                    orgId: ORG_C,
                    executionUser: agent.botUserId,
                    explicit,
                    providers: ['jira'],
                })
            );
        expect((await resolve([conn.id])).ok).toBe(true);
        expect(await resolve([other.id])).toEqual({ ok: false, reason: 'not-authorized' });
        const defaulted = await resolve([]);
        if (!defaulted.ok) throw new Error('default refused');
        expect(defaulted.bindings.map((b) => [b.connectionId, b.source])).toEqual([[conn.id, 'default']]);
    });

    it('drops a revoked delegation from the live connections of the thread', async () => {
        const agent = await newAgent(sql, ORG_C);
        const lent = await oauthConnection(sql, ORG_C, ALICE.id);
        const own = await oauthConnection(sql, ORG_C, ALICE.id);
        await agent.store.delegateConnection(agent.id, lent.id, ALICE.id);
        const botRoot = await newRoot(sql, ORG_C, agent.botUserId);
        const humanRoot = await newRoot(sql, ORG_C, ALICE.id);
        const bind = (rootJobId: string, userId: string, connectionId: string) =>
            sql.begin((tx) =>
                addBindingsInTx(tx, {
                    orgId: ORG_C,
                    rootJobId,
                    expectedRevision: 0,
                    connectionIds: [connectionId],
                    actor: { userId },
                    source: 'follow_up',
                })
            );
        expect((await bind(botRoot, agent.botUserId, lent.id)).ok).toBe(true);
        expect((await bind(humanRoot, ALICE.id, own.id)).ok).toBe(true);
        expect(await liveOAuthConnectionsOf(sql, ORG_C, botRoot)).toHaveLength(1);
        await agent.store.revokeConnection(agent.id, lent.id, ALICE.id);
        expect(await liveOAuthConnectionsOf(sql, ORG_C, botRoot)).toEqual([]);
        expect(await liveOAuthConnectionsOf(sql, ORG_C, humanRoot)).toHaveLength(1);
    });

    it('resolves a delegated credential for its bot and refuses it once revoked or for another bot', async () => {
        const agent = await newAgent(sql, ORG_C);
        const second = await newAgent(sql, ORG_C);
        const attached = await attachJira(createConnectionGrants({ sql, orgId: ORG_C }), ALICE.id, {
            externalAccountId: `acct-${randomUUID()}`,
            cloudId: `cloud-${randomUUID()}`,
        });
        const harness = lineageHarness(sql);
        await seedGrantSecret(sql, harness.open(), attached.grant, {
            accessToken: 'access-seed',
            accessExpiresAt: Date.now() + 3_600_000,
            refreshToken: 'refresh-0',
            authority: { scopes: ['fake:read'] },
        });
        await agent.store.delegateConnection(agent.id, attached.connectionId, ALICE.id);
        const rootJobId = await newRoot(sql, ORG_C, agent.botUserId);
        await bindConnections(sql, { orgId: ORG_C, rootJobId, userId: agent.botUserId }, [attached.connectionId]);
        const fake = createFakeOAuth();
        const lineage = createGrantLineage({
            sql,
            orgId: ORG_C,
            secrets: harness.open(),
            providers: (p) => (p === 'jira' ? fake.hooks : undefined),
            timing: { retryDelayMs: 0 },
        });
        const resolver = createCredentialResolver({ sql, orgId: ORG_C, secrets: harness.open(), lineage });
        const as = (executionUserId: string) =>
            resolver.resolveCredential(
                contextOfExecution({ orgId: ORG_C, executionUserId, jobId: randomUUID(), attempt: 1 }),
                { rootJobId, connectionId: attached.connectionId },
                {}
            );
        expect(await as(agent.botUserId)).toMatchObject({ ok: true });
        await agent.store.revokeConnection(agent.id, attached.connectionId, ALICE.id);
        const refused = { ok: false, outcome: { outcome: 'forbidden', reason: 'principal-mismatch' } };
        expect(await as(agent.botUserId)).toEqual(refused);
        expect(await as(second.botUserId)).toEqual(refused);
    });

    it('ends a delegation with its connection and removes it with its agent', async () => {
        const agent = await newAgent(sql, ORG_C);
        const kept = await oauthConnection(sql, ORG_C, ALICE.id);
        const dropped = await oauthConnection(sql, ORG_C, ALICE.id);
        await agent.store.delegateConnection(agent.id, kept.id, ALICE.id);
        await agent.store.delegateConnection(agent.id, dropped.id, ALICE.id);
        await createConnectionStore({ sql, orgId: ORG_C }).disconnect(dropped.id, { userId: ALICE.id });
        const [status] = await sql<
            { status: string }[]
        >`select status from connector_connection where id = ${dropped.id}`;
        expect(status!.status).toBe('disconnected');
        const [active] = await sql<{ n: number }[]>`
            select count(*)::int as n from agent_connection_delegation d
            join connector_connection c on c.id = d.connection_id
            where d.agent_id = ${agent.id} and c.status = 'active'
        `;
        expect(active!.n).toBe(1);

        const second = await newAgent(sql, ORG_C);
        const conn = await oauthConnection(sql, ORG_C, ALICE.id);
        await second.store.delegateConnection(second.id, conn.id, ALICE.id);
        await expect(second.store.remove(second.id)).resolves.toBe('removed');
        const [left] = await sql<{ n: number }[]>`
            select count(*)::int as n from agent_connection_delegation where agent_id = ${second.id}
        `;
        expect(left!.n).toBe(0);
    });

    it('lists the delegations of one agent', async () => {
        const agent = await newAgent(sql, ORG_C);
        const other = await newAgent(sql, ORG_C);
        const first = await oauthConnection(sql, ORG_C, ALICE.id);
        const second = await oauthConnection(sql, ORG_C, ALICE.id);
        const third = await oauthConnection(sql, ORG_C, ALICE.id);
        await agent.store.delegateConnection(agent.id, first.id, ALICE.id);
        await agent.store.delegateConnection(agent.id, second.id, ALICE.id);
        await other.store.delegateConnection(other.id, third.id, ALICE.id);
        const listed = await agent.store.delegations(agent.id);
        expect(listed.map((d) => d.connectionId)).toEqual([first.id, second.id]);
        for (const entry of listed) {
            expect(entry).toMatchObject({
                provider: 'jira',
                status: 'active',
                ownerLogin: ALICE.login,
                delegatedByLogin: ALICE.login,
            });
            expect(Object.keys(entry).sort()).toEqual(
                [
                    'bindable',
                    'connectionId',
                    'delegatedAt',
                    'delegatedByLogin',
                    'ownerLogin',
                    'provider',
                    'site',
                    'status',
                ].sort()
            );
        }
        expect(await other.store.delegations(other.id)).toHaveLength(1);
    });

    it('does not report a foreign key failing on the bot as in_use', async () => {
        const agent = await newAgent(sql, ORG_A);
        await sql`
            create table if not exists agent_bot_probe (bot uuid not null references app_user (id))
        `;
        await sql`insert into agent_bot_probe (bot) values (${agent.botUserId})`;
        await expect(agent.store.remove(agent.id)).rejects.toMatchObject({ code: '23503' });
        expect(await agent.store.get(agent.id)).not.toBeNull();
        await sql`drop table agent_bot_probe`;
    });
});

const botOwnedRoot = async (botUserId: string): Promise<string> => {
    const id = randomUUID();
    await sql`
        insert into job (org_id, id, command, root_job_id, created_by, execution_user_id)
        values (${ORG_C}, ${id}, 'work', ${id}, null, ${botUserId})
    `;
    return id;
};

const adminBind = (rootJobId: string, userId: string, admin: boolean, connectionId: string) =>
    sql.begin(async (tx) => {
        const [root] = await tx<
            { binding_revision: number }[]
        >`select binding_revision from job where id = ${rootJobId}`;
        return addBindingsInTx(tx, {
            orgId: ORG_C,
            rootJobId,
            expectedRevision: root!.binding_revision,
            connectionIds: [connectionId],
            actor: { userId, admin },
            source: 'requirement',
        });
    });

describe.skipIf(!enabled)('a bot-owned thread and its delegated connections', () => {
    it('stops counting a binding as live once its delegation is revoked', async () => {
        const agent = await newAgent(sql, ORG_C);
        const connection = await oauthConnection(sql, ORG_C, ALICE.id);
        await agent.store.delegateConnection(agent.id, connection.id, ALICE.id);
        const rootJobId = await botOwnedRoot(agent.botUserId);
        expect((await adminBind(rootJobId, ALICE.id, true, connection.id)).ok).toBe(true);
        expect((await bindingsOf(sql, ORG_C, rootJobId)).map((b) => b.live)).toEqual([true]);
        expect(await unboundProvidersInTx(sql, { orgId: ORG_C, rootJobId, required: ['jira'] })).toEqual([]);

        await agent.store.revokeConnection(agent.id, connection.id, ALICE.id);

        expect((await bindingsOf(sql, ORG_C, rootJobId)).map((b) => b.live)).toEqual([false]);
        expect(await unboundProvidersInTx(sql, { orgId: ORG_C, rootJobId, required: ['jira'] })).toEqual(['jira']);
        const answer = await sql.begin((tx) =>
            requireAtRuntimeInTx(tx, { orgId: ORG_C, rootJobId, askedJobId: rootJobId, claimSeq: 1, provider: 'jira' })
        );
        expect(answer).toBe('waiting');
    });

    it('lets an admin bind and dismiss for a bot, and nobody else', async () => {
        const agent = await newAgent(sql, ORG_C);
        const connection = await oauthConnection(sql, ORG_C, ALICE.id);
        await agent.store.delegateConnection(agent.id, connection.id, ALICE.id);
        const rootJobId = await botOwnedRoot(agent.botUserId);
        await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG_C, rootJobId, providers: ['jira'] }));

        expect(await adminBind(rootJobId, BOB.id, false, connection.id)).toEqual({
            ok: false,
            reason: 'not-execution-user',
        });
        expect(
            await sql.begin((tx) =>
                dismissRequirementInTx(tx, { orgId: ORG_C, rootJobId, provider: 'jira', userId: BOB.id })
            )
        ).toBe('missing');
        // An admin cannot lend a connection the bot was never delegated.
        const undelegated = await oauthConnection(sql, ORG_C, ALICE.id);
        expect(await adminBind(rootJobId, ALICE.id, true, undelegated.id)).toEqual({
            ok: false,
            reason: 'not-authorized',
        });

        expect((await adminBind(rootJobId, ALICE.id, true, connection.id)).ok).toBe(true);
        expect(await requirementsOf(sql, ORG_C, rootJobId)).toEqual([]);
    });

    it('reports a delegated connection with a reconnect-required grant as not bindable, as the bind refuses it', async () => {
        const agent = await newAgent(sql, ORG_C);
        const usable = await oauthConnection(sql, ORG_C, ALICE.id);
        const stale = await oauthConnection(sql, ORG_C, ALICE.id);
        await agent.store.delegateConnection(agent.id, usable.id, ALICE.id);
        await agent.store.delegateConnection(agent.id, stale.id, ALICE.id);
        await sql`update integration_grant set status = 'reconnect_required' where id = ${stale.grantId}`;
        const rootJobId = await botOwnedRoot(agent.botUserId);

        const listed = await agent.store.delegations(agent.id);
        expect(listed.map((d) => [d.connectionId, d.status, d.bindable]).sort()).toEqual(
            [
                [usable.id, 'active', true],
                [stale.id, 'active', false],
            ].sort()
        );
        expect(await adminBind(rootJobId, ALICE.id, true, stale.id)).toEqual({ ok: false, reason: 'not-authorized' });
        expect((await adminBind(rootJobId, ALICE.id, true, usable.id)).ok).toBe(true);
    });

    it('does not let an admin answer for a person’s thread', async () => {
        const connection = await oauthConnection(sql, ORG_C, BOB.id);
        const id = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, created_by, execution_user_id)
            values (${ORG_C}, ${id}, 'work', ${id}, ${BOB.id}, ${BOB.id})
        `;
        expect(await adminBind(id, ALICE.id, true, connection.id)).toEqual({ ok: false, reason: 'not-execution-user' });
    });

    it('satisfies a waiting requirement when a connection is delegated afterwards', async () => {
        const agent = await newAgent(sql, ORG_C);
        const rootJobId = await botOwnedRoot(agent.botUserId);
        await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG_C, rootJobId, providers: ['jira'] }));
        expect(await requirementsOf(sql, ORG_C, rootJobId)).toHaveLength(1);
        const connection = await oauthConnection(sql, ORG_C, ALICE.id);

        await agent.store.delegateConnection(agent.id, connection.id, ALICE.id);

        expect(await requirementsOf(sql, ORG_C, rootJobId)).toEqual([]);
        expect((await bindingsOf(sql, ORG_C, rootJobId)).map((b) => [b.connectionId, b.live])).toEqual([
            [connection.id, true],
        ]);
    });

    it('leaves another agent’s waiting thread alone', async () => {
        const agent = await newAgent(sql, ORG_C);
        const other = await newAgent(sql, ORG_C);
        const rootJobId = await botOwnedRoot(other.botUserId);
        await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG_C, rootJobId, providers: ['jira'] }));
        const connection = await oauthConnection(sql, ORG_C, ALICE.id);
        await agent.store.delegateConnection(agent.id, connection.id, ALICE.id);
        expect(await requirementsOf(sql, ORG_C, rootJobId)).toHaveLength(1);
    });

    describe('while a delegation binds the threads waiting for it', () => {
        const LOCK_WAIT_MS = 400;
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

        /**
         * Holds `rootJobId`'s thread lock in a transaction, starts `delegate`, lets it reach (and wait on) that
         * lock, then runs `whileHeld` in the holding transaction and commits.
         */
        const delegatingWhileHeld = async (
            rootJobId: string,
            delegate: () => Promise<unknown>,
            whileHeld: (tx: TransactionSql) => Promise<void>
        ): Promise<void> => {
            let release!: () => void;
            let locked!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            const ready = new Promise<void>((resolve) => (locked = resolve));
            const holder = sql.begin(async (tx) => {
                await lockThreadRootInTx(tx, ORG_C, rootJobId);
                locked();
                await gate;
                await whileHeld(tx);
            });
            await ready;
            const delegating = delegate();
            await sleep(LOCK_WAIT_MS);
            release();
            await Promise.all([holder, delegating]);
        };

        const revisionOf = async (rootJobId: string) => {
            const [row] = await sql<
                { binding_revision: number }[]
            >`select binding_revision from job where id = ${rootJobId}`;
            return row!.binding_revision;
        };

        it('does not deadlock with a disconnect, and one thread never undoes another', async () => {
            const agent = await newAgent(sql, ORG_C);
            const [first, second] = [
                await botOwnedRoot(agent.botUserId),
                await botOwnedRoot(agent.botUserId),
            ].sort() as [string, string];
            for (const rootJobId of [first, second]) {
                await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG_C, rootJobId, providers: ['jira'] }));
            }
            const connection = await oauthConnection(sql, ORG_C, ALICE.id);

            await delegatingWhileHeld(
                second,
                () => agent.store.delegateConnection(agent.id, connection.id, ALICE.id),
                async (tx) => {
                    await tx`update connector_connection set status = 'disconnected' where id = ${connection.id}`;
                }
            );

            expect((await bindingsOf(sql, ORG_C, first)).map((b) => b.connectionId)).toEqual([connection.id]);
            expect(await requirementsOf(sql, ORG_C, first)).toEqual([]);
            expect(await requirementsOf(sql, ORG_C, second)).toHaveLength(1);
        });

        it('leaves a requirement dismissed while it waited for the lock dismissed', async () => {
            const agent = await newAgent(sql, ORG_C);
            const rootJobId = await botOwnedRoot(agent.botUserId);
            await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG_C, rootJobId, providers: ['jira'] }));
            const connection = await oauthConnection(sql, ORG_C, ALICE.id);

            await delegatingWhileHeld(
                rootJobId,
                () => agent.store.delegateConnection(agent.id, connection.id, ALICE.id),
                async (tx) => {
                    const closed = await dismissRequirementInTx(tx, {
                        orgId: ORG_C,
                        rootJobId,
                        provider: 'jira',
                        userId: ALICE.id,
                        admin: true,
                    });
                    expect(closed).toBe('ok');
                }
            );

            expect(await bindingsOf(sql, ORG_C, rootJobId)).toEqual([]);
            expect(await revisionOf(rootJobId)).toBe(0);
        });

        it('does not bind again over a requirement an admin resolved while it waited for the lock', async () => {
            const agent = await newAgent(sql, ORG_C);
            const rootJobId = await botOwnedRoot(agent.botUserId);
            const manual = await oauthConnection(sql, ORG_C, ALICE.id);
            await agent.store.delegateConnection(agent.id, manual.id, ALICE.id);
            await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG_C, rootJobId, providers: ['jira'] }));
            const lent = await oauthConnection(sql, ORG_C, ALICE.id);

            await delegatingWhileHeld(
                rootJobId,
                () => agent.store.delegateConnection(agent.id, lent.id, ALICE.id),
                async (tx) => {
                    const [root] = await tx<
                        { binding_revision: number }[]
                    >`select binding_revision from job where id = ${rootJobId}`;
                    const added = await addBindingsInTx(tx, {
                        orgId: ORG_C,
                        rootJobId,
                        expectedRevision: root!.binding_revision,
                        connectionIds: [manual.id],
                        actor: { userId: ALICE.id, admin: true },
                        source: 'requirement',
                    });
                    expect(added).toEqual({ ok: true, revision: 1 });
                }
            );

            expect((await bindingsOf(sql, ORG_C, rootJobId)).map((b) => b.connectionId)).toEqual([manual.id]);
            expect(await revisionOf(rootJobId)).toBe(1);
        });
    });
});
