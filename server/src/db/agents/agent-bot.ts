import { randomUUID } from 'node:crypto';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import { bindableNow } from '../connection-bindable.js';
import { recordAudit, userActor } from '../audit-log.js';

/** The membership role of a bot (181). `ROLES` in core stays human-only: the guard trigger allows this one for a bot alone. */
export const AGENT_ROLE = 'agent';

type Db = Sql | TransactionSql;

/**
 * The identity an agent runs as: an `app_user` with no GitHub identity, owned by `orgId`, and the membership row that
 * keeps its running threads claimable. Call it inside the transaction that inserts the agent. The login is a label
 * (`agent:<id>`), never a GitHub login; nothing authenticates by it.
 */
export async function insertBot(db: Db, orgId: string, name: string): Promise<string> {
    const id = randomUUID();
    const login = `agent:${id}`;
    await db`
        insert into app_user (id, github_login, display_name, kind, bot_org_id)
        values (${id}, ${login}, ${name}, 'agent', ${orgId})
    `;
    await db`
        insert into org_membership (org_id, github_login, user_id, role, claimed_at)
        values (${orgId}, ${login}, ${id}, ${AGENT_ROLE}, now())
    `;
    return id;
}

/** The bot's name follows its agent's. */
export async function renameBot(db: Db, botUserId: string, name: string): Promise<void> {
    await db`update app_user set display_name = ${name} where id = ${botUserId} and kind = 'agent'`;
}

/** Removes a bot; its membership goes with it (the foreign key cascades). */
export async function removeBot(db: Db, botUserId: string): Promise<void> {
    await db`delete from app_user where id = ${botUserId} and kind = 'agent'`;
}

/** Whether `userId` is an agent's bot. */
export async function isBot(db: Db, userId: string): Promise<boolean> {
    const rows = await db<{ one: number }[]>`select 1 as one from app_user where id = ${userId} and kind = 'agent'`;
    return rows.length > 0;
}

/** `bot` (an expression) is the bot of an agent this connection is delegated to. `connection` is a table alias. */
const delegatedTo = (q: Db, connection: string, bot: Fragment): Fragment => {
    const alias = q.unsafe(connection);
    return q`exists (
        select 1 from agent_connection_delegation d
        join agent a on a.org_id = d.org_id and a.id = d.agent_id
        where d.org_id = ${alias}.org_id and d.connection_id = ${alias}.id and a.bot_user_id = ${bot}
    )`;
};

/** The connection is `userId`'s own, or is delegated to the agent whose bot is `userId` (181). */
export const ownedOrDelegated = (q: Db, connection: string, userId: string): Fragment =>
    q`(${q.unsafe(connection)}.principal_user_id = ${userId} or ${delegatedTo(q, connection, q`${userId}::uuid`)})`;

/**
 * A binding's connection still stands for the root's execution user: always for a person (the bind rule already
 * ties it to them), for a bot only while the delegation exists. An organization connection stands for every
 * execution user of the organization, a bot included (no delegation). `executionUser` is a column expression.
 */
export const standsForExecutionUser = (q: Db, connection: string, executionUser: string): Fragment => q`(
    ${q.unsafe(connection)}.credential = 'service_account'
    or (
        not exists (select 1 from app_user x where x.id = ${q.unsafe(executionUser)} and x.kind = 'agent')
        or ${delegatedTo(q, connection, q.unsafe(executionUser))}
    )
)`;

/** The delegation an admin made, as the list shows it. */
export interface AgentDelegation {
    connectionId: string;
    provider: string;
    site: string | null;
    status: string;
    ownerLogin: string;
    delegatedByLogin: string;
    delegatedAt: string;
    /** A task may bind it now (active, with an active grant): the same rule the bind applies. */
    bindable: boolean;
}

export type DelegateResult = 'delegated' | 'already' | 'unknown_agent' | 'unknown_connection';

/** The delegation methods `createAgentStore` spreads in: an admin lends one of their own active OAuth connections to an agent's bot. */
export function delegationMethods({ sql, orgId, gate }: { sql: Sql; orgId: string; gate: () => Promise<void> }) {
    return {
        async delegateConnection(agentId: string, connectionId: string, actorId: string): Promise<DelegateResult> {
            await gate();
            return sql.begin(async (tx) => {
                const [agent] = await tx<{ id: string }[]>`
                    select id from agent where org_id = ${orgId} and id = ${agentId} for share
                `;
                if (!agent) return 'unknown_agent' as const;
                const [connection] = await tx<{ id: string }[]>`
                    select id from connector_connection
                    where org_id = ${orgId} and id = ${connectionId} and status = 'active'
                      and credential = 'oauth_grant' and principal_user_id = ${actorId}
                    for share
                `;
                if (!connection) return 'unknown_connection' as const;
                const rows = await tx<{ connection_id: string }[]>`
                    insert into agent_connection_delegation (org_id, agent_id, connection_id, delegated_by)
                    values (${orgId}, ${agentId}, ${connectionId}, ${actorId})
                    on conflict do nothing
                    returning connection_id
                `;
                if (rows.length === 0) return 'already' as const;
                await recordAudit(tx, {
                    orgId,
                    actor: userActor(actorId),
                    action: 'agent.connection.delegate',
                    target: connectionId,
                    detail: { agent: agentId },
                });
                return 'delegated' as const;
            });
        },

        async revokeConnection(
            agentId: string,
            connectionId: string,
            actorId: string
        ): Promise<'revoked' | 'not_found'> {
            await gate();
            return sql.begin(async (tx) => {
                const rows = await tx<{ connection_id: string }[]>`
                    delete from agent_connection_delegation
                    where org_id = ${orgId} and agent_id = ${agentId} and connection_id = ${connectionId}
                    returning connection_id
                `;
                if (rows.length === 0) return 'not_found' as const;
                await recordAudit(tx, {
                    orgId,
                    actor: userActor(actorId),
                    action: 'agent.connection.revoke',
                    target: connectionId,
                    detail: { agent: agentId },
                });
                return 'revoked' as const;
            });
        },

        async delegations(agentId: string): Promise<AgentDelegation[]> {
            await gate();
            const rows = await sql<
                {
                    connection_id: string;
                    provider: string;
                    site: string | null;
                    status: string;
                    owner_login: string;
                    delegated_by_login: string;
                    delegated_at: Date;
                    bindable: boolean;
                }[]
            >`
                select d.connection_id, c.provider, c.site, c.status, p.github_login as owner_login,
                       b.github_login as delegated_by_login, d.delegated_at,
                       ${bindableNow(sql, 'c', 'g')} as bindable
                from agent_connection_delegation d
                join connector_connection c on c.id = d.connection_id
                left join integration_grant g on g.id = c.grant_id
                join app_user p on p.id = c.principal_user_id
                join app_user b on b.id = d.delegated_by
                where d.org_id = ${orgId} and d.agent_id = ${agentId}
                order by d.delegated_at, d.connection_id
            `;
            return rows.map((row) => ({
                connectionId: row.connection_id,
                provider: row.provider,
                site: row.site,
                status: row.status,
                ownerLogin: row.owner_login,
                delegatedByLogin: row.delegated_by_login,
                delegatedAt: row.delegated_at.toISOString(),
                bindable: row.bindable,
            }));
        },
    };
}
