import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import {
    addBindingsInTx,
    bindingsOf,
    dismissRequirementInTx,
    recordMissingInTx,
    requireAtRuntimeInTx,
    requirementsOf,
    unboundProvidersInTx,
} from '../src/db/connection-bindings.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { newAgent } from './fixtures-agents.js';
import { oauthConnection } from './fixtures-connections.js';
import { useTestDb } from './harness.js';

/** A bot-owned thread's connections: a revoked delegation stops counting, an admin answers for the bot. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const ADMIN = testUser('bot-req-admin');
const MEMBER = testUser('bot-req-member');
const db = useTestDb({ orgs: [ORG], users: [ADMIN, MEMBER] });

let sql: Sql;
beforeAll(() => {
    if (enabled) sql = db.sql;
});

const botRoot = async (botUserId: string): Promise<string> => {
    const id = randomUUID();
    await sql`
        insert into job (org_id, id, command, root_job_id, created_by, execution_user_id)
        values (${ORG}, ${id}, 'work', ${id}, null, ${botUserId})
    `;
    return id;
};

const bind = (rootJobId: string, userId: string, admin: boolean, connectionId: string) =>
    sql.begin(async (tx) => {
        const [root] = await tx<
            { binding_revision: number }[]
        >`select binding_revision from job where id = ${rootJobId}`;
        return addBindingsInTx(tx, {
            orgId: ORG,
            rootJobId,
            expectedRevision: root!.binding_revision,
            connectionIds: [connectionId],
            actor: { userId, admin },
            source: 'requirement',
        });
    });

describe.skipIf(!enabled)('a bot-owned thread and its delegated connections', () => {
    it('stops counting a binding as live once its delegation is revoked', async () => {
        const agent = await newAgent(sql, ORG);
        const connection = await oauthConnection(sql, ORG, ADMIN.id);
        await agent.store.delegateConnection(agent.id, connection.id, ADMIN.id);
        const rootJobId = await botRoot(agent.botUserId);
        expect((await bind(rootJobId, ADMIN.id, true, connection.id)).ok).toBe(true);
        expect((await bindingsOf(sql, ORG, rootJobId)).map((b) => b.live)).toEqual([true]);
        expect(await unboundProvidersInTx(sql, { orgId: ORG, rootJobId, required: ['jira'] })).toEqual([]);

        await agent.store.revokeConnection(agent.id, connection.id, ADMIN.id);

        expect((await bindingsOf(sql, ORG, rootJobId)).map((b) => b.live)).toEqual([false]);
        expect(await unboundProvidersInTx(sql, { orgId: ORG, rootJobId, required: ['jira'] })).toEqual(['jira']);
        const answer = await sql.begin((tx) =>
            requireAtRuntimeInTx(tx, { orgId: ORG, rootJobId, askedJobId: rootJobId, claimSeq: 1, provider: 'jira' })
        );
        expect(answer).toBe('waiting');
    });

    it('lets an admin bind and dismiss for a bot, and nobody else', async () => {
        const agent = await newAgent(sql, ORG);
        const connection = await oauthConnection(sql, ORG, ADMIN.id);
        await agent.store.delegateConnection(agent.id, connection.id, ADMIN.id);
        const rootJobId = await botRoot(agent.botUserId);
        await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG, rootJobId, providers: ['jira'] }));

        expect(await bind(rootJobId, MEMBER.id, false, connection.id)).toEqual({
            ok: false,
            reason: 'not-execution-user',
        });
        expect(
            await sql.begin((tx) =>
                dismissRequirementInTx(tx, { orgId: ORG, rootJobId, provider: 'jira', userId: MEMBER.id })
            )
        ).toBe('missing');
        // An admin cannot lend a connection the bot was never delegated.
        const undelegated = await oauthConnection(sql, ORG, ADMIN.id);
        expect(await bind(rootJobId, ADMIN.id, true, undelegated.id)).toEqual({ ok: false, reason: 'not-authorized' });

        expect((await bind(rootJobId, ADMIN.id, true, connection.id)).ok).toBe(true);
        expect(await requirementsOf(sql, ORG, rootJobId)).toEqual([]);
    });

    it('does not let an admin answer for a person’s thread', async () => {
        const connection = await oauthConnection(sql, ORG, MEMBER.id);
        const id = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, created_by, execution_user_id)
            values (${ORG}, ${id}, 'work', ${id}, ${MEMBER.id}, ${MEMBER.id})
        `;
        expect(await bind(id, ADMIN.id, true, connection.id)).toEqual({ ok: false, reason: 'not-execution-user' });
    });

    it('satisfies a waiting requirement when a connection is delegated afterwards', async () => {
        const agent = await newAgent(sql, ORG);
        const rootJobId = await botRoot(agent.botUserId);
        await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG, rootJobId, providers: ['jira'] }));
        expect(await requirementsOf(sql, ORG, rootJobId)).toHaveLength(1);
        const connection = await oauthConnection(sql, ORG, ADMIN.id);

        await agent.store.delegateConnection(agent.id, connection.id, ADMIN.id);

        expect(await requirementsOf(sql, ORG, rootJobId)).toEqual([]);
        expect((await bindingsOf(sql, ORG, rootJobId)).map((b) => [b.connectionId, b.live])).toEqual([
            [connection.id, true],
        ]);
    });

    it('leaves another agent’s waiting thread alone', async () => {
        const agent = await newAgent(sql, ORG);
        const other = await newAgent(sql, ORG);
        const rootJobId = await botRoot(other.botUserId);
        await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG, rootJobId, providers: ['jira'] }));
        const connection = await oauthConnection(sql, ORG, ADMIN.id);
        await agent.store.delegateConnection(agent.id, connection.id, ADMIN.id);
        expect(await requirementsOf(sql, ORG, rootJobId)).toHaveLength(1);
    });
});
