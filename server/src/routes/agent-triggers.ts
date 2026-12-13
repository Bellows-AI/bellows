import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
    AGENT_SLUG,
    AGENT_TRIGGER_ACTIVE_KINDS,
    AGENT_TRIGGER_COMMAND,
    AGENT_TRIGGER_MAX_REPOS,
    AGENT_TRIGGER_PERMISSIONS,
    AGENT_TRIGGER_TARGETS,
    ERROR_CODES,
    untrustedInputGaps,
    type AgentTriggerWrite,
    type AgentView,
} from '@factory-ai/core/contract';
import { callerOf, orgOf } from '../auth/plugin.js';
import { UUID } from '../identifiers.js';
import type { OrgRegistry } from '../orgs.js';
import { bad, body } from './helpers.js';

const BYTES_PER_KIB = 1024;
const BODY_LIMIT_KIB = 16;
const BODY_LIMIT = BODY_LIMIT_KIB * BYTES_PER_KIB;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const KEYS = new Set(['kind', 'on', 'repos', 'command', 'minPermission', 'enabled']);

type Parsed = { ok: true; value: AgentTriggerWrite } | { ok: false; message: string };
const refuse = (message: string): Parsed => ({ ok: false, message });

type RepoParse = { ok: true; repos: string[] } | { ok: false; message: string };

/** The repository list: owner/name shapes, each one of the agent's, lower-cased and without duplicates. */
function parseRepos(raw: unknown, agentRepos: readonly string[]): RepoParse {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > AGENT_TRIGGER_MAX_REPOS) {
        return { ok: false, message: `repos must list 1 to ${AGENT_TRIGGER_MAX_REPOS} repositories` };
    }
    const repos: string[] = [];
    for (const r of raw) {
        if (typeof r !== 'string' || !REPO.test(r))
            return { ok: false, message: 'every repository must be owner/name' };
        const lower = r.toLowerCase();
        if (!agentRepos.some((a) => a.toLowerCase() === lower)) {
            return { ok: false, message: `"${r}" is not one of the agent's repositories` };
        }
        if (!repos.includes(lower)) repos.push(lower);
    }
    return { ok: true, repos };
}

const oneOf = (list: readonly string[], v: unknown): v is string => typeof v === 'string' && list.includes(v);

/** The fields that are a plain choice from a fixed list; the first bad one names itself. */
function choiceGap(o: Record<string, unknown>, command: unknown, minPermission: unknown): string | null {
    if (!oneOf(AGENT_TRIGGER_ACTIVE_KINDS, o.kind)) {
        return `kind must be one of: ${AGENT_TRIGGER_ACTIVE_KINDS.join(', ')} (linear_comment is reserved)`;
    }
    if (!oneOf(AGENT_TRIGGER_TARGETS, o.on)) return `on must be one of: ${AGENT_TRIGGER_TARGETS.join(', ')}`;
    if (typeof command !== 'string' || !AGENT_TRIGGER_COMMAND.test(command)) {
        return 'command must be 1 to 63 characters of a-z, 0-9 and "-", starting with a letter or digit';
    }
    if (!oneOf(AGENT_TRIGGER_PERMISSIONS, minPermission)) {
        return `minPermission must be one of: ${AGENT_TRIGGER_PERMISSIONS.join(', ')}`;
    }
    if (o.enabled !== undefined && typeof o.enabled !== 'boolean') return 'enabled must be a boolean';
    return null;
}

/** The create and replace body against the agent it belongs to: shapes first, then the agent's repositories and params. */
export function parseTriggerBody(raw: unknown, agent: Pick<AgentView, 'slug' | 'repos' | 'params'>): Parsed {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return refuse('the body must be an object');
    const o = raw as Record<string, unknown>;
    const unknown = Object.keys(o).find((k) => !KEYS.has(k));
    if (unknown !== undefined) return refuse(`unknown key "${unknown}"`);
    const command = o.command === undefined ? agent.slug : o.command;
    const minPermission = o.minPermission === undefined ? 'write' : o.minPermission;
    const gap = choiceGap(o, command, minPermission);
    if (gap !== null) return refuse(gap);
    const parsed = parseRepos(o.repos, agent.repos);
    if (!parsed.ok) return refuse(parsed.message);
    const gaps = untrustedInputGaps(agent.params);
    if (gaps.length > 0) {
        return refuse(
            `the agent declares ${gaps.join(', ')} without untrusted: true, but a comment's text is written outside the agent`
        );
    }
    return {
        ok: true,
        value: {
            kind: o.kind as AgentTriggerWrite['kind'],
            on: o.on as AgentTriggerWrite['on'],
            repos: parsed.repos,
            command: command as string,
            minPermission: minPermission as AgentTriggerWrite['minPermission'],
            enabled: o.enabled === undefined ? true : (o.enabled as boolean),
        },
    };
}

export interface AgentTriggerRouteDeps {
    orgs: OrgRegistry;
}

async function context(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const rt = await orgs.for(orgOf(request));
    if (!rt?.agents || !rt.agentTriggers) {
        void bad(reply, ERROR_CODES.AGENTS_UNAVAILABLE, 'No trigger store for this organization', HTTP_UNAVAILABLE);
        return null;
    }
    const caller = callerOf(request);
    if (!caller) {
        void bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
        return null;
    }
    const { id } = request.params as { id: string };
    if (!UUID.test(id) && !AGENT_SLUG.test(id)) {
        void bad(reply, ERROR_CODES.BAD_ID, 'id must be an agent uuid or slug');
        return null;
    }
    const agent = await rt.agents.getByRef(id);
    if (!agent) {
        void bad(reply, ERROR_CODES.UNKNOWN_AGENT, 'No such agent', HTTP_NOT_FOUND);
        return null;
    }
    return { triggers: rt.agentTriggers, agent, caller };
}

const unknownTrigger = (reply: FastifyReply) =>
    bad(reply, ERROR_CODES.UNKNOWN_AGENT_TRIGGER, 'No such trigger', HTTP_NOT_FOUND);

/** The comment triggers of an agent (docs/agent-triggers.md): members read, admins write; the role gate is the route class. */
export const agentTriggerRoutes =
    ({ orgs }: AgentTriggerRouteDeps): FastifyPluginAsync =>
    async (app) => {
        app.get('/api/agents/:id/triggers', async (request, reply) => {
            const c = await context(orgs, request, reply);
            if (!c) return reply;
            return reply.code(HTTP_OK).send({ triggers: await c.triggers.list(c.agent.id) });
        });

        app.post('/api/agents/:id/triggers', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
            const c = await context(orgs, request, reply);
            if (!c) return reply;
            const parsed = parseTriggerBody(body(request.body), c.agent);
            if (!parsed.ok) return bad(reply, ERROR_CODES.BAD_AGENT_TRIGGER, parsed.message);
            const created = await c.triggers.create(c.agent.id, parsed.value, c.caller.user.id);
            if ('refused' in created) return bad(reply, created.code, created.message, HTTP_CONFLICT);
            return reply.code(HTTP_CREATED).send(await c.triggers.get(c.agent.id, created.id));
        });

        app.put('/api/agents/:id/triggers/:triggerId', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
            const c = await context(orgs, request, reply);
            if (!c) return reply;
            const { triggerId } = request.params as { triggerId: string };
            if (!UUID.test(triggerId)) return unknownTrigger(reply);
            const parsed = parseTriggerBody(body(request.body), c.agent);
            if (!parsed.ok) return bad(reply, ERROR_CODES.BAD_AGENT_TRIGGER, parsed.message);
            const updated = await c.triggers.update(c.agent.id, triggerId, parsed.value);
            if ('notFound' in updated) return unknownTrigger(reply);
            if ('refused' in updated) return bad(reply, updated.code, updated.message, HTTP_CONFLICT);
            return reply.code(HTTP_OK).send(await c.triggers.get(c.agent.id, triggerId));
        });

        app.delete('/api/agents/:id/triggers/:triggerId', async (request, reply) => {
            const c = await context(orgs, request, reply);
            if (!c) return reply;
            const { triggerId } = request.params as { triggerId: string };
            if (!UUID.test(triggerId)) return unknownTrigger(reply);
            const result = await c.triggers.remove(c.agent.id, triggerId);
            return result === 'removed'
                ? reply.code(HTTP_OK).send({ id: triggerId, removed: true })
                : unknownTrigger(reply);
        });
    };
