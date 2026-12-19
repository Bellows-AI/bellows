import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AttemptOfGatewayToken } from '../db/attempt-of-gateway-token.js';
import { GATEWAY_TOKEN_PREFIX } from '../db/gateway-token.js';
import { setAuthInfo } from '../mcp/auth-info.js';
import { withCaller } from '../mcp/server.js';
import type { AuthStore, Caller } from './store.js';

/** What a task bearer resolves to: the principal, or why not. `pending` is a lease mid-takeover (503), never a refusal. */
export type TaskCallerCheck =
    | { ok: true; caller: Caller }
    | { ok: false; reason: 'unknown' | 'repo-bound' | 'pending' };
export type TaskCallerOf = (token: string) => Promise<TaskCallerCheck>;

/** The scopes a task principal holds: read and write, never more (route-class.ts). */
export const TASK_SCOPES = ['factory:read', 'factory:write'] as const;

/**
 * A repository-free attempt's gwt_ as its execution user in its organization. The attempt lookup already requires the
 * current claim, a running job, no stop request, a live lease and a member execution user; a thread with a repository
 * is refused here so a repo-bound task never drives other tasks.
 */
export function createTaskCallerOf(deps: {
    attemptOf: AttemptOfGatewayToken;
    store: Pick<AuthStore, 'memberCaller'>;
}): TaskCallerOf {
    return async (token) => {
        const attempt = await deps.attemptOf(token);
        if (!attempt.ok) return { ok: false, reason: attempt.pending ? 'pending' : 'unknown' };
        if (attempt.rootRepo !== null) return { ok: false, reason: 'repo-bound' };
        if (attempt.executionUserId === null) return { ok: false, reason: 'unknown' };
        const member = await deps.store.memberCaller(attempt.orgId, attempt.executionUserId);
        if (!member) return { ok: false, reason: 'unknown' };
        return {
            ok: true,
            caller: { ...member, scopes: TASK_SCOPES, task: { jobId: attempt.jobId, rootJobId: attempt.rootJobId } },
        };
    };
}

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_UNAVAILABLE = 503;
const LEASE_PENDING_MESSAGE = "This task's lease is moving to a new attempt. Retry shortly.";
const BEARER = /^Bearer\s+/i;

/**
 * The MCP gate's step for a `gwt_` bearer; false when the request carries none. Otherwise binds the principal to the
 * request or sends the refusal, and answers true: `pending` is a 503 the client retries, `repo-bound` a 403, anything
 * else a 401. A lookup that throws reaches the hook's `guard` as a 503.
 */
export async function enforceTaskBearer(
    taskCallerOf: TaskCallerOf | undefined,
    request: FastifyRequest,
    reply: FastifyReply
): Promise<boolean> {
    const header = request.headers.authorization;
    const token = header && BEARER.test(header) ? header.replace(BEARER, '').trim() : '';
    if (!token.startsWith(GATEWAY_TOKEN_PREFIX)) return false;
    const check = taskCallerOf ? await taskCallerOf(token) : ({ ok: false, reason: 'unknown' } as const);
    if (check.ok) {
        request.auth = { kind: 'user', caller: check.caller };
        setAuthInfo(request, withCaller({ token, clientId: 'bellows-task', scopes: [...TASK_SCOPES] }, check.caller));
    } else if (check.reason === 'pending') {
        await reply
            .code(HTTP_UNAVAILABLE)
            .header('retry-after', '1')
            .send({ error: LEASE_PENDING_MESSAGE, code: ERROR_CODES.LEASE_PENDING, retryable: true });
    } else {
        const forbidden = check.reason === 'repo-bound';
        await reply.code(forbidden ? HTTP_FORBIDDEN : HTTP_UNAUTHORIZED).send({
            error: forbidden ? 'Only a repository-free task may call the board' : 'Invalid task token',
            code: forbidden ? ERROR_CODES.FORBIDDEN : ERROR_CODES.UNAUTHENTICATED,
        });
    }
    return true;
}
