import type { Sql, TransactionSql } from 'postgres';

/**
 * The organization's audit log (docs/persistence.md, `138_audit_event.sql`): an append-only row per audited action,
 * written by `recordAudit` inside the action's own transaction, so an action never commits without its row and a
 * rolled-back one leaves none. `detail` names what changed and never a credential value.
 */

/** Who acted. `operator` is the board operator's principal; `system` is the board itself. */
export type AuditActorKind = 'user' | 'org_token' | 'operator' | 'system';

export type AuditAction =
    | 'auth.sign_in'
    | 'token.personal.mint'
    | 'token.personal.revoke'
    | 'token.org.mint'
    | 'token.org.revoke'
    | 'token.agent.mint'
    | 'token.agent.revoke'
    | 'member.role'
    | 'member.remove'
    | 'member.restore'
    | 'env.write'
    | 'connection.connect'
    | 'connection.disconnect'
    | 'connection.revoke'
    | 'connection.access'
    | 'agent.connection.delegate'
    | 'agent.connection.revoke'
    | 'task.admin_action'
    | 'org.suspend'
    | 'org.refuse'
    | 'org.activate'
    | 'org.delete'
    | 'org.retention_downgrade'
    | 'org.delegation'
    | 'org.export';

/** Names and flags only: a value here is never a token, secret or credential. */
export type AuditDetail = Readonly<Record<string, string | number | boolean | null | readonly string[]>>;

export interface AuditEntry {
    orgId: string;
    actor: { kind: AuditActorKind; id: string | null };
    action: AuditAction;
    target: string | null;
    detail?: AuditDetail;
}

/** A user's action — every audited write a person makes over HTTP. */
export const userActor = (userId: string): AuditEntry['actor'] => ({ kind: 'user', id: userId });

/** Appends one row inside the caller's transaction. */
export async function recordAudit(tx: TransactionSql, entry: AuditEntry): Promise<void> {
    await tx`
        insert into audit_event (org_id, actor_kind, actor_id, action, target, detail)
        values (${entry.orgId}, ${entry.actor.kind}, ${entry.actor.id}, ${entry.action}, ${entry.target},
                ${tx.json((entry.detail ?? {}) as never)})
    `;
}

/** One exported row, as `GET /api/audit` streams it. `actorLogin` is the acting user's login, when a user acted. */
export interface AuditEventView {
    id: string;
    at: string;
    actorKind: AuditActorKind;
    actorId: string | null;
    actorLogin: string | null;
    action: string;
    target: string | null;
    /**
     * The target's name: its current one, except that `detail.label` or `detail.site` (token, connection) wins and
     * can be the name recorded then, even for a deleted target. Null when none resolves. `target` is the id, or for
     * `env.write` the scope key (`org`, `repo/<owner>/<name>`, `workspace/<user id>`).
     */
    targetName: string | null;
    detail: Record<string, unknown>;
}

/** `[from, to)`: `to` is exclusive. */
export interface AuditRange {
    from: Date;
    to: Date;
}

interface Row {
    id: string;
    at: Date;
    actor_kind: AuditActorKind;
    actor_id: string | null;
    actor_login: string | null;
    action: string;
    target: string | null;
    target_name: string | null;
    detail: Record<string, unknown>;
}

/** Longest task name a row carries, cut from the first line of its command. */
const TASK_NAME_LENGTH = 120;

/** A target that is a uuid, whole. `target` is free text, so a cast without the guard could end the stream. */
const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/** Rows per cursor fetch: the export holds one batch in memory, never the range. */
const BATCH = 200;

/**
 * The org's rows in `range`, oldest first, read through a cursor. Stopping the iteration early (a `break`, a
 * `return()` from a destroyed stream) or a failed fetch closes the cursor and releases its connection.
 */
export async function* readAuditEvents(sql: Sql, orgId: string, range: AuditRange): AsyncGenerator<AuditEventView> {
    const cursor = sql<Row[]>`
        select a.id, a.at, a.actor_kind, a.actor_id, u.github_login as actor_login, a.action, a.target,
               n.name as target_name, a.detail
        from audit_event a
        left join app_user u on a.actor_kind = 'user' and u.id::text = a.actor_id
        cross join lateral (
            select case when a.target ~* ${UUID_PATTERN} then a.target::uuid end as target_id,
                   case when a.target ~* ${'^workspace/' + UUID_PATTERN.slice(1)}
                        then substr(a.target, 11)::uuid end as workspace_id
        ) t
        -- Names are read on the cross-organization pool, which row-level security does not bind: every lookup
        -- names the row's own organization, and a login resolves only through that organization's membership.
        cross join lateral (
            select case
                when a.action in ('member.role', 'member.remove', 'member.restore') then (
                    select l.github_login from app_user l where l.id = t.target_id and (
                        exists (select 1 from org_membership m where m.org_id = a.org_id and m.user_id = l.id)
                        or exists (select 1 from org_membership_removal r where r.org_id = a.org_id and r.user_id = l.id)))
                when a.action like 'token.personal.%' or a.action like 'token.org.%' then coalesce(
                    a.detail->>'label',
                    (select k.label from access_token k where k.org_id = a.org_id and k.id = t.target_id))
                when a.action like 'token.agent.%' then coalesce(
                    a.detail->>'label',
                    (select k.label from agent_token k where k.org_id = a.org_id and k.id = t.target_id))
                when a.action like 'connection.%' or a.action like 'agent.connection.%' then coalesce(
                    a.detail->>'site',
                    (select c.site from connector_connection c where c.org_id = a.org_id and c.id = t.target_id))
                when a.action = 'env.write' then case
                    when a.target = 'org' then (select o.name from organization o where o.id = a.org_id)
                    when a.target ~ '^repo/[^/]+/[^/]+$' then substr(a.target, 6)
                    when t.workspace_id is not null then (
                        select l.github_login from app_user l where l.id = t.workspace_id and (
                            exists (select 1 from org_membership m where m.org_id = a.org_id and m.user_id = l.id)
                            or exists (select 1 from org_membership_removal r
                                       where r.org_id = a.org_id and r.user_id = l.id)))
                    end
                when a.action = 'task.admin_action' then (
                    -- A title lives on the thread root only: a follow-up or retry names its root.
                    select coalesce(nullif(r.title, ''), left(split_part(r.command, E'\n', 1), ${TASK_NAME_LENGTH}))
                    from job j join job r on r.org_id = j.org_id and r.id = j.root_job_id
                    where j.org_id = a.org_id and j.id = t.target_id)
                when a.action like 'org.%' then (select o.name from organization o where o.id = a.org_id)
            end as name
        ) n
        where a.org_id = ${orgId} and a.at >= ${range.from} and a.at < ${range.to}
        order by a.at, a.id
    `.cursor(BATCH);
    for await (const rows of cursor) {
        for (const row of rows) {
            yield {
                id: row.id,
                at: row.at.toISOString(),
                actorKind: row.actor_kind,
                actorId: row.actor_id,
                actorLogin: row.actor_login,
                action: row.action,
                target: row.target,
                targetName: row.target_name,
                detail: row.detail,
            };
        }
    }
}
