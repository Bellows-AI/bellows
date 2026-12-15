import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import {
    addBindingsInTx,
    bindingsOf,
    dismissRequirementInTx,
    lockThreadRootInTx,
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
const db = useTestDb({ orgs: [ORG], users: [ADMIN, MEMBER], max: 8 });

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

    it('reports a delegated connection with a reconnect-required grant as not bindable, as the bind refuses it', async () => {
        const agent = await newAgent(sql, ORG);
        const usable = await oauthConnection(sql, ORG, ADMIN.id);
        const stale = await oauthConnection(sql, ORG, ADMIN.id);
        await agent.store.delegateConnection(agent.id, usable.id, ADMIN.id);
        await agent.store.delegateConnection(agent.id, stale.id, ADMIN.id);
        await sql`update integration_grant set status = 'reconnect_required' where id = ${stale.grantId}`;
        const rootJobId = await botRoot(agent.botUserId);

        const listed = await agent.store.delegations(agent.id);
        expect(listed.map((d) => [d.connectionId, d.status, d.bindable]).sort()).toEqual(
            [
                [usable.id, 'active', true],
                [stale.id, 'active', false],
            ].sort()
        );
        expect(await bind(rootJobId, ADMIN.id, true, stale.id)).toEqual({ ok: false, reason: 'not-authorized' });
        expect((await bind(rootJobId, ADMIN.id, true, usable.id)).ok).toBe(true);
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
                await lockThreadRootInTx(tx, ORG, rootJobId);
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
            const agent = await newAgent(sql, ORG);
            const [first, second] = [await botRoot(agent.botUserId), await botRoot(agent.botUserId)].sort() as [
                string,
                string,
            ];
            for (const rootJobId of [first, second]) {
                await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG, rootJobId, providers: ['jira'] }));
            }
            const connection = await oauthConnection(sql, ORG, ADMIN.id);

            await delegatingWhileHeld(
                second,
                () => agent.store.delegateConnection(agent.id, connection.id, ADMIN.id),
                async (tx) => {
                    await tx`update connector_connection set status = 'disconnected' where id = ${connection.id}`;
                }
            );

            expect((await bindingsOf(sql, ORG, first)).map((b) => b.connectionId)).toEqual([connection.id]);
            expect(await requirementsOf(sql, ORG, first)).toEqual([]);
            expect(await requirementsOf(sql, ORG, second)).toHaveLength(1);
        });

        it('leaves a requirement dismissed while it waited for the lock dismissed', async () => {
            const agent = await newAgent(sql, ORG);
            const rootJobId = await botRoot(agent.botUserId);
            await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG, rootJobId, providers: ['jira'] }));
            const connection = await oauthConnection(sql, ORG, ADMIN.id);

            await delegatingWhileHeld(
                rootJobId,
                () => agent.store.delegateConnection(agent.id, connection.id, ADMIN.id),
                async (tx) => {
                    const closed = await dismissRequirementInTx(tx, {
                        orgId: ORG,
                        rootJobId,
                        provider: 'jira',
                        userId: ADMIN.id,
                        admin: true,
                    });
                    expect(closed).toBe('ok');
                }
            );

            expect(await bindingsOf(sql, ORG, rootJobId)).toEqual([]);
            expect(await revisionOf(rootJobId)).toBe(0);
        });

        it('does not bind again over a requirement an admin resolved while it waited for the lock', async () => {
            const agent = await newAgent(sql, ORG);
            const rootJobId = await botRoot(agent.botUserId);
            const manual = await oauthConnection(sql, ORG, ADMIN.id);
            await agent.store.delegateConnection(agent.id, manual.id, ADMIN.id);
            await sql.begin((tx) => recordMissingInTx(tx, { orgId: ORG, rootJobId, providers: ['jira'] }));
            const lent = await oauthConnection(sql, ORG, ADMIN.id);

            await delegatingWhileHeld(
                rootJobId,
                () => agent.store.delegateConnection(agent.id, lent.id, ADMIN.id),
                async (tx) => {
                    const [root] = await tx<
                        { binding_revision: number }[]
                    >`select binding_revision from job where id = ${rootJobId}`;
                    const added = await addBindingsInTx(tx, {
                        orgId: ORG,
                        rootJobId,
                        expectedRevision: root!.binding_revision,
                        connectionIds: [manual.id],
                        actor: { userId: ADMIN.id, admin: true },
                        source: 'requirement',
                    });
                    expect(added).toEqual({ ok: true, revision: 1 });
                }
            );

            expect((await bindingsOf(sql, ORG, rootJobId)).map((b) => b.connectionId)).toEqual([manual.id]);
            expect(await revisionOf(rootJobId)).toBe(1);
        });
    });
});
