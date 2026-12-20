import { ERROR_CODES } from '@factory-ai/core/contract';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { AttemptOfGatewayToken, GatewayAttempt } from '../db/attempt-of-gateway-token.js';
import { errorHandler } from '../error-handler.js';
import { registerRouteSpanHook } from '../otel-scrub.js';
import { bad, leasePending } from '../routes/helpers.js';
import { forwardedRequestHeaders } from './forward-rules.js';
import { gatewayTokenOf } from './gateway-credentials.js';
import { relay, type RelayOptions } from './gateway-proxy.js';
import {
    type GatewayRefusal,
    type GatewayRequest,
    type GatewayRoute,
    type GatewayRouteId,
    type GatewayRouteDeps,
    type GatewayUpstream,
    isRefusal,
} from './gateway-route.js';

const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const UNAVAILABLE_MESSAGE = 'The gateway could not confirm this request. Try again shortly.';

export interface GatewayAppDeps {
    routes: readonly GatewayRoute[];
    attemptOfGatewayToken: AttemptOfGatewayToken;
    routeDeps: GatewayRouteDeps;
    /** Resolves once the schema the gateway reads exists. */
    ready: Promise<unknown>;
    relay: RelayOptions;
    loggerInstance: FastifyBaseLogger;
}

const unavailable = (reply: FastifyReply) =>
    reply
        .code(HTTP_UNAVAILABLE)
        .header('retry-after', '1')
        .send({ error: UNAVAILABLE_MESSAGE, code: ERROR_CODES.UNAVAILABLE });

const CHALLENGE = 'Basic realm="bellows-gateway"';

/** The attempt the request's token names, or null after the refusal has been sent. */
async function authenticate(
    request: FastifyRequest,
    reply: FastifyReply,
    lookup: AttemptOfGatewayToken
): Promise<GatewayAttempt | null> {
    const token = gatewayTokenOf(request.headers);
    if (token === null) {
        reply.header('www-authenticate', CHALLENGE);
        bad(reply, ERROR_CODES.UNAUTHENTICATED, 'A gateway token is required.', HTTP_UNAUTHORIZED);
        return null;
    }
    try {
        const check = await lookup(token);
        if (check.ok) return check;
        if (check.pending) leasePending(reply);
        else {
            reply.header('www-authenticate', CHALLENGE);
            bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Unknown gateway token.', HTTP_UNAUTHORIZED);
        }
    } catch (error) {
        request.log.error({ err: error }, 'the gateway token lookup failed');
        unavailable(reply);
    }
    return null;
}

/** The request as a route sees it: the path after the prefix, the raw query, and credential-free headers. */
function gatewayRequestOf(request: FastifyRequest, routeId: GatewayRouteId, gatewayToken: string): GatewayRequest {
    const prefixLength = routeId.length + 1;
    const raw = request.raw.url ?? '';
    const queryAt = raw.indexOf('?');
    const pathname = queryAt < 0 ? raw : raw.slice(0, queryAt);
    return {
        method: request.method,
        path: pathname.slice(prefixLength),
        query: queryAt < 0 ? '' : raw.slice(queryAt + 1),
        headers: forwardedRequestHeaders(request.headers, routeId),
        gatewayToken,
    };
}

function registerHealth(app: FastifyInstance, ready: Promise<unknown>): void {
    let schema: 'pending' | 'done' | 'failed' = 'pending';
    ready.then(
        () => {
            schema = 'done';
        },
        () => {
            schema = 'failed';
        }
    );
    app.get('/healthz', async () => ({ status: 'ok' }));
    app.get('/readyz', async (_request, reply) => {
        if (schema !== 'done') reply.code(HTTP_UNAVAILABLE);
        return { status: schema === 'done' ? 'ready' : 'unready', schema };
    });
}

/**
 * The gateway: `/healthz`, `/readyz` and every route under `/<id>/...`. Bodies are not parsed, so they stream.
 * Authentication comes before route lookup; a refused request calls nothing upstream.
 */
export async function buildGatewayApp({
    routes,
    attemptOfGatewayToken,
    routeDeps,
    ready,
    relay: relayOptions,
    loggerInstance,
}: GatewayAppDeps): Promise<FastifyInstance> {
    const byId = new Map<string, GatewayRoute>();
    for (const route of routes) {
        if (byId.has(route.id)) throw new Error(`gateway route "${route.id}" is registered twice`);
        byId.set(route.id, route);
    }
    const app = Fastify({ loggerInstance, trustProxy: false });
    app.setErrorHandler(errorHandler);
    registerRouteSpanHook(app);
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    registerHealth(app, ready);
    const handle = async (request: FastifyRequest<{ Params: { route: string } }>, reply: FastifyReply) => {
        const attempt = await authenticate(request, reply, attemptOfGatewayToken);
        if (attempt === null) return reply;
        const route = byId.get(request.params.route);
        if (!route) return bad(reply, ERROR_CODES.NOT_FOUND, 'No such gateway route.', HTTP_NOT_FOUND);
        const token = gatewayTokenOf(request.headers);
        let resolved: GatewayUpstream | GatewayRefusal;
        try {
            resolved = await route.resolve(gatewayRequestOf(request, route.id, token as string), attempt, routeDeps);
        } catch (error) {
            request.log.error({ err: error }, 'a gateway route failed to resolve');
            return unavailable(reply);
        }
        if (isRefusal(resolved)) {
            return reply
                .code(resolved.status)
                .send({ error: resolved.message, code: resolved.code, ...resolved.details });
        }
        return relay(request, reply, resolved, { ...relayOptions, routeId: route.id });
    };
    app.all('/:route', handle);
    app.all('/:route/*', handle);
    return app;
}
