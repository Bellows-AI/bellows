import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { createMembershipStore } from '../src/auth/membership-store.js';
import { hashToken } from '../src/auth/session.js';
import { createAuthStore, type AuthStore } from '../src/auth/store.js';
import { insertBot } from '../src/db/agents/agent-bot.js';
import { createAgentStore } from '../src/db/agents/agent-store.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { agentWrite, newAgent } from './fixtures-agents.js';
import { useTestDb } from './harness.js';

const enabled = Boolean(process.env.DATABASE_URL);
const ORG_A = testOrg();
const ORG_B = testOrg();
const ALICE = testUser('bot-alice');
const BOB = testUser('bot-bob');
const db = useTestDb({ orgs: [ORG_A, ORG_B], users: [ALICE, BOB] });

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
        await expect(store.createSession(hashToken(randomUUID()), human.user.id, expires, ORG_A)).resolves.toBeUndefined();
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
        const [row] = await sql<{ kind: string; bot_org_id: string; display_name: string; github_user_id: string | null }[]>`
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
