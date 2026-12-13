import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
    AGENT_SLUG,
    ERROR_CODES,
    ORG_SCOPE,
    invocationStatusOf,
    type AgentInvocationView,
    type AgentInvokeAccepted,
} from '@factory-ai/core/contract';
import { allowAgentTokenRoute } from '../auth/agent-token-routes.js';
import { callerOf, orgOf } from '../auth/plugin.js';
import {
    prepareInvocation,
    commitInvocation,
    invokeDepsOf,
    type InvokeChecks,
    type InvokeRequest,
    type Prepared,
} from '../agents/invoke-agent.js';
import type { AgentActor, AgentInvocationRow, AgentInvokeResult } from '../db/agents/agent-invoke.js';
import type { AgentStore } from '../db/agents/agent-store.js';
import { guard } from '../error-handler.js';
import { UUID } from '../identifiers.js';
import type { OrgRegistry } from '../orgs.js';
import { parseInvokeBody } from './agent-invoke-input.js';
import { checkParamMap } from './agent-input.js';
import { bad, body, checkReposVisible } from './helpers.js';
import { buildWorkflowSelection, validateBaseBranchField, validateCommandField } from './jobs/job-field-validation.js';
import { executorsFor, reposFor } from './jobs/job-context.js';
import { refusedAsMissingModelKey, refusedAsUnusable } from './jobs/executor-usable.js';
import { guardKeyed } from './jobs/job-idempotency.js';
import { refusedAsUnknownBranch, refusedAsUntracked } from './jobs/job-handlers-worker.js';
import { refusedAsUnknownSkill } from './jobs/job-skill-refusal.js';

/** The route-layer validators the funnel runs, handed over so `agents/` imports nothing from `routes/`. */
export const INVOKE_CHECKS: InvokeChecks = {
    checkParamMap,
    checkReposVisible,
    buildWorkflowSelection,
    validateCommandField,
    validateBaseBranchField,
};

const BYTES_PER_KIB = 1024;
const INVOKE_BODY_KIB = 256;
const INVOKE_BODY_LIMIT = INVOKE_BODY_KIB * BYTES_PER_KIB;
const CONTROL_BODY_LIMIT = 4096;
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const LIST_DEFAULT = 20;
const LIST_MAX = 50;

export interface AgentInvokeRouteDeps {
    orgs: OrgRegistry;
    /** `config.integrations.callbackOrigin`; null when the board has no public URL. */
    publicUrl: string | null;
}

interface Invoker {
    source: 'github_action' | 'ui' | 'api';
    actor: AgentActor;
    createdBy: string | null;
    /** Set for an `agt_`: the only agent it may name. */
    boundAgentId?: string;
}

/** The credential's side of the request: never read from the body. */
function invokerOf(request: FastifyRequest): Invoker | null {
    const auth = request.auth;
    if (auth?.kind === 'agent') {
        return {
            source: 'github_action',
            actor: { kind: 'agent_token', tokenId: auth.token.id, label: auth.token.label },
            createdBy: null,
            boundAgentId: auth.token.agentId,
        };
    }
    const caller = callerOf(request);
    if (!caller) return null;
    return {
        source: caller.sessionHash ? 'ui' : 'api',
        actor: { kind: 'user', userId: caller.user.id, login: caller.user.login },
        createdBy: caller.user.id,
    };
}

const taskUrlOf = (publicUrl: string | null, taskId: string | null): string | null =>
    publicUrl && taskId ? new URL(`/tasks/${taskId}`, publicUrl).toString() : null;

const noStore = (reply: FastifyReply) =>
    bad(reply, ERROR_CODES.AGENTS_UNAVAILABLE, 'No agent store for this organization', HTTP_UNAVAILABLE);

/** The thread's facts could not be confirmed for an invocation that exists: retry, never a 404 or a gap. */
const unconfirmed = (reply: FastifyReply) =>
    bad(reply, ERROR_CODES.UNAVAILABLE, 'The invocation status could not be read; retry', HTTP_UNAVAILABLE);

/** The agent a route addresses; undefined once a refusal is sent, null when it does not exist. */
async function agentOf(agents: AgentStore, request: FastifyRequest, reply: FastifyReply, who: Invoker) {
    if (who.boundAgentId !== undefined) return agents.get(who.boundAgentId);
    const { id } = request.params as { id: string };
    if (!UUID.test(id) && !AGENT_SLUG.test(id)) {
        void bad(reply, ERROR_CODES.BAD_ID, 'id must be an agent uuid or slug');
        return;
    }
    return agents.getByRef(id);
}

/** The reply-bound launch validation of `POST /api/jobs`, run as the agent's bot. True once a refusal is sent. */
async function refusedAtPreflight(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    prepared: Extract<Prepared, { kind: 'ready' }>
): Promise<boolean> {
    const { input } = prepared;
    const repos = await reposFor(orgs, request);
    if (await refusedAsUntracked(request, reply, { repos, repo: input.repo })) return true;
    const usable = await refusedAsUnusable(request, reply, {
        executors: await executorsFor(orgs, request),
        createdBy: input.snapshot.botUserId,
        executor: input.snapshot.executor,
        scope: ORG_SCOPE,
    });
    if (usable === 'refused') return true;
    const rt = await orgs.for(orgOf(request));
    const subject = {
        userId: input.snapshot.botUserId,
        repo: input.repo,
        type: usable.type,
        config: usable.config,
        connection: usable.connection,
    };
    if (await refusedAsMissingModelKey(request, reply, rt, subject)) return true;
    if (await refusedAsUnknownBranch(orgs, request, reply, { repo: input.repo, baseBranch: input.baseBranch }))
        return true;
    return refusedAsUnknownSkill(orgs, request, reply, {
        names: input.snapshot.skills,
        repo: input.repo,
        baseBranch: input.baseBranch,
        executorType: usable.type,
    });
}

function sendResult(reply: FastifyReply, deps: AgentInvokeRouteDeps, result: AgentInvokeResult, ignored: string[]) {
    if (result.kind === 'refused') return bad(reply, result.code, result.message, result.status);
    const accepted: AgentInvokeAccepted = {
        invocation_id: result.invocationId,
        task_id: result.taskId,
        url: taskUrlOf(deps.publicUrl, result.taskId),
        ...(result.kind === 'replayed' ? { replayed: true as const } : {}),
        ...(ignored.length > 0 ? { ignored_keys: ignored } : {}),
    };
    return reply.code(result.kind === 'created' ? HTTP_ACCEPTED : HTTP_OK).send(accepted);
}

/** The `Idempotency-Key` header is not read: dedupe is the body's `dedupe_key` only. */
async function handleInvoke(deps: AgentInvokeRouteDeps, request: FastifyRequest, reply: FastifyReply) {
    const { orgs } = deps;
    const rt = await orgs.for(orgOf(request));
    const invoke = invokeDepsOf(rt, INVOKE_CHECKS);
    if (!rt?.agents || !invoke) return noStore(reply);
    const who = invokerOf(request);
    if (!who) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
    const agent = await agentOf(rt.agents, request, reply, who);
    if (agent === undefined) return reply;
    if (agent === null) return bad(reply, ERROR_CODES.UNKNOWN_AGENT, 'No such agent', HTTP_NOT_FOUND);
    const parsed = parseInvokeBody(body(request.body));
    if (!parsed.ok) return bad(reply, parsed.code, parsed.message);
    const asked = parsed.value;
    if (asked.dedupeKey === null && who.source === 'github_action') {
        return bad(reply, ERROR_CODES.BAD_DEDUPE_KEY, 'dedupe_key is required for an agent token');
    }
    const req: InvokeRequest = {
        agent,
        source: who.source,
        sourceRef: who.source === 'github_action' ? asked.sourceUrl : null,
        actor: who.actor,
        createdBy: who.createdBy,
        dedupeKey: asked.dedupeKey ?? `${who.source}:${randomUUID()}`,
        input: asked.input,
        repo: asked.repo,
        baseBranch: asked.baseBranch,
        reply: asked.reply,
    };
    const prepared = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'agent invoke prepare failed'),
        () => prepareInvocation(invoke, req)
    );
    if (!prepared.ok) return reply;
    if (prepared.value.kind === 'done') return sendResult(reply, deps, prepared.value.result, []);
    if (await refusedAtPreflight(orgs, request, reply, prepared.value)) return reply;
    const ready = prepared.value;
    const committed = await guardKeyed(
        reply,
        (e) => request.log.error({ err: e }, 'agent invoke failed'),
        () => commitInvocation(invoke, ready.input)
    );
    if (!committed.ok) return reply;
    return sendResult(reply, deps, committed.value, ready.ignored);
}

/**
 * The invocation rows as the wire view: status from the thread's facts, reply from the reply row. A facts read that
 * answers null for a row that exists is inconclusive, never a status or a verdict: the whole answer is null and the
 * caller answers a retryable 503.
 */
async function viewsOf(
    rt: NonNullable<Awaited<ReturnType<OrgRegistry['for']>>>,
    deps: AgentInvokeRouteDeps,
    rows: readonly AgentInvocationRow[]
): Promise<AgentInvocationView[] | null> {
    const replies = rt.agentReplies;
    if (!replies) return null;
    const states = await replies.states(rows.map((r) => r.id));
    const views = await Promise.all(
        rows.map(async (row): Promise<AgentInvocationView | null> => {
            const facts = await replies.facts(row.id);
            if (facts === null) return null;
            const state = states.get(row.id) ?? null;
            return {
                invocation_id: row.id,
                agent_id: row.agentId,
                status: invocationStatusOf(facts),
                source: row.source,
                source_ref: row.sourceRef,
                task_id: row.rootJobId,
                url: taskUrlOf(deps.publicUrl, row.rootJobId),
                summary: facts.summary,
                pr_url: facts.prUrl,
                reply: state && {
                    state: state.state,
                    comment_url: state.commentUrl,
                    error: state.error,
                    version: state.version,
                    posted_version: state.postedVersion,
                    updated_at: state.updatedAt,
                },
                created_at: row.createdAt,
            };
        })
    );
    return views.every((view) => view !== null) ? views : null;
}

async function readRoute(deps: AgentInvokeRouteDeps, request: FastifyRequest, reply: FastifyReply) {
    const rt = await deps.orgs.for(orgOf(request));
    if (!rt?.agents || !rt.jobs || !rt.agentReplies) return void noStore(reply);
    const who = invokerOf(request);
    if (!who) return void bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
    const agent = await agentOf(rt.agents, request, reply, who);
    if (agent === undefined) return;
    if (agent === null) return void bad(reply, ERROR_CODES.UNKNOWN_AGENT, 'No such agent', HTTP_NOT_FOUND);
    return { rt, jobs: rt.jobs, agent };
}

async function handleReadOne(deps: AgentInvokeRouteDeps, request: FastifyRequest, reply: FastifyReply) {
    const route = await readRoute(deps, request, reply);
    if (!route) return reply;
    const { invocationId } = request.params as { invocationId: string };
    const row = UUID.test(invocationId) ? await route.jobs.invocationOf(route.agent.id, invocationId) : null;
    if (!row) return bad(reply, ERROR_CODES.UNKNOWN_INVOCATION, 'No such invocation', HTTP_NOT_FOUND);
    const views = await viewsOf(route.rt, deps, [row]);
    if (!views?.[0]) return unconfirmed(reply);
    return reply.code(HTTP_OK).send(views[0]);
}

async function handleList(deps: AgentInvokeRouteDeps, request: FastifyRequest, reply: FastifyReply) {
    const route = await readRoute(deps, request, reply);
    if (!route) return reply;
    const query = request.query as { limit?: string; before?: string };
    const limit = query.limit === undefined ? LIST_DEFAULT : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX) {
        return bad(reply, ERROR_CODES.BAD_LIMIT, `limit must be an integer 1..${LIST_MAX}`);
    }
    if (query.before !== undefined && !UUID.test(query.before)) {
        return bad(reply, ERROR_CODES.BAD_ID, 'before must be an invocation id');
    }
    const rows = await route.jobs.invocationsOf(route.agent.id, { limit, before: query.before ?? null });
    const views = await viewsOf(route.rt, deps, rows);
    if (!views) return unconfirmed(reply);
    return reply.code(HTTP_OK).send({
        invocations: views,
        next_before: rows.length === limit ? (rows[rows.length - 1] as AgentInvocationRow).id : null,
    });
}

/** Invoke and read the invocations of one agent; registered for `agt_` tokens beside the routes. */
export const agentInvokeRoutes =
    (deps: AgentInvokeRouteDeps): FastifyPluginAsync =>
    async (app) => {
        const releases = [
            allowAgentTokenRoute('POST', '/api/agents/:id/invoke'),
            allowAgentTokenRoute('GET', '/api/agents/:id/invocations'),
            allowAgentTokenRoute('GET', '/api/agents/:id/invocations/:invocationId'),
        ];
        app.addHook('onClose', async () => {
            for (const release of releases) release();
        });
        app.post('/api/agents/:id/invoke', { bodyLimit: INVOKE_BODY_LIMIT }, (request, reply) =>
            handleInvoke(deps, request, reply)
        );
        app.get('/api/agents/:id/invocations', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleList(deps, request, reply)
        );
        app.get('/api/agents/:id/invocations/:invocationId', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleReadOne(deps, request, reply)
        );
    };
