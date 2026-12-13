import { AGENT_SLUG, ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { mintAgentToken } from '../auth/access-token.js';
import { callerOf, orgOf } from '../auth/plugin.js';
import { hashToken } from '../auth/session.js';
import type { AuthStore } from '../auth/store.js';
import { guard } from '../error-handler.js';
import { UUID } from '../identifiers.js';
import type { OrgRegistry } from '../orgs.js';
import { bad, body } from './helpers.js';

/**
 * An agent's invoke-only tokens (docs/auth.md): admins issue, list and revoke them. The token binds to the agent
 * uuid, whichever of uuid or slug the path carried.
 */
const LABEL_LIMIT = 128;
const DEFAULT_LABEL = 'agent token';
const MS_PER_DAY = 86_400_000;
const MAX_EXPIRY_DAYS = 366;
const CONTROL_BODY_LIMIT = 4096;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;

export interface AgentTokenRouteDeps {
    orgs: OrgRegistry;
    store: AuthStore;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

function parseLabel(raw: unknown): Parsed<string> {
    if (raw === undefined) return { ok: true, value: DEFAULT_LABEL };
    const label = typeof raw === 'string' ? raw.trim() : '';
    if (!label || label.length > LABEL_LIMIT) {
        return { ok: false, code: ERROR_CODES.BAD_LABEL, message: `label must be 1 to ${LABEL_LIMIT} characters` };
    }
    return { ok: true, value: label };
}

function parseExpiry(raw: unknown, now: number): Parsed<Date | null> {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    const at = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
    if (Number.isNaN(at) || at <= now || at > now + MAX_EXPIRY_DAYS * MS_PER_DAY) {
        return {
            ok: false,
            code: ERROR_CODES.BAD_TOKEN_EXPIRY,
            message: `expiresAt must be an ISO time in the future, at most ${MAX_EXPIRY_DAYS} days ahead`,
        };
    }
    return { ok: true, value: new Date(at) };
}

/** The issue body: the label and the optional expiry, or the first refusal. */
function parseIssue(fields: Record<string, unknown>, now: number): Parsed<{ label: string; expiresAt: Date | null }> {
    const label = parseLabel(fields.label);
    if (!label.ok) return label;
    const expiresAt = parseExpiry(fields.expiresAt, now);
    if (!expiresAt.ok) return expiresAt;
    return { ok: true, value: { label: label.value, expiresAt: expiresAt.value } };
}

/** The caller, the org's agent and its uuid; null once a refusal is sent. */
async function agentOf(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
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
    const agents = (await orgs.for(orgOf(request)))?.agents;
    if (!agents) {
        void bad(reply, ERROR_CODES.AGENTS_UNAVAILABLE, 'No agent store for this organization', HTTP_UNAVAILABLE);
        return null;
    }
    const agent = await agents.getByRef(id);
    if (!agent) {
        void bad(reply, ERROR_CODES.UNKNOWN_AGENT, 'No such agent', HTTP_NOT_FOUND);
        return null;
    }
    return { caller, agentId: agent.id, orgId: orgOf(request) };
}

export const agentTokenRoutes =
    ({ orgs, store }: AgentTokenRouteDeps): FastifyPluginAsync =>
    async (app) => {
        const fail = (request: FastifyRequest) => (e: unknown) => request.log.error({ err: e });

        app.post('/api/agents/:id/tokens', { bodyLimit: CONTROL_BODY_LIMIT }, async (request, reply) => {
            const route = await agentOf(orgs, request, reply);
            if (!route) return reply;
            const input = parseIssue(body(request.body), Date.now());
            if (!input.ok) return bad(reply, input.code, input.message);
            const { label, expiresAt } = input.value;
            const created = await guard(reply, fail(request), async () => {
                const token = mintAgentToken();
                const row = await store.createAgentToken({
                    orgId: route.orgId,
                    agentId: route.agentId,
                    createdBy: route.caller.user.id,
                    label,
                    tokenHash: hashToken(token),
                    expiresAt,
                });
                return row === 'unknown_agent' ? null : { row, token };
            });
            if (!created.ok) return reply;
            if (!created.value) return bad(reply, ERROR_CODES.UNKNOWN_AGENT, 'No such agent', HTTP_NOT_FOUND);
            return reply.code(HTTP_CREATED).send({
                id: created.value.row.id,
                token: created.value.token,
                agentId: route.agentId,
                label,
                expiresAt: expiresAt?.toISOString() ?? null,
                createdAt: created.value.row.createdAt,
            });
        });

        app.get('/api/agents/:id/tokens', async (request, reply) => {
            const route = await agentOf(orgs, request, reply);
            if (!route) return reply;
            const listed = await guard(reply, fail(request), () => store.listAgentTokens(route.orgId, route.agentId));
            if (!listed.ok) return reply;
            return reply.code(HTTP_OK).send({ tokens: listed.value });
        });

        app.post('/api/agents/:id/tokens/:tokenId/revoke', async (request, reply) => {
            const route = await agentOf(orgs, request, reply);
            if (!route) return reply;
            const { tokenId } = request.params as { tokenId: string };
            if (!UUID.test(tokenId)) return bad(reply, ERROR_CODES.BAD_ID, 'tokenId must be a uuid');
            const revoked = await guard(reply, fail(request), () =>
                store.revokeAgentToken(route.orgId, route.agentId, tokenId, route.caller.user.id)
            );
            if (!revoked.ok) return reply;
            if (revoked.value === 'missing') return bad(reply, ERROR_CODES.NOT_FOUND, 'No such token', HTTP_NOT_FOUND);
            return reply.code(HTTP_OK).send({ id: tokenId, revoked: true });
        });
    };
