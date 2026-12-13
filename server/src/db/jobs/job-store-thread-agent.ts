import { type AgentInvocationSource, parseReplyTarget } from '@factory-ai/core/contract';
import type { Sql } from 'postgres';
import type { Job } from './job-store-job-types.js';

/**
 * The agent of a thread and the invocation that started it, read from the thread root; null when the root has no agent.
 * A thread may hold several invocations (a follow-up adds one): the earliest names the thread. A stored reply target
 * that does not parse reads as null, never as a guess.
 */
export async function agentOfThread(sql: Sql, orgId: string, rootJobId: string): Promise<Job['agent']> {
    const [row] = await sql<
        {
            id: string;
            name: string;
            invocation_id: string | null;
            source: AgentInvocationSource | null;
            source_ref: string | null;
            reply_target: unknown;
        }[]
    >`
        select a.id, a.name, i.id as invocation_id, i.source, i.source_ref, i.reply_target
        from job r
        join agent a on a.org_id = r.org_id and a.id = r.agent_id
        left join lateral (
            select x.id, x.source, x.source_ref, x.reply_target
            from agent_invocation x
            where x.org_id = r.org_id and x.root_job_id = r.id
            order by x.created_at, x.id
            limit 1
        ) i on true
        where r.org_id = ${orgId} and r.id = ${rootJobId}
    `;
    if (row === undefined) return null;
    const target = parseReplyTarget(row.reply_target);
    return {
        id: row.id,
        name: row.name,
        invocationId: row.invocation_id,
        source: row.source,
        sourceRef: row.source_ref,
        replyTarget: target.ok ? target.target : null,
    };
}
