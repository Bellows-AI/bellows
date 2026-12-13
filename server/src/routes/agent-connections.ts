import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { AGENT_SLUG, ERROR_CODES } from '@factory-ai/core/contract';
import { callerOf, orgOf } from '../auth/plugin.js';
import { UUID } from '../identifiers.js';
import type { OrgRegistry } from '../orgs.js';
import { bad } from './helpers.js';

const CONTROL_BODY_LIMIT = 4096;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;

export interface AgentConnectionRouteDeps {
    orgs: OrgRegistry;
}

/** The agent named by `:id` (uuid or slug), the signed-in caller and the connection id; null once a refusal is sent. */
async function resolved(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply, withConnection: boolean) {
    const store = (await orgs.for(orgOf(request)))?.agents ?? null;
    if (!store) {
        void bad(reply, ERROR_CODES.AGENTS_UNAVAILABLE, 'No agent store for this organization', HTTP_UNAVAILABLE);
        return null;
    }
    const caller = callerOf(request);
    if (!caller) {
        void bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
        return null;
    }
    const params = request.params as { id: string; connectionId?: string };
    if (!UUID.test(params.id) && !AGENT_SLUG.test(params.id)) {
        void bad(reply, ERROR_CODES.BAD_ID, 'id must be an agent uuid or slug');
        return null;
    }
    if (withConnection && !UUID.test(params.connectionId ?? '')) {
        void bad(reply, ERROR_CODES.BAD_ID, 'connectionId must be a uuid');
        return null;
    }
    const agent = await store.getByRef(params.id);
    if (!agent) {
        void bad(reply, ERROR_CODES.UNKNOWN_AGENT, 'No such agent', HTTP_NOT_FOUND);
        return null;
    }
    return { store, caller, agent, connectionId: params.connectionId ?? '' };
}

/** An agent's delegated connections (181, docs/agents.md): members read, admins write; the role gate is the route class. */
export const agentConnectionRoutes =
    ({ orgs }: AgentConnectionRouteDeps): FastifyPluginAsync =>
    async (app) => {
        app.get('/api/agents/:id/connections', { bodyLimit: CONTROL_BODY_LIMIT }, async (request, reply) => {
            const route = await resolved(orgs, request, reply, false);
            if (!route) return reply;
            return reply.code(HTTP_OK).send({ connections: await route.store.delegations(route.agent.id) });
        });

        app.put(
            '/api/agents/:id/connections/:connectionId',
            { bodyLimit: CONTROL_BODY_LIMIT },
            async (request, reply) => {
                const route = await resolved(orgs, request, reply, true);
                if (!route) return reply;
                const result = await route.store.delegateConnection(
                    route.agent.id,
                    route.connectionId,
                    route.caller.user.id
                );
                if (result === 'unknown_agent') {
                    return bad(reply, ERROR_CODES.UNKNOWN_AGENT, 'No such agent', HTTP_NOT_FOUND);
                }
                if (result === 'unknown_connection') {
                    return bad(
                        reply,
                        ERROR_CODES.CONNECTION_NOT_AUTHORIZED,
                        'No such connection of yours',
                        HTTP_NOT_FOUND
                    );
                }
                return reply
                    .code(result === 'delegated' ? HTTP_CREATED : HTTP_OK)
                    .send({ connectionId: route.connectionId, delegated: true });
            }
        );

        app.delete(
            '/api/agents/:id/connections/:connectionId',
            { bodyLimit: CONTROL_BODY_LIMIT },
            async (request, reply) => {
                const route = await resolved(orgs, request, reply, true);
                if (!route) return reply;
                const result = await route.store.revokeConnection(
                    route.agent.id,
                    route.connectionId,
                    route.caller.user.id
                );
                if (result === 'not_found') {
                    return bad(reply, ERROR_CODES.NOT_FOUND, 'No such delegation', HTTP_NOT_FOUND);
                }
                return reply.code(HTTP_OK).send({ connectionId: route.connectionId, revoked: true });
            }
        );
    };
