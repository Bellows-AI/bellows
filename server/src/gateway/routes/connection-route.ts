import { ERROR_CODES } from '@factory-ai/core/contract';
import type { IntegrationOutcome } from '@factory-ai/core/integrations';
import type { GatewayAttempt } from '../../db/attempt-of-gateway-token.js';
import { contextOfExecution } from '../../integrations/trusted-context.js';
import type {
    GatewayRefusal,
    GatewayRequest,
    GatewayRoute,
    GatewayRouteId,
    GatewayUpstream,
} from '../gateway-route.js';
import { OPERATION_HEADER } from '../forward-rules.js';

/** The request names the operation it performs; the route checks the grant's scopes for it (docs/gateway-connections.md). */
export const CONNECTION_ERROR = {
    badPath: ERROR_CODES.BAD_PATH,
    operationRequired: 'OPERATION_REQUIRED',
    insufficientScopes: 'INSUFFICIENT_SCOPES',
} as const;
/** The one absolute bound on resolving a credential, refresh included. */
export const RESOLVE_DEADLINE_MS = 20_000;

const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const CONNECTION_PATH = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/.*)$/i;
const PATH_REFUSED = 'The path is not allowed.';
const OPERATION_REQUIRED = 'The request must name a known operation in x-factory-operation.';
const ATTEMPT_REFUSED =
    'This attempt may not use this connection: it is no longer running, or its task is no longer authorized. Do not retry.';
const READ_ONLY_REFUSED = 'A read-only run uses no connection. Do not retry.';
const REPLAY_REFUSED = 'A replay uses no connection. Do not retry.';
const NOT_PERMITTED = 'This connection may not be used by this task. Do not retry.';
const REQUIRED = 'This task needs this connection connected or reconnected by its owner. Do not retry.';

export interface ConnectionRouteSpec {
    id: Extract<GatewayRouteId, 'jira' | 'linear'>;
    /** The scopes each operation name needs. */
    scopes: ReadonlyMap<string, readonly string[]>;
    /** The upstream URL of a request for the bound resource, or null when the request is outside the connection. */
    upstream(apiBase: string, resource: string, request: { method: string; path: string; query: string }): URL | null;
}

const refusal = (status: number, code: string, message: string, details?: Record<string, unknown>): GatewayRefusal => ({
    refused: true,
    status,
    code,
    message,
    ...(details ? { details } : {}),
});

/** A confirmed verdict as a refusal; anything else is no verdict and throws, which the pipeline answers 503. */
function refusalOf(outcome: IntegrationOutcome): GatewayRefusal {
    if (outcome.outcome === 'integration_required') {
        return refusal(HTTP_CONFLICT, ERROR_CODES.INTEGRATION_REQUIRED, REQUIRED);
    }
    if (outcome.outcome === 'forbidden') {
        return refusal(HTTP_FORBIDDEN, ERROR_CODES.CONNECTION_NOT_AUTHORIZED, NOT_PERMITTED);
    }
    throw new Error('connection credential unavailable');
}

interface Named {
    connectionId: string;
    rest: string;
    required: readonly string[];
}

/** The connection id, the provider path and the operation's scopes the request names, or the refusal. */
function namedBy(spec: ConnectionRouteSpec, request: GatewayRequest): Named | GatewayRefusal {
    const parsed = CONNECTION_PATH.exec(request.path);
    if (!parsed) return refusal(HTTP_BAD_REQUEST, CONNECTION_ERROR.badPath, PATH_REFUSED);
    const operation = request.headers[OPERATION_HEADER];
    const required = operation === undefined ? undefined : spec.scopes.get(operation);
    if (required === undefined) {
        return refusal(HTTP_BAD_REQUEST, CONNECTION_ERROR.operationRequired, OPERATION_REQUIRED);
    }
    return { connectionId: parsed[1] as string, rest: parsed[2] as string, required };
}

/** An attempt that may use no connection: a replay, a read-only run, a reviewer, or one with no execution user; else null. */
function barredAttempt(attempt: GatewayAttempt): GatewayRefusal | null {
    if (attempt.isReplay) return refusal(HTTP_FORBIDDEN, ERROR_CODES.CONNECTION_NOT_AUTHORIZED, REPLAY_REFUSED);
    // Reads too: the operation name is the client's own header, so a read cannot be told from a write.
    if (attempt.readOnlyRun) return refusal(HTTP_FORBIDDEN, ERROR_CODES.CONNECTION_NOT_AUTHORIZED, READ_ONLY_REFUSED);
    // A reviewer never uses a managed connection (the broker's lease check excluded review rows too).
    if (attempt.review || attempt.executionUserId === null) {
        return refusal(HTTP_FORBIDDEN, ERROR_CODES.CONNECTION_NOT_AUTHORIZED, ATTEMPT_REFUSED);
    }
    return null;
}

/** The scopes of `required` the credential lacks, as the refusal that names them; null when it holds them all. */
function scopeRefusal(required: readonly string[], held: readonly string[]): GatewayRefusal | null {
    const missing = required.filter((scope) => !held.includes(scope));
    if (missing.length === 0) return null;
    return refusal(
        HTTP_FORBIDDEN,
        CONNECTION_ERROR.insufficientScopes,
        `The connection lacks ${missing.join(', ')}; ask the user to allow it.`,
        { missingScopes: missing }
    );
}

/** Only a received 401 or 403 is the provider refusing the token; the relay never calls this on a timeout or a 5xx. */
function rejectionHook(markRejected: (() => Promise<void>) | undefined): Pick<GatewayUpstream, 'onStatus'> {
    if (!markRejected) return {};
    return {
        onStatus: async (status) => {
            if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) await markRejected();
        },
    };
}

/**
 * `/<id>/<connectionId><path>`: the attempt's thread root must be bound to the connection (the broker's resolver), the
 * token is refreshed when near expiry and goes only into the upstream request's authorization header.
 */
export function connectionRoute(spec: ConnectionRouteSpec): GatewayRoute {
    return {
        id: spec.id,
        async resolve(request, attempt, deps) {
            const named = namedBy(spec, request);
            if ('refused' in named) return named;
            const barred = barredAttempt(attempt);
            if (barred) return barred;
            const context = contextOfExecution({
                orgId: attempt.orgId,
                executionUserId: attempt.executionUserId!,
                jobId: attempt.jobId,
                attempt: attempt.claimSeq,
            });
            const resolved = await deps.integrations
                .resolverOf(attempt.orgId)
                .resolveCredential(
                    context,
                    { rootJobId: attempt.rootJobId, connectionId: named.connectionId },
                    { signal: AbortSignal.timeout(RESOLVE_DEADLINE_MS) }
                );
            if (!resolved.ok) return refusalOf(resolved.outcome);
            const { credential, resource } = resolved;
            const lacking = scopeRefusal(named.required, credential.authority.scopes);
            if (lacking) return lacking;
            if (resource === null) return refusal(HTTP_FORBIDDEN, ERROR_CODES.CONNECTION_NOT_AUTHORIZED, NOT_PERMITTED);
            const apiBase = deps.integrations.apiBaseOf(spec.id, resource);
            if (apiBase === null) {
                deps.log.warn({ provider: spec.id }, 'the gateway holds no API base for this provider');
                throw new Error('provider not configured');
            }
            const url = spec.upstream(apiBase, resource, {
                method: request.method,
                path: named.rest,
                query: request.query,
            });
            if (url === null) return refusal(HTTP_BAD_REQUEST, CONNECTION_ERROR.badPath, PATH_REFUSED);
            return {
                url,
                headers: { authorization: `${resolved.scheme ?? 'Bearer'} ${credential.accessToken}` },
                ...rejectionHook(resolved.markRejected),
            };
        },
    };
}
