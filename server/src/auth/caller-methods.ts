import type { Sql } from 'postgres';
import type { Gate } from './agent-token-store.js';
import type { AuthStore, Caller, CallerRow } from './store.js';

/** Builds a caller from its row: `toCaller` in store.ts, passed in because store.ts imports this file. */
type ToCaller = (row: CallerRow) => Caller;

/** The one account `where` selects, as a caller of `orgId`; null when it has no membership there. */
async function callerWhere(
    { sql, gate, toCaller }: { sql: Sql; gate: Gate; toCaller: ToCaller },
    orgId: string,
    where: ReturnType<Sql>
): Promise<Caller | null> {
    await gate();
    const rows = await sql<CallerRow[]>`
        select u.id, u.github_user_id, u.github_login, u.display_name,
               u.avatar_url, u.created_at, u.last_login_at,
               m.invited_at, m.claimed_at, m.role, m.setup_completed_at, m.setup_done, m.setup_skipped,
               o.id as org_id, o.name as org_name
        from app_user u join org_membership m on m.user_id = u.id and m.org_id = ${orgId}
        join organization o on o.id = m.org_id
        where ${where}
    `;
    return rows[0] ? toCaller(rows[0]) : null;
}

/** The stand-in account AUTH_MODE=none attributes every request to, and one user's membership of one organization. */
export function buildCallerMethods(
    sql: Sql,
    gate: Gate,
    toCaller: ToCaller
): Pick<AuthStore, 'localCaller' | 'memberCaller'> {
    const deps = { sql, gate, toCaller };
    return {
        localCaller: (orgId) => callerWhere(deps, orgId, sql`u.github_user_id = 0`),
        memberCaller: (orgId, userId) => callerWhere(deps, orgId, sql`u.id = ${userId}`),
    };
}
