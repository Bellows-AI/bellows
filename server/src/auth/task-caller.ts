import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AttemptOfGatewayToken } from '../db/attempt-of-gateway-token.js';
import { boardAccessOf } from '../db/board-access.js';
import { GATEWAY_TOKEN_PATTERN, GATEWAY_TOKEN_PREFIX } from '../db/gateway-token.js';
import { setAuthInfo } from '../mcp/auth-info.js';
import { withCaller } from '../mcp/server.js';
import type { AuthStore, Caller } from './store.js';

/** What a task bearer resolves to: the principal, or why not. `pending` is a lease mid-takeover (503), never a refusal. */
export type TaskCallerCheck =
    | { ok: true; caller: Caller }
    | { ok: false; reason: 'unknown' | 'pending' }
    | { ok: false; reason: 'forbidden'; message: string; code: string };
export type TaskCallerOf = (token: string) => Promise<TaskCallerCheck>;

/** The scopes a task principal holds: read and write, never more (route-class.ts); a replay only reads. */
const TASK_SCOPES = ['factory:read', 'factory:write'] as const;
const REPLAY_SCOPES = ['factory:read'] as const;

/**
 * A coordinator's or a repository task's gwt_ as its execution user in its organization. The attempt lookup already requires the
 * current claim, a running job, no stop request, a live lease and a member execution user; `boardAccessOf` then refuses
 * a saved agent's thread, a subtask and a review. The delegation setting rides on the principal: the calls it covers judge it.
 */
export function createTaskCallerOf(deps: {
    attemptOf: AttemptOfGatewayToken;
    store: Pick<AuthStore, 'memberCaller'>;
}): TaskCallerOf {
    return async (token) => {
        const attempt = await deps.attemptOf(token);
        if (!attempt.ok) return { ok: false, reason: attempt.pending ? 'pending' : 'unknown' };
        const access = boardAccessOf(attempt);
        if (!access.ok) return { ok: false, reason: 'forbidden', message: access.message, code: access.code };
        if (attempt.executionUserId === null) return { ok: false, reason: 'unknown' };
        const member = await deps.store.memberCaller(attempt.orgId, attempt.executionUserId);
        if (!member) return { ok: false, reason: 'unknown' };
        return {
            ok: true,
            caller: {
                ...member,
                scopes: access.readOnly ? REPLAY_SCOPES : TASK_SCOPES,
                task: {
                    jobId: attempt.jobId,
                    rootJobId: attempt.rootJobId,
                    claimSeq: attempt.claimSeq,
                    kind: access.role,
                    delegation: attempt.delegation,
                },
            },
        };
    };
}

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_UNAVAILABLE = 503;
const UNCHECKED_MESSAGE = 'This task token could not be checked. Retry shortly.';
const LEASE_PENDING_MESSAGE = "This task's lease is moving to a new attempt. Retry shortly.";
const BEARER = /^Bearer\s+/i;

const SCHEME = /^(?:Bearer|token)\s+/i;

/** Whether any header carries a gateway token, bare or behind its scheme. */
export const presentsTaskToken = (headers: FastifyRequest['headers']): boolean =>
    Object.values(headers)
        .flat()
        .some((value) => value !== undefined && GATEWAY_TOKEN_PATTERN.test(value.replace(SCHEME, '').trim()));

/** A gateway token presented to any other route of the board. */
export async function refuseTaskToken(reply: FastifyReply): Promise<void> {
    await reply
        .code(HTTP_UNAUTHORIZED)
        .send({ error: 'A task token opens only the MCP endpoint', code: ERROR_CODES.UNAUTHENTICATED });
}

/**
 * The MCP gate's step for a `gwt_` bearer; false when the request carries none. Otherwise binds the principal to the
 * request or sends the refusal, and answers true: `pending` is a 503 the client retries, `forbidden` a 403, anything
 * else a 401. A lookup that throws proves nothing about the run, whatever it threw, so it is a 503 too.
 */
export async function enforceTaskBearer(
    taskCallerOf: TaskCallerOf | undefined,
    request: FastifyRequest,
    reply: FastifyReply
): Promise<boolean> {
    const header = request.headers.authorization;
    const token = header && BEARER.test(header) ? header.replace(BEARER, '').trim() : '';
    if (!token.startsWith(GATEWAY_TOKEN_PREFIX)) return false;
    let check: TaskCallerCheck;
    try {
        check = taskCallerOf ? await taskCallerOf(token) : { ok: false, reason: 'unknown' };
    } catch (error) {
        request.log.error({ err: error }, 'a task token could not be checked');
        await reply
            .code(HTTP_UNAVAILABLE)
            .header('retry-after', '1')
            .send({ error: UNCHECKED_MESSAGE, code: ERROR_CODES.UNAVAILABLE, retryable: true });
        return true;
    }
    if (check.ok) {
        request.auth = { kind: 'user', caller: check.caller };
        setAuthInfo(
            request,
            withCaller(
                { token, clientId: 'bellows-task', scopes: [...(check.caller.scopes as readonly string[])] },
                check.caller
            )
        );
    } else if (check.reason === 'pending') {
        await reply
            .code(HTTP_UNAVAILABLE)
            .header('retry-after', '1')
            .send({ error: LEASE_PENDING_MESSAGE, code: ERROR_CODES.LEASE_PENDING, retryable: true });
    } else if (check.reason === 'forbidden') {
        await reply.code(HTTP_FORBIDDEN).send({ error: check.message, code: check.code });
    } else {
        await reply.code(HTTP_UNAUTHORIZED).send({ error: 'Invalid task token', code: ERROR_CODES.UNAUTHENTICATED });
    }
    return true;
}
