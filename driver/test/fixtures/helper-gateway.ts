import { createServer, request as httpRequest } from 'node:http';
import { readBody, send } from './helper-board.js';

/** The token the fake gateway accepts: the shape of a real one. */
export const GATEWAY_TOKEN = `gwt_${'A'.repeat(43)}`;

export interface GatewayCall {
    method: string;
    /** The path after the provider prefix and the connection id, with its query. */
    path: string;
    connectionId: string;
    operation: string | null;
    token: string | null;
    authorization: string | null;
}

export interface FakeGatewayOptions {
    provider: 'jira' | 'linear';
    /** The fake provider's origin: the only place the credential is added. */
    upstream: string;
    providerToken: string;
    grantedScopes: () => string[];
    /** The helper's `REQUIRED_SCOPES`: operation name to scopes. */
    requiredScopes: Record<string, readonly string[]>;
}

const CONNECTION_PATH = /^\/(jira|linear)\/([0-9a-f-]{36})(\/[^?]*)?(\?.*)?$/;

/**
 * The gateway's contract for one provider (docs/gateway-connections.md): a pass-through that adds the provider token, with the
 * refusals the board's routes answer, scripted. Only the provider's own answer reaches the client unchanged.
 */
export function fakeGateway(options: FakeGatewayOptions) {
    const state = {
        calls: [] as GatewayCall[],
        /** Answers 409 INTEGRATION_REQUIRED to the next N requests of any connection. */
        integrationRequired: 0,
        /** The same for the next N requests naming one connection id. */
        refuseConnection: new Map<string, number>(),
        /** Answers 503 LEASE_PENDING (retry-after 1) to the next N requests. */
        pending: 0,
        /** Answers 503 UNAVAILABLE (retry-after 1) to the next N requests whose method is not GET. */
        unavailableWrites: 0,
        /** Answers 401 UNAUTHENTICATED to the next N requests. */
        unauthenticated: 0,
    };
    const refuse = (res: Parameters<typeof send>[0], status: number, code: string, extra: object = {}) =>
        send(res, status, { error: code, code, ...extra }, status === 503 ? { 'retry-after': '1' } : {});
    const server = createServer(async (req, res) => {
        const body = await readBody(req);
        const url = req.url ?? '';
        const match = CONNECTION_PATH.exec(url);
        const header = (name: string) => (typeof req.headers[name] === 'string' ? (req.headers[name] as string) : null);
        state.calls.push({
            method: req.method ?? '',
            path: `${match?.[3] ?? ''}${match?.[4] ?? ''}`,
            connectionId: match?.[2] ?? '',
            operation: header('x-factory-operation'),
            token: header('x-factory-gateway-token'),
            authorization: header('authorization'),
        });
        if (header('x-factory-gateway-token') !== GATEWAY_TOKEN || state.unauthenticated-- > 0) {
            return refuse(res, 401, 'UNAUTHENTICATED');
        }
        if (state.pending-- > 0) return refuse(res, 503, 'LEASE_PENDING');
        if (!match || match[1] !== options.provider) return refuse(res, 400, 'BAD_PATH');
        const connectionId = match[2] as string;
        const refusals = state.refuseConnection.get(connectionId) ?? 0;
        if (refusals > 0) {
            state.refuseConnection.set(connectionId, refusals - 1);
            return refuse(res, 409, 'INTEGRATION_REQUIRED');
        }
        if (state.integrationRequired-- > 0) return refuse(res, 409, 'INTEGRATION_REQUIRED');
        const operation = header('x-factory-operation');
        const required = operation === null ? undefined : options.requiredScopes[operation];
        if (required === undefined) return refuse(res, 400, 'OPERATION_REQUIRED');
        const missing = required.filter((scope) => !options.grantedScopes().includes(scope));
        if (missing.length > 0) return refuse(res, 403, 'INSUFFICIENT_SCOPES', { missingScopes: missing });
        if (req.method !== 'GET' && state.unavailableWrites-- > 0) return refuse(res, 503, 'UNAVAILABLE');
        const upstream = httpRequest(
            new URL(`${match[3] ?? ''}${match[4] ?? ''}`, options.upstream),
            {
                method: req.method,
                headers: {
                    authorization: `Bearer ${options.providerToken}`,
                    accept: 'application/json',
                    ...(body === '' ? {} : { 'content-type': 'application/json' }),
                },
            },
            (answer) => {
                res.writeHead(answer.statusCode ?? 502, answer.headers);
                answer.pipe(res);
                answer.on('aborted', () => res.destroy());
                answer.on('error', () => res.destroy());
            }
        );
        upstream.on('error', () => res.destroy());
        res.on('close', () => upstream.destroy());
        upstream.end(body);
    });
    return { state, server };
}
