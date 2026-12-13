import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';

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
