import { ERROR_CODES, type AgentInputValue, type ReplyTarget } from '@factory-ai/core/contract';
import type { TransactionSql } from 'postgres';
import type { JobStoreContext } from '../jobs/job-store-context.js';
import { followUpInTx } from '../jobs/job-store-thread-actions.js';
import type { AgentActor, AgentLinkInput } from './agent-invoke.js';

/** An open link of an agent on a thread (`agent_thread_link`), with the thread root it steers. */
export interface OpenAgentLink {
    agentId: string;
    rootJobId: string;
}

/** One follow-up comment, validated by the caller; `link` is the thread the comment was made on. */
export interface AgentFollowUpInput {
    agentId: string;
    sourceRef: string;
    dedupeKey: string;
    fingerprint: string;
    input: Record<string, AgentInputValue>;
    replyTarget: ReplyTarget | null;
    actor: AgentActor;
    /** The prompt of the follow-up row. */
    command: string;
    link: AgentLinkInput;
}

export type AgentFollowUpResult =
    | { kind: 'created' | 'replayed'; invocationId: string; taskId: string }
    | { kind: 'busy'; taskId: string }
    | { kind: 'not_linked' }
    | { kind: 'refused'; status: 404 | 409; code: string; message: string };

export interface AgentThreadStore {
    /** The open links of every agent on a GitHub issue or pull request, oldest first. */
    openAgentLinks(thread: AgentLinkInput): Promise<OpenAgentLink[]>;
    /** The one transaction of a linked follow-up (docs/agent-follow-ups.md). */
    followUpAgent(input: AgentFollowUpInput): Promise<AgentFollowUpResult>;
}

const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

const refuse = (status: 404 | 409, code: string, message: string): AgentFollowUpResult => ({
    kind: 'refused',
    status,
    code,
    message,
});

export async function followUpAgentInTx(
    tx: TransactionSql,
    ctx: JobStoreContext,
    input: AgentFollowUpInput
): Promise<AgentFollowUpResult> {
    const { orgId } = ctx;
    // The agent row serializes follow-ups with invocations and a disable in flight, as `invokeAgentInTx`.
    const [agent] = await tx<{ enabled: boolean }[]>`
        select enabled from agent where org_id = ${orgId} and id = ${input.agentId} for update
    `;
    if (!agent) return refuse(HTTP_NOT_FOUND, ERROR_CODES.UNKNOWN_AGENT, 'No such agent');
    const [seen] = await tx<{ id: string; root_job_id: string | null; request_fingerprint: string }[]>`
        select id, root_job_id, request_fingerprint from agent_invocation
        where org_id = ${orgId} and agent_id = ${input.agentId}
          and source = 'github_comment' and dedupe_key = ${input.dedupeKey}
    `;
    if (seen) {
        if (seen.request_fingerprint !== input.fingerprint) {
            return refuse(
                HTTP_CONFLICT,
                ERROR_CODES.DEDUPE_KEY_REUSED,
                'This dedupe_key was already used for a different request'
            );
        }
        if (seen.root_job_id === null) throw new Error('agent invocation without a task');
        return { kind: 'replayed', invocationId: seen.id, taskId: seen.root_job_id };
    }
    const [link] = await tx<{ root_job_id: string }[]>`
        select root_job_id from agent_thread_link
        where org_id = ${orgId} and agent_id = ${input.agentId} and kind = ${input.link.kind}
          and repo = ${input.link.repo.toLowerCase()} and number = ${input.link.number} and closed_at is null
    `;
    if (!link) return { kind: 'not_linked' };
    if (!agent.enabled) return refuse(HTTP_CONFLICT, ERROR_CODES.AGENT_DISABLED, 'The agent is disabled');
    const [head] = await tx<{ id: string }[]>`
        select id from job
        where org_id = ${orgId} and root_job_id = ${link.root_job_id} and review_of is null
        order by created_at desc, id desc
        limit 1
    `;
    if (!head) return { kind: 'not_linked' };
    const created = await followUpInTx(tx, {
        orgId,
        parentId: head.id,
        command: input.command,
        createdBy: null,
        githubApp: ctx.githubApp,
    });
    if (typeof created === 'string') {
        switch (created) {
            case 'not_finished':
                return { kind: 'busy', taskId: link.root_job_id };
            case 'task_done':
            case 'task_archived':
            case 'missing':
                return { kind: 'not_linked' };
            default:
                // `forbidden` means the thread is not an agent thread: an unconfirmed state, never a verdict.
                throw new Error(`follow-up of an agent thread refused: ${created}`);
        }
    }
    const [invocation] = await tx<{ id: string }[]>`
        insert into agent_invocation (
            org_id, agent_id, source, source_ref, dedupe_key, request_fingerprint, input, reply_target, actor, root_job_id
        ) values (
            ${orgId}, ${input.agentId}, 'github_comment', ${input.sourceRef}, ${input.dedupeKey}, ${input.fingerprint},
            ${ctx.sql.json(input.input as never)},
            ${input.replyTarget === null ? null : ctx.sql.json(input.replyTarget as never)},
            ${ctx.sql.json(input.actor as never)}, ${link.root_job_id}
        ) returning id
    `;
    return { kind: 'created', invocationId: invocation!.id, taskId: link.root_job_id };
}

/** The linked-follow-up slice of the job store. */
export function agentThreadMethods(ctx: JobStoreContext): AgentThreadStore {
    const { sql, orgId } = ctx;
    return {
        async openAgentLinks(thread) {
            const rows = await sql<{ agent_id: string; root_job_id: string }[]>`
                select agent_id, root_job_id from agent_thread_link
                where org_id = ${orgId} and kind = ${thread.kind} and repo = ${thread.repo.toLowerCase()}
                  and number = ${thread.number} and closed_at is null
                order by created_at, id
            `;
            return rows.map((r) => ({ agentId: r.agent_id, rootJobId: r.root_job_id }));
        },
        followUpAgent: (input) => sql.begin((tx) => followUpAgentInTx(tx, ctx, input)),
    };
}
