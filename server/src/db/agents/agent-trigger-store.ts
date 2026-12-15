import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import {
    ERROR_CODES,
    type AgentTriggerKind,
    type AgentTriggerPermission,
    type AgentTriggerTarget,
    type AgentTriggerView,
    type AgentTriggerWrite,
} from '@factory-ai/core/contract';
import { backoffAt, MAX_FAILURES } from '../outbox-backoff.js';
import { waitAdvisoryXactLock } from '../pool.js';

/**
 * One org's comment triggers (185; docs/agent-triggers.md) and its durable queue of commands whose GitHub read
 * was unconfirmed. Every time is the injected `now`; a null `next_attempt_at` means due now.
 */

/** The parsed comment the queue keeps, so a retry needs no read of the comment itself. */
export interface CommentCommand {
    repo: string;
    number: number;
    target: 'pr' | 'issue';
    commentId: number;
    /** The comment's `html_url` from the webhook payload, stored as the invocation's `source_ref`. */
    commentUrl: string;
    command: string;
    rest: string;
    author: { login: string; id: number | null };
    title: string;
    body: string;
    labels: string[];
}

export interface PendingCommand {
    id: string;
    command: CommentCommand;
    attempts: number;
    createdAt: Date;
    lastError: string | null;
}

export interface PendingLease {
    token: string;
    items: PendingCommand[];
}

export type CommandSettle = { kind: 'done' } | { kind: 'retry'; reason: string; retryAfterMs: number | null };

export type TriggerRefusal = { refused: true; code: string; message: string };

export interface AgentTriggerStore {
    list(agentId: string): Promise<AgentTriggerView[]>;
    get(agentId: string, id: string): Promise<AgentTriggerView | null>;
    create(
        agentId: string,
        write: AgentTriggerWrite,
        createdBy: string | null
    ): Promise<{ id: string } | TriggerRefusal>;
    update(
        agentId: string,
        id: string,
        write: AgentTriggerWrite
    ): Promise<{ id: string } | TriggerRefusal | { notFound: true }>;
    remove(agentId: string, id: string): Promise<'removed' | 'not_found'>;
    /** The enabled trigger for a command on a target kind in a repository; the oldest when several match. */
    match(request: {
        kind: AgentTriggerKind;
        command: string;
        on: 'pr' | 'issue';
        repo: string;
    }): Promise<AgentTriggerView | null>;
    /** Claims a comment: a token when this call inserted the row (leased for `leaseMs`), null when the comment already has one. */
    enqueue(command: CommentCommand, leaseMs: number): Promise<{ token: string; id: string } | null>;
    /** Leases up to `limit` due rows; null only when none was due. A failed read throws. */
    lease(limit: number, leaseMs: number): Promise<PendingLease | null>;
    /** Records the outcome; applies only while `token` still holds the row, and answers whether it did. */
    settle(token: string, id: string, result: CommandSettle): Promise<boolean>;
    /** Frees every row still under `token` without counting an attempt. */
    release(token: string): Promise<void>;
}

interface TriggerRow {
    id: string;
    agent_id: string;
    kind: AgentTriggerKind;
    on_target: AgentTriggerTarget;
    repos: string[];
    command: string;
    min_permission: AgentTriggerPermission;
    enabled: boolean;
    created_at: Date;
    updated_at: Date;
}

interface PendingRow {
    id: string;
    event: CommentCommand;
    attempts: number;
    created_at: Date;
    last_error: string | null;
}

const toView = (r: TriggerRow): AgentTriggerView => ({
    id: r.id,
    agentId: r.agent_id,
    kind: r.kind,
    on: r.on_target,
    repos: r.repos,
    command: r.command,
    minPermission: r.min_permission,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
});

const conflict = (command: string): TriggerRefusal => ({
    refused: true,
    code: ERROR_CODES.AGENT_TRIGGER_CONFLICT,
    message: `another trigger already uses "${command}" for an overlapping repository and target`,
});

export function createAgentTriggerStore({
    sql,
    orgId,
    ready,
    now = () => new Date(),
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    now?: (() => Date) | undefined;
}): AgentTriggerStore {
    const gate = async () => {
        if (ready) await ready;
    };
    const lowered = (repos: readonly string[]) => repos.map((r) => r.toLowerCase());

    /** The overlap test: same kind and command, a shared repository, and targets that intersect (`both` meets all). */
    const overlaps = (tx: Sql, write: AgentTriggerWrite, repos: string[], exceptId: string | null) => tx<
        { one: number }[]
    >`
        select 1 as one from agent_trigger
        where org_id = ${orgId} and kind = ${write.kind} and command = ${write.command}
          and (${exceptId}::uuid is null or id <> ${exceptId}::uuid)
          and repos && ${repos}::text[]
          and (on_target = 'both' or ${write.on} = 'both' or on_target = ${write.on})
        limit 1
    `;

    /** Serialises writers of one organization, so two concurrent creates cannot both pass the overlap test. */
    const lock = (tx: Sql) => waitAdvisoryXactLock(tx, `agent_trigger:${orgId}`);

    return {
        async list(agentId) {
            await gate();
            const rows = await sql<TriggerRow[]>`
                select * from agent_trigger where org_id = ${orgId} and agent_id = ${agentId}
                order by created_at, id
            `;
            return rows.map(toView);
        },

        async get(agentId, id) {
            await gate();
            const [row] = await sql<TriggerRow[]>`
                select * from agent_trigger where org_id = ${orgId} and agent_id = ${agentId} and id = ${id}
            `;
            return row ? toView(row) : null;
        },

        async create(agentId, write, createdBy) {
            await gate();
            const repos = lowered(write.repos);
            return sql.begin(async (tx) => {
                await lock(tx as unknown as Sql);
                if ((await overlaps(tx as unknown as Sql, write, repos, null)).length > 0)
                    return conflict(write.command);
                const [row] = await tx<{ id: string }[]>`
                    insert into agent_trigger (org_id, agent_id, kind, on_target, repos, command, min_permission, enabled, created_by, created_at, updated_at)
                    values (${orgId}, ${agentId}, ${write.kind}, ${write.on}, ${repos}, ${write.command}, ${write.minPermission}, ${write.enabled}, ${createdBy}, ${now()}, ${now()})
                    returning id
                `;
                return { id: (row as { id: string }).id };
            });
        },

        async update(agentId, id, write) {
            await gate();
            const repos = lowered(write.repos);
            return sql.begin(async (tx) => {
                await lock(tx as unknown as Sql);
                if ((await overlaps(tx as unknown as Sql, write, repos, id)).length > 0) return conflict(write.command);
                const rows = await tx<{ id: string }[]>`
                    update agent_trigger
                    set kind = ${write.kind}, on_target = ${write.on}, repos = ${repos}, command = ${write.command},
                        min_permission = ${write.minPermission}, enabled = ${write.enabled}, updated_at = ${now()}
                    where org_id = ${orgId} and agent_id = ${agentId} and id = ${id}
                    returning id
                `;
                return rows[0] ? { id: rows[0].id } : { notFound: true as const };
            });
        },

        async remove(agentId, id) {
            await gate();
            const rows = await sql`
                delete from agent_trigger where org_id = ${orgId} and agent_id = ${agentId} and id = ${id} returning id
            `;
            return rows.length > 0 ? 'removed' : 'not_found';
        },

        async match({ kind, command, on, repo }) {
            await gate();
            const [row] = await sql<TriggerRow[]>`
                select * from agent_trigger
                where org_id = ${orgId} and kind = ${kind} and command = ${command} and enabled
                  and (on_target = 'both' or on_target = ${on})
                  and ${repo.toLowerCase()} = any (repos)
                order by created_at, id
                limit 1
            `;
            return row ? toView(row) : null;
        },

        async enqueue(command, leaseMs) {
            await gate();
            const at = now();
            const token = randomUUID();
            const until = new Date(at.getTime() + leaseMs);
            const rows = await sql<{ id: string }[]>`
                insert into agent_trigger_pending (org_id, comment_id, event, claim_token, claimed_until, created_at)
                values (${orgId}, ${command.commentId}, ${sql.json(command as never)}, ${token}::uuid, ${until}::timestamptz, ${at}::timestamptz)
                on conflict (org_id, comment_id) do nothing
                returning id
            `;
            return rows[0] ? { token, id: rows[0].id } : null;
        },

        async lease(limit, leaseMs) {
            await gate();
            const at = now();
            const until = new Date(at.getTime() + leaseMs);
            const token = randomUUID();
            const rows = await sql<PendingRow[]>`
                with due as (
                    select id from agent_trigger_pending
                    where org_id = ${orgId}
                      and (next_attempt_at is null or next_attempt_at <= ${at}::timestamptz)
                      and (claimed_until is null or claimed_until <= ${at}::timestamptz)
                    order by next_attempt_at nulls first, created_at, id
                    limit ${limit}
                    for update skip locked
                )
                update agent_trigger_pending p
                set claim_token = ${token}::uuid, claimed_until = ${until}::timestamptz
                from due
                where p.org_id = ${orgId} and p.id = due.id
                returning p.id, p.event, p.attempts, p.created_at, p.last_error
            `;
            if (rows.length === 0) return null;
            return {
                token,
                items: rows.map((r) => ({
                    id: r.id,
                    command: r.event,
                    attempts: r.attempts,
                    createdAt: r.created_at,
                    lastError: r.last_error,
                })),
            };
        },

        async settle(token, id, result) {
            await gate();
            const at = now();
            if (result.kind === 'done') {
                const gone = await sql`
                    delete from agent_trigger_pending
                    where org_id = ${orgId} and id = ${id} and claim_token = ${token}::uuid
                    returning id
                `;
                return gone.length > 0;
            }
            const honoured = new Date(at.getTime() + (result.retryAfterMs ?? 0));
            const rows = await sql`
                update agent_trigger_pending
                set attempts = least(attempts + 1, ${MAX_FAILURES}),
                    next_attempt_at = greatest(${backoffAt(sql, at, 'attempts')}, ${honoured}::timestamptz),
                    last_error = ${result.reason}, claim_token = null, claimed_until = null
                where org_id = ${orgId} and id = ${id} and claim_token = ${token}::uuid
                returning id
            `;
            return rows.length > 0;
        },

        async release(token) {
            await gate();
            await sql`
                update agent_trigger_pending set claim_token = null, claimed_until = null
                where org_id = ${orgId} and claim_token = ${token}::uuid
            `;
        },
    };
}
