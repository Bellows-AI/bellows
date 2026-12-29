import {
    ERROR_CODES,
    ORG_SCOPE,
    type AgentInputValue,
    type AgentInvocationSource,
    type ReplyTarget,
} from '@factory-ai/core/contract';
import type { TransactionSql } from 'postgres';
import { planLimits } from '../plan-limits.js';
import type { CreateTarget } from '../jobs/job-store-action-types.js';
import type { JobStoreContext } from '../jobs/job-store-context.js';
import { insertJobInTx } from '../jobs/job-store-thread-actions.js';
import type { AgentSnapshot } from './agent-store.js';

/** Who asked, recorded on the invocation (`actor` jsonb); the task's `created_by` is a separate column. */
export type AgentActor =
    | { kind: 'user'; userId: string; login: string | null }
    | { kind: 'agent_token'; tokenId: string; label: string }
    | { kind: 'github'; login: string; id: number | null };

/** The GitHub thread a task was started from (`agent_thread_link`); `repo` is lower-case. */
export interface AgentLinkInput {
    kind: 'github_issue' | 'github_pr';
    repo: string;
    number: number;
}

/** Everything the transaction writes, already validated and rendered by `prepareInvocation`. */
export interface AgentInvokeInput {
    agentId: string;
    /** `AgentView.updatedAt` the caller validated against. */
    agentUpdatedAt: string;
    snapshot: AgentSnapshot;
    source: AgentInvocationSource;
    sourceRef: string | null;
    dedupeKey: string;
    fingerprint: string;
    input: Record<string, AgentInputValue>;
    replyTarget: ReplyTarget | null;
    actor: AgentActor;
    createdBy: string | null;
    command: string;
    repo: string;
    baseBranch: string | null;
    workflow: CreateTarget['workflow'];
    link: AgentLinkInput | null;
    /** The commit a read-only agent's task starts from; without one the first checkout decides. */
    revision?: string | null;
}

export type AgentInvokeResult =
    | { kind: 'created' | 'replayed'; invocationId: string; taskId: string }
    | { kind: 'refused'; status: 400 | 404 | 409 | 503; code: string; message: string };

/** Test seam: awaited after each step so a test can fail the transaction between the steps. */
export interface AgentInvokeHooks {
    after?: (step: 'invocation' | 'job' | 'link') => Promise<void> | void;
}

export interface AgentInvocationRow {
    id: string;
    agentId: string;
    source: AgentInvocationSource;
    sourceRef: string | null;
    rootJobId: string | null;
    createdAt: string;
}

export interface AgentInvokeStore {
    /** The one transaction of the funnel (docs/agents.md). Throws `PlanLimitError` and `OrgInactiveError` like a create. */
    invokeAgent(input: AgentInvokeInput, hooks?: AgentInvokeHooks): Promise<AgentInvokeResult>;
    /** The invocation stored under a key, for the route's repeat shortcut. */
    invocationByKey(
        agentId: string,
        source: AgentInvocationSource,
        dedupeKey: string
    ): Promise<{ invocationId: string; taskId: string | null; fingerprint: string } | null>;
    /** One invocation of that agent; null for an id of another agent. Several rows may share one `rootJobId`. */
    invocationOf(agentId: string, invocationId: string): Promise<AgentInvocationRow | null>;
    /** Newest first; `before` is the id of the last row of the previous page. */
    invocationsOf(agentId: string, page: { limit: number; before: string | null }): Promise<AgentInvocationRow[]>;
}

const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

const refuse = (status: 400 | 404 | 409 | 503, code: string, message: string): AgentInvokeResult => ({
    kind: 'refused',
    status,
    code,
    message,
});

/** An open link on the thread refuses a second root task for it. */
async function refusedAsOpenThread(
    tx: TransactionSql,
    orgId: string,
    input: AgentInvokeInput
): Promise<AgentInvokeResult | null> {
    if (!input.link) return null;
    const [open] = await tx<{ root_job_id: string }[]>`
        select root_job_id from agent_thread_link
        where org_id = ${orgId} and agent_id = ${input.agentId} and kind = ${input.link.kind}
          and repo = ${input.link.repo} and number = ${input.link.number} and closed_at is null
    `;
    return open
        ? refuse(
              HTTP_CONFLICT,
              ERROR_CODES.AGENT_THREAD_OPEN,
              `A task for this thread is already open: ${open.root_job_id}`
          )
        : null;
}

/** Under the agent row lock: the stored answer for a repeated key, or the refusal; null lets the write go on. */
async function settledBeforeWrite(
    tx: TransactionSql,
    orgId: string,
    input: AgentInvokeInput
): Promise<AgentInvokeResult | null> {
    // Every invoke of one agent takes turns on its row: duplicates serialize and a disable in flight wins.
    const [agent] = await tx<{ enabled: boolean; same: boolean }[]>`
        select enabled, date_trunc('milliseconds', updated_at) = ${input.agentUpdatedAt}::timestamptz as same
        from agent where org_id = ${orgId} and id = ${input.agentId} for update
    `;
    if (!agent) return refuse(HTTP_NOT_FOUND, ERROR_CODES.UNKNOWN_AGENT, 'No such agent');
    const [seen] = await tx<{ id: string; root_job_id: string | null; request_fingerprint: string }[]>`
        select id, root_job_id, request_fingerprint from agent_invocation
        where org_id = ${orgId} and agent_id = ${input.agentId}
          and source = ${input.source} and dedupe_key = ${input.dedupeKey}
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
    if (!agent.enabled) return refuse(HTTP_CONFLICT, ERROR_CODES.AGENT_DISABLED, 'The agent is disabled');
    if (input.snapshot.botUserId === null) {
        return refuse(HTTP_CONFLICT, ERROR_CODES.AGENT_MISCONFIGURED, 'The agent has no bot identity');
    }
    if (!agent.same) {
        return refuse(
            HTTP_CONFLICT,
            ERROR_CODES.AGENT_CHANGED,
            'The agent was edited while the call ran; send it again'
        );
    }
    return refusedAsOpenThread(tx, orgId, input);
}

export async function invokeAgentInTx(
    tx: TransactionSql,
    ctx: JobStoreContext,
    input: AgentInvokeInput,
    hooks: AgentInvokeHooks = {}
): Promise<AgentInvokeResult> {
    const { orgId } = ctx;
    const settled = await settledBeforeWrite(tx, orgId, input);
    if (settled) return settled;
    const { queued, tokens } = await planLimits(tx, orgId, ctx.planDefaults);
    const [invocation] = await tx<{ id: string }[]>`
        insert into agent_invocation (
            org_id, agent_id, source, source_ref, dedupe_key, request_fingerprint, input, reply_target, actor
        ) values (
            ${orgId}, ${input.agentId}, ${input.source}, ${input.sourceRef}, ${input.dedupeKey}, ${input.fingerprint},
            ${ctx.sql.json(input.input as never)},
            ${input.replyTarget === null ? null : ctx.sql.json(input.replyTarget as never)},
            ${ctx.sql.json(input.actor as never)}
        ) returning id
    `;
    await hooks.after?.('invocation');
    const created = await insertJobInTx(tx, ctx, {
        command: input.command,
        createdBy: input.createdBy,
        executionUserId: input.snapshot.botUserId,
        target: {
            repo: input.repo,
            executor: input.snapshot.executor,
            executorScope: ORG_SCOPE,
            ...(input.snapshot.model === null ? {} : { agentModel: input.snapshot.model }),
            skills: input.snapshot.skills,
            baseBranch: input.baseBranch,
            ...(input.workflow ? { workflow: input.workflow } : {}),
            agent: { id: input.agentId, snapshot: input.snapshot },
        },
        queuedCap: queued,
        tokenAllowance: tokens,
        deploymentMode: ctx.deploymentMode,
    });
    // The thread's start commit, known before any checkout reports one (190); nothing overwrites it later.
    if (input.revision) {
        await tx`update job set start_revision = ${input.revision} where org_id = ${orgId} and id = ${created.id}`;
    }
    await hooks.after?.('job');
    await tx`
        update agent_invocation set root_job_id = ${created.id}, updated_at = now()
        where org_id = ${orgId} and id = ${invocation!.id}
    `;
    if (input.link) {
        await tx`
            insert into agent_thread_link (org_id, agent_id, kind, repo, number, root_job_id, invocation_id)
            values (${orgId}, ${input.agentId}, ${input.link.kind}, ${input.link.repo}, ${input.link.number},
                    ${created.id}, ${invocation!.id})
        `;
    }
    await hooks.after?.('link');
    return { kind: 'created', invocationId: invocation!.id, taskId: created.id };
}

interface RowOf {
    id: string;
    agent_id: string;
    source: AgentInvocationSource;
    source_ref: string | null;
    root_job_id: string | null;
    created_at: Date;
}

const toRow = (r: RowOf): AgentInvocationRow => ({
    id: r.id,
    agentId: r.agent_id,
    source: r.source,
    sourceRef: r.source_ref,
    rootJobId: r.root_job_id,
    createdAt: r.created_at.toISOString(),
});

/** The invoke slice of the job store: the funnel's transaction and the invocation reads. */
export function agentInvokeMethods(ctx: JobStoreContext): AgentInvokeStore {
    const { sql, orgId } = ctx;
    return {
        invokeAgent: (input, hooks) => sql.begin((tx) => invokeAgentInTx(tx, ctx, input, hooks)),

        async invocationByKey(agentId, source, dedupeKey) {
            const [row] = await sql<{ id: string; root_job_id: string | null; request_fingerprint: string }[]>`
                select id, root_job_id, request_fingerprint from agent_invocation
                where org_id = ${orgId} and agent_id = ${agentId} and source = ${source} and dedupe_key = ${dedupeKey}
            `;
            return row ? { invocationId: row.id, taskId: row.root_job_id, fingerprint: row.request_fingerprint } : null;
        },

        async invocationOf(agentId, invocationId) {
            const [row] = await sql<RowOf[]>`
                select id, agent_id, source, source_ref, root_job_id, created_at from agent_invocation
                where org_id = ${orgId} and agent_id = ${agentId} and id = ${invocationId}
            `;
            return row ? toRow(row) : null;
        },

        async invocationsOf(agentId, { limit, before }) {
            const rows = await sql<RowOf[]>`
                select id, agent_id, source, source_ref, root_job_id, created_at from agent_invocation
                where org_id = ${orgId} and agent_id = ${agentId}
                  and (${before}::uuid is null or (created_at, id) < (
                      select created_at, id from agent_invocation
                      where org_id = ${orgId} and agent_id = ${agentId} and id = ${before}::uuid
                  ))
                order by created_at desc, id desc
                limit ${limit}
            `;
            return rows.map(toRow);
        },
    };
}
