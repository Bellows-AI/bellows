import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { AGENT_SLUG, ERROR_CODES, ORG_SCOPE, type AgentWrite } from '@factory-ai/core/contract';
import { callerOf, orgOf } from '../auth/plugin.js';
import type { Caller } from '../auth/store.js';
import type { AgentStore } from '../db/agents/agent-store.js';
import { UUID } from '../identifiers.js';
import type { OrgRegistry } from '../orgs.js';
import { finishAgentWrite, parseAgentBody } from './agent-input.js';
import { bad, body } from './helpers.js';
import { executorsFor, reposFor, workflowsFor } from './jobs/job-context.js';
import { refusedAsMissingModelKey, refusedAsUnusable } from './jobs/executor-usable.js';
import { refusedAsUnknownBranch, refusedAsUntracked } from './jobs/job-handlers-worker.js';
import { refusedAsUnknownSkill } from './jobs/job-skill-refusal.js';

const BYTES_PER_KIB = 1024;
const BODY_LIMIT_KIB = 64;
const BODY_LIMIT = BODY_LIMIT_KIB * BYTES_PER_KIB;
const CONTROL_BODY_LIMIT = 4096;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;

export interface AgentRouteDeps {
    orgs: OrgRegistry;
}

/** The caller's org's agent store; null in a route-test mode with no stores behind the registry. */
async function storeOf(orgs: OrgRegistry, request: FastifyRequest): Promise<AgentStore | null> {
    const rt = await orgs.for(orgOf(request));
    return rt?.agents ?? null;
}

const noStore = (reply: FastifyReply) =>
    bad(reply, ERROR_CODES.AGENTS_UNAVAILABLE, 'No agent store for this organization', HTTP_UNAVAILABLE);
const unknownAgent = (reply: FastifyReply) => bad(reply, ERROR_CODES.UNKNOWN_AGENT, 'No such agent', HTTP_NOT_FOUND);

/** The store, the signed-in caller and (for `:id` routes) the uuid-or-slug reference; null once a refusal is sent. */
async function agentRoute(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply, withRef: boolean) {
    const store = await storeOf(orgs, request);
    if (!store) {
        noStore(reply);
        return null;
    }
    const caller = callerOf(request);
    if (!caller) {
        void bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
        return null;
    }
    if (!withRef) return { store, caller, ref: '' };
    const { id } = request.params as { id: string };
    if (!UUID.test(id) && !AGENT_SLUG.test(id)) {
        void bad(reply, ERROR_CODES.BAD_ID, 'id must be an agent uuid or slug');
        return null;
    }
    return { store, caller, ref: id };
}

/**
 * The create and replace body, parsed and put through the launch validation of `POST /api/jobs`, in its order: shapes,
 * the workflow (organization level only) and its parameter map, the repo list, the organization executor and its
 * model key, the base branch, the skills. Null once a refusal has landed on `reply`.
 */
async function checkedWrite(
    orgs: OrgRegistry,
    request: FastifyRequest,
    reply: FastifyReply,
    caller: Caller
): Promise<AgentWrite | null> {
    const draft = parseAgentBody(body(request.body));
    if (!draft.ok) {
        bad(reply, draft.code, draft.message);
        return null;
    }
    let workflowParams: string[] | null = null;
    if (draft.value.workflowId !== null) {
        const workflows = await workflowsFor(orgs, request);
        const found = workflows ? await workflows.getOrgLevel(draft.value.workflowId) : null;
        if (!found) {
            bad(
                reply,
                ERROR_CODES.UNKNOWN_WORKFLOW,
                `"${draft.value.workflowId}" is not an organization workflow`,
                HTTP_NOT_FOUND
            );
            return null;
        }
        workflowParams = found.definition.params.map((p) => p.name);
    }
    const finished = finishAgentWrite(draft.value, workflowParams);
    if (!finished.ok) {
        bad(reply, finished.code, finished.message);
        return null;
    }
    const write = finished.value;
    const repos = await reposFor(orgs, request);
    for (const repo of write.repos) {
        if (await refusedAsUntracked(request, reply, { repos, repo })) return null;
    }
    const usable = await refusedAsUnusable(request, reply, {
        executors: await executorsFor(orgs, request),
        createdBy: caller.user.id,
        executor: write.executor,
        scope: ORG_SCOPE,
    });
    if (usable === 'refused') return null;
    const rt = await orgs.for(orgOf(request));
    const subject = {
        userId: caller.user.id,
        repo: write.repo,
        type: usable.type,
        config: usable.config,
        connection: usable.connection,
    };
    if (await refusedAsMissingModelKey(request, reply, rt, subject)) return null;
    if (await refusedAsUnknownBranch(orgs, request, reply, { repo: write.repo, baseBranch: write.baseBranch }))
        return null;
    const unknownSkill = await refusedAsUnknownSkill(orgs, request, reply, {
        names: write.skills,
        repo: write.repo,
        baseBranch: write.baseBranch,
        executorType: usable.type,
    });
    return unknownSkill ? null : write;
}

async function handleList(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await agentRoute(orgs, request, reply, false);
    if (!route) return reply;
    return reply.code(HTTP_OK).send({ agents: await route.store.list() });
}

async function handleGet(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await agentRoute(orgs, request, reply, true);
    if (!route) return reply;
    const agent = await route.store.getByRef(route.ref);
    return agent ? reply.code(HTTP_OK).send(agent) : unknownAgent(reply);
}

async function handleCreate(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await agentRoute(orgs, request, reply, false);
    if (!route) return reply;
    const write = await checkedWrite(orgs, request, reply, route.caller);
    if (!write) return reply;
    const created = await route.store.create(write, route.caller.user.id);
    if ('refused' in created) return bad(reply, created.code, created.message, HTTP_CONFLICT);
    return reply.code(HTTP_CREATED).send(await route.store.get(created.id));
}

async function handleUpdate(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await agentRoute(orgs, request, reply, true);
    if (!route) return reply;
    const existing = await route.store.getByRef(route.ref);
    if (!existing) return unknownAgent(reply);
    const write = await checkedWrite(orgs, request, reply, route.caller);
    if (!write) return reply;
    const updated = await route.store.update(existing.id, write);
    if ('notFound' in updated) return unknownAgent(reply);
    if ('refused' in updated) return bad(reply, updated.code, updated.message, HTTP_CONFLICT);
    return reply.code(HTTP_OK).send(await route.store.get(existing.id));
}

/** `{ enabled }` only: no launch validation, so a suspended executor never blocks disabling an agent. */
async function handlePatch(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await agentRoute(orgs, request, reply, true);
    if (!route) return reply;
    const fields = body(request.body);
    const keys = Object.keys(fields);
    if (keys.length !== 1 || keys[0] !== 'enabled' || typeof fields.enabled !== 'boolean') {
        return bad(reply, ERROR_CODES.BAD_BODY, 'body must be { "enabled": boolean } and nothing else');
    }
    const existing = await route.store.getByRef(route.ref);
    if (!existing) return unknownAgent(reply);
    if (!(await route.store.setEnabled(existing.id, fields.enabled))) return unknownAgent(reply);
    return reply.code(HTTP_OK).send(await route.store.get(existing.id));
}

async function handleDelete(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await agentRoute(orgs, request, reply, true);
    if (!route) return reply;
    const existing = await route.store.getByRef(route.ref);
    if (!existing) return unknownAgent(reply);
    const result = await route.store.remove(existing.id);
    if (result === 'in_use') {
        return bad(
            reply,
            ERROR_CODES.AGENT_IN_USE,
            'tasks or invocations reference this agent: disable it instead',
            HTTP_CONFLICT
        );
    }
    if (result === 'not_found') return unknownAgent(reply);
    return reply.code(HTTP_OK).send({ id: existing.id, removed: true });
}

/** The saved agents (docs/agents.md): members read, admins write (PUT replaces, PATCH enables or disables); the role gate is the route class. */
export const agentRoutes =
    ({ orgs }: AgentRouteDeps): FastifyPluginAsync =>
    async (app) => {
        app.get('/api/agents', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) => handleList(orgs, request, reply));
        app.get('/api/agents/:id', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleGet(orgs, request, reply)
        );
        app.post('/api/agents', { bodyLimit: BODY_LIMIT }, (request, reply) => handleCreate(orgs, request, reply));
        app.put('/api/agents/:id', { bodyLimit: BODY_LIMIT }, (request, reply) => handleUpdate(orgs, request, reply));
        app.patch('/api/agents/:id', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handlePatch(orgs, request, reply)
        );
        app.delete('/api/agents/:id', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleDelete(orgs, request, reply)
        );
    };
