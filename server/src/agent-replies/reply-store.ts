import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import {
    REPLY_CONFIRM_REASONS,
    type AgentReplyState,
    type InvocationThreadFacts,
    type ReplyError,
    type ReplyResult,
} from '@factory-ai/core/contract';
import { backoffAt, MAX_FAILURES, RETRY_CAP_MS } from '../db/outbox-backoff.js';

/**
 * One org's agent replies (183; docs/agent-replies.md): the due rows leased under a token, settled one at a time,
 * and the thread facts a reply is rendered from. A settle applies only while its token still holds the row. Every
 * time is the injected `now`; a null `next_attempt_at` means due now.
 */

export interface AgentReplyItem {
    invocationId: string;
    /** The version this delivery renders and posts. */
    version: number;
    commentId: string | null;
    replyTarget: unknown;
    invocationCreatedAt: Date;
}

export interface AgentReplyLease {
    token: string;
    items: AgentReplyItem[];
}

export interface AgentReplyFacts extends InvocationThreadFacts {
    agentName: string;
    rootJobId: string;
    summary: string | null;
    questions: string[];
    prUrl: string | null;
}

export interface AgentReplyStore {
    /** Leases up to `limit` due rows; null only when none was due. A failed read throws. */
    lease(limit: number, leaseMs: number): Promise<AgentReplyLease | null>;
    /** What a reply is rendered from, read now; null when the invocation no longer exists. */
    facts(invocationId: string): Promise<AgentReplyFacts | null>;
    /** Records one delivery; applies only while `token` still holds the row, and answers whether it did. */
    settle(token: string, item: AgentReplyItem, result: ReplyResult): Promise<boolean>;
    /** Puts a not-yet-settled reply back for `delayMs`, only while its version is the one leased; no attempt is counted. */
    defer(token: string, item: AgentReplyItem, delayMs: number): Promise<void>;
    /** Whether `token` still holds the row with at least `marginMs` of lease left: asked right before an external write. */
    holds(token: string, invocationId: string, marginMs: number): Promise<boolean>;
    /** Bumps the version and makes the reply due, so a fresh delivery re-checks what GitHub shows. */
    requeue(invocationId: string): Promise<void>;
    /** Frees every row still under `token` without counting an attempt. */
    release(token: string): Promise<void>;
    /** The reply state of each invocation that has one. */
    states(invocationIds: readonly string[]): Promise<Map<string, AgentReplyState>>;
}

interface LeasedRow {
    invocation_id: string;
    version: string;
    comment_id: string | null;
    reply_target: unknown;
    invocation_created_at: Date;
}

interface FactsRow {
    agent_name: string;
    root_job_id: string;
    head_status: AgentReplyFacts['head'] extends infer H ? (H extends { status: infer S } ? S : never) : never;
    failure_kind: string | null;
    summary: string | null;
    pr_url: string | null;
    question_open: boolean;
    questions: string[];
    continues: boolean;
}

interface StateRow {
    invocation_id: string;
    version: string;
    posted_version: string;
    failed_at: Date | null;
    comment_url: string | null;
    last_error: ReplyError | null;
    updated_at: Date;
}

export function createAgentReplyStore({
    sql,
    orgId,
    ready,
    now = () => new Date(),
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    now?: (() => Date) | undefined;
}): AgentReplyStore {
    const gate = async () => {
        if (ready) await ready;
    };
    return {
        async lease(limit, leaseMs) {
            await gate();
            const at = now();
            const until = new Date(at.getTime() + leaseMs);
            const token = randomUUID();
            const rows = await sql<LeasedRow[]>`
                with due as (
                    select invocation_id from agent_reply
                    where org_id = ${orgId} and failed_at is null and posted_version < version
                      and (next_attempt_at is null or next_attempt_at <= ${at}::timestamptz)
                      and (claimed_until is null or claimed_until <= ${at}::timestamptz)
                    order by next_attempt_at nulls first, invocation_id
                    limit ${limit}
                    for update skip locked
                )
                update agent_reply r
                set claim_token = ${token}::uuid, claimed_until = ${until}::timestamptz
                from due, agent_invocation i
                where r.org_id = ${orgId} and r.invocation_id = due.invocation_id
                  and i.org_id = r.org_id and i.id = r.invocation_id
                returning r.invocation_id, r.version::text as version, r.comment_id::text as comment_id,
                          i.reply_target, i.created_at as invocation_created_at
            `;
            if (rows.length === 0) return null;
            return {
                token,
                items: rows.map((r) => ({
                    invocationId: r.invocation_id,
                    version: Number(r.version),
                    commentId: r.comment_id,
                    replyTarget: r.reply_target,
                    invocationCreatedAt: r.invocation_created_at,
                })),
            };
        },

        async facts(invocationId) {
            await gate();
            const [row] = await sql<FactsRow[]>`
                select a.name as agent_name, i.root_job_id, h.status as head_status, h.failure_kind, h.summary, p.pr_url,
                       exists (
                           select 1 from job_question q
                           join job qj on qj.org_id = q.org_id and qj.id = q.job_id
                           where q.org_id = i.org_id and qj.root_job_id = i.root_job_id and q.state = 'pending'
                             and qj.status = 'running' and qj.lease_token = q.lease_token
                             and qj.cancel_requested_at is null
                       ) as question_open,
                       array(
                           select t.e->>'question'
                           from job_question q
                           join job qj on qj.org_id = q.org_id and qj.id = q.job_id
                           cross join lateral jsonb_array_elements(q.questions) with ordinality as t (e, n)
                           where q.org_id = i.org_id and qj.root_job_id = i.root_job_id and q.state = 'pending'
                             and qj.status = 'running' and qj.lease_token = q.lease_token
                             and qj.cancel_requested_at is null
                           order by q.asked_at, t.n
                       ) as questions,
                       exists (
                           select 1 from workflow_round r
                           join workflow_wait w
                             on w.org_id = r.org_id and w.root_job_id = r.root_job_id and w.reason = r.workflow_node
                           where r.org_id = i.org_id and r.root_job_id = i.root_job_id and r.woken_at is null
                             and w.completed_at is null and w.cancelled_at is null
                       ) as continues
                from agent_invocation i
                join agent a on a.org_id = i.org_id and a.id = i.agent_id
                left join lateral (
                    select status, failure_kind, summary from job
                    where org_id = i.org_id and root_job_id = i.root_job_id and review_of is null
                    order by created_at desc, id desc
                    limit 1
                ) h on true
                left join job_pr p on p.org_id = i.org_id and p.root_job_id = i.root_job_id
                where i.org_id = ${orgId} and i.id = ${invocationId}
            `;
            if (!row) return null;
            return {
                agentName: row.agent_name,
                rootJobId: row.root_job_id,
                head: row.head_status === null ? null : { status: row.head_status, failureKind: row.failure_kind },
                questionOpen: row.question_open,
                questions: row.questions,
                continues: row.continues,
                summary: row.summary,
                prUrl: row.pr_url,
            };
        },

        async settle(token, item, result) {
            await gate();
            const at = now();
            const mine = sql`
                org_id = ${orgId} and invocation_id = ${item.invocationId} and claim_token = ${token}::uuid
            `;
            let applied: readonly unknown[];
            if (result.status === 'delivered') {
                applied = await sql`
                    update agent_reply
                    set comment_id = ${result.commentId}::bigint, comment_url = ${result.commentUrl},
                        posted_version = least(version, greatest(posted_version, ${result.postedVersion})),
                        delivered_at = ${at}::timestamptz, attempts = 0, next_attempt_at = null,
                        last_error = null, claim_token = null, claimed_until = null, updated_at = ${at}::timestamptz
                    where ${mine}
                    returning 1
                `;
            } else if (result.status === 'retryable') {
                const honoured = new Date(at.getTime() + Math.min(result.retryAfterMs ?? 0, RETRY_CAP_MS));
                applied = await sql`
                    update agent_reply
                    set attempts = least(attempts + 1, ${MAX_FAILURES}),
                        next_attempt_at = greatest(${backoffAt(sql, at, 'attempts')}, ${honoured}::timestamptz),
                        last_error = ${result.reason}, claim_token = null, claimed_until = null,
                        updated_at = ${at}::timestamptz
                    where ${mine}
                    returning 1
                `;
            } else {
                const needsRepeat = (REPLY_CONFIRM_REASONS as readonly string[]).includes(result.reason);
                // A reply whose version moved since this delivery leased it is not parked: the newer state reopens it.
                applied = await sql`
                    update agent_reply
                    set attempts = least(attempts + 1, ${MAX_FAILURES}),
                        failed_at = case when version = ${item.version}::bigint
                                              and (not ${needsRepeat}::boolean or last_error is not distinct from ${result.reason})
                                         then ${at}::timestamptz end,
                        next_attempt_at = ${backoffAt(sql, at, 'attempts')},
                        last_error = ${result.reason}, claim_token = null, claimed_until = null,
                        updated_at = ${at}::timestamptz
                    where ${mine}
                    returning 1
                `;
            }
            return applied.length > 0;
        },

        async defer(token, item, delayMs) {
            await gate();
            const at = now();
            await sql`
                update agent_reply
                set next_attempt_at = ${new Date(at.getTime() + delayMs)}::timestamptz,
                    claim_token = null, claimed_until = null
                where org_id = ${orgId} and invocation_id = ${item.invocationId} and claim_token = ${token}::uuid
                  and version = ${item.version}::bigint
            `;
        },

        async holds(token, invocationId, marginMs) {
            await gate();
            const until = new Date(now().getTime() + marginMs);
            const rows = await sql`
                select 1 from agent_reply
                where org_id = ${orgId} and invocation_id = ${invocationId} and claim_token = ${token}::uuid
                  and claimed_until > ${until}::timestamptz
            `;
            return rows.length > 0;
        },

        async requeue(invocationId) {
            await gate();
            await sql`
                update agent_reply
                set version = version + 1, failed_at = null, attempts = 0, next_attempt_at = null,
                    updated_at = ${now()}::timestamptz
                where org_id = ${orgId} and invocation_id = ${invocationId}
            `;
        },

        async release(token) {
            await gate();
            await sql`
                update agent_reply set claim_token = null, claimed_until = null
                where org_id = ${orgId} and claim_token = ${token}::uuid
            `;
        },

        async states(invocationIds) {
            await gate();
            if (invocationIds.length === 0) return new Map();
            const rows = await sql<StateRow[]>`
                select invocation_id, version::text as version, posted_version::text as posted_version, failed_at,
                       comment_url, last_error, updated_at
                from agent_reply
                where org_id = ${orgId} and invocation_id = any(${invocationIds as string[]}::uuid[])
            `;
            return new Map(
                rows.map((r) => [
                    r.invocation_id,
                    {
                        invocationId: r.invocation_id,
                        state:
                            r.failed_at !== null
                                ? 'failed'
                                : Number(r.posted_version) >= Number(r.version)
                                  ? 'delivered'
                                  : 'pending',
                        version: Number(r.version),
                        postedVersion: Number(r.posted_version),
                        commentUrl: r.comment_url,
                        error: r.last_error,
                        updatedAt: r.updated_at.toISOString(),
                    } satisfies AgentReplyState,
                ])
            );
        },
    };
}
