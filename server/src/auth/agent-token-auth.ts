import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { agentTokenAllowed } from './agent-token-routes.js';
import { hashToken } from './session.js';
import type { AuthStore } from './store.js';

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const AGENT_FORBIDDEN = 'Agent tokens can only reach the routes of their own agent';

/**
 * An `agt_` bearer (called by `resolveBearer` in plugin.ts, which owns the matched `pattern`): the token must be
 * live, the route registered, and the path's `:id` the token's agent uuid. Always settles the request: true.
 */
export async function resolveAgentToken(
    request: FastifyRequest,
    reply: FastifyReply,
    { token, store, pattern }: { token: string; store: AuthStore; pattern: string | undefined }
): Promise<true> {
    const found = await store.findAgentToken(hashToken(token));
    if (!found) {
        await reply.code(HTTP_UNAUTHORIZED).send({ error: 'Invalid access token', code: ERROR_CODES.UNAUTHENTICATED });
        return true;
    }
    const id = (request.params as { id?: unknown } | undefined)?.id;
    const bound = typeof id === 'string' && id.toLowerCase() === found.agentId;
    if (pattern === undefined || !agentTokenAllowed(request.method, pattern) || !bound) {
        await reply.code(HTTP_FORBIDDEN).send({ error: AGENT_FORBIDDEN, code: ERROR_CODES.AGENT_TOKEN_FORBIDDEN });
        return true;
    }
    request.auth = { kind: 'agent', token: found };
    return true;
}
