import type { Sql } from 'postgres';
import { recordAudit, userActor } from './audit-log.js';

/**
 * The organization's task-delegation setting (`203_org_delegation.sql`, docs/orchestration.md): whether a
 * repository-free task may call the board to start other tasks. The gateway's token lookup reads the same column, so
 * the board and the gateway judge one row. A change takes effect on the next call; one admitted just before it may
 * still write, and children already running go on.
 */
export interface OrgDelegation {
    /** The setting; rejects when the row cannot be read: an unconfirmed read is never "on" or "off". */
    enabled(): Promise<boolean>;
    /** Sets it, and writes the `org.delegation` audit row in the same transaction; a repeat of the value writes neither. */
    set(actorUserId: string, enabled: boolean): Promise<{ enabled: boolean; changed: boolean }>;
}

/** A column the query must have answered true or false. */
function settingOf(row: { delegation_enabled: unknown } | undefined): boolean {
    if (!row || typeof row.delegation_enabled !== 'boolean')
        throw new Error('the delegation setting could not be read');
    return row.delegation_enabled;
}

export function createOrgDelegation({ sql, orgId }: { sql: Sql; orgId: string }): OrgDelegation {
    return {
        async enabled() {
            const [row] = await sql<{ delegation_enabled: unknown }[]>`
                select delegation_enabled from organization where id = ${orgId}
            `;
            return settingOf(row);
        },
        async set(actorUserId, enabled) {
            return sql.begin(async (tx) => {
                const [row] = await tx<{ delegation_enabled: unknown }[]>`
                    select delegation_enabled from organization where id = ${orgId} for update
                `;
                if (settingOf(row) === enabled) return { enabled, changed: false };
                await tx`update organization set delegation_enabled = ${enabled} where id = ${orgId}`;
                await recordAudit(tx, {
                    orgId,
                    actor: userActor(actorUserId),
                    action: 'org.delegation',
                    target: orgId,
                    detail: { enabled },
                });
                return { enabled, changed: true };
            });
        },
    };
}
