import type { Sql } from 'postgres';
import { recordAudit, userActor } from '../db/audit-log.js';

/** The readiness wait every store method starts with (the migrations have run). */
export type Gate = () => Promise<void>;

/** What the board learns about the agent token a request arrived with. */
export interface AgentTokenIdentity {
    orgId: string;
    id: string;
    agentId: string;
    label: string;
}

/** A list-row view of an agent token. The token and its hash are never in it. */
export interface AgentTokenView {
    id: string;
    agentId: string;
    label: string;
    createdBy: string | null;
    createdAt: string;
    lastUsedAt: string | null;
    expiresAt: string | null;
    revokedAt: string | null;
}

export interface AgentTokenStore {
    /** The agent must exist in the org; audits `token.agent.mint` in the same transaction. */
    createAgentToken(input: {
        orgId: string;
        agentId: string;
        createdBy: string;
        label: string;
        tokenHash: Buffer;
        expiresAt: Date | null;
    }): Promise<{ id: string; createdAt: string } | 'unknown_agent'>;
    /** Null for unknown, revoked, expired, or a missing or disabled agent; touches last use at most once a minute. */
    findAgentToken(tokenHash: Buffer): Promise<AgentTokenIdentity | null>;
    /** Creation order, revoked included. */
    listAgentTokens(orgId: string, agentId: string): Promise<AgentTokenView[]>;
    /** Audits `token.agent.revoke`; `missing` covers unknown, already revoked and another agent's token. */
    revokeAgentToken(orgId: string, agentId: string, id: string, actorId: string): Promise<'revoked' | 'missing'>;
}

/** The constraint that binds a token to a real agent of its org (migration 182). */
const AGENT_TOKEN_AGENT_FK = 'agent_token_agent_fk';

const isAgentForeignKeyViolation = (e: unknown): boolean =>
    (e as { code?: string; constraint_name?: string }).code === '23503' &&
    (e as { constraint_name?: string }).constraint_name === AGENT_TOKEN_AGENT_FK;

export function buildAgentTokenMethods(sql: Sql, gate: Gate): AgentTokenStore {
    const live = sql`t.revoked_at is null and (t.expires_at is null or t.expires_at > now())`;
    return {
        async createAgentToken(input) {
            await gate();
            try {
                return await sql.begin(async (tx) => {
                    const rows = await tx<{ id: string; created_at: Date }[]>`
                        insert into agent_token (org_id, agent_id, label, token_hash, created_by, expires_at)
                        values (${input.orgId}, ${input.agentId}, ${input.label}, ${input.tokenHash},
                                ${input.createdBy}, ${input.expiresAt})
                        returning id, created_at
                    `;
                    const row = rows[0]!;
                    await recordAudit(tx, {
                        orgId: input.orgId,
                        actor: userActor(input.createdBy),
                        action: 'token.agent.mint',
                        target: row.id,
                        detail: { label: input.label, agentId: input.agentId },
                    });
                    return { id: row.id, createdAt: row.created_at.toISOString() };
                });
            } catch (e) {
                if (isAgentForeignKeyViolation(e)) return 'unknown_agent' as const;
                throw e;
            }
        },

        async findAgentToken(tokenHash) {
            await gate();
            // The throttled touch of findOrgToken, behind the same liveness predicate, so a token that
            // cannot resolve never looks used. token_hash is globally unique; the org comes from the row.
            await sql`
                update agent_token t set last_used_at = now()
                where t.token_hash = ${tokenHash} and ${live}
                  and (t.last_used_at is null or t.last_used_at < now() - interval '60 seconds')
                  and exists (select 1 from agent a where a.org_id = t.org_id and a.id = t.agent_id and a.enabled)
            `;
            const rows = await sql<{ org_id: string; id: string; agent_id: string; label: string }[]>`
                select t.org_id, t.id, t.agent_id, t.label
                from agent_token t
                join agent a on a.org_id = t.org_id and a.id = t.agent_id and a.enabled
                where t.token_hash = ${tokenHash} and ${live}
            `;
            const row = rows[0];
            return row ? { orgId: row.org_id, id: row.id, agentId: row.agent_id, label: row.label } : null;
        },

        async listAgentTokens(orgId, agentId) {
            await gate();
            const rows = await sql<
                {
                    id: string;
                    agent_id: string;
                    label: string;
                    created_by: string | null;
                    created_at: Date;
                    last_used_at: Date | null;
                    expires_at: Date | null;
                    revoked_at: Date | null;
                }[]
            >`
                select id, agent_id, label, created_by, created_at, last_used_at, expires_at, revoked_at
                from agent_token where org_id = ${orgId} and agent_id = ${agentId}
                order by created_at, id
            `;
            return rows.map((r) => ({
                id: r.id,
                agentId: r.agent_id,
                label: r.label,
                createdBy: r.created_by,
                createdAt: r.created_at.toISOString(),
                lastUsedAt: r.last_used_at?.toISOString() ?? null,
                expiresAt: r.expires_at?.toISOString() ?? null,
                revokedAt: r.revoked_at?.toISOString() ?? null,
            }));
        },

        async revokeAgentToken(orgId, agentId, id, actorId) {
            await gate();
            return sql.begin(async (tx) => {
                const rows = await tx<{ id: string }[]>`
                    update agent_token set revoked_at = now()
                    where org_id = ${orgId} and agent_id = ${agentId} and id = ${id} and revoked_at is null
                    returning id
                `;
                if (!rows[0]) return 'missing' as const;
                await recordAudit(tx, { orgId, actor: userActor(actorId), action: 'token.agent.revoke', target: id });
                return 'revoked' as const;
            });
        },
    };
}
