import {
    ERROR_CODES,
    TASK_WAIT_ALL,
    TASK_WAIT_DEFAULT_SECONDS,
    TASK_WAIT_MAX_REQUESTS,
    TASK_WAIT_MAX_SECONDS,
    TASK_WAIT_MIN_SECONDS,
    TASK_WAIT_MODES,
    type TaskWaitMode,
} from '@factory-ai/core/contract';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../../auth/plugin.js';
import { guard } from '../../error-handler.js';
import type { JobWaitStore } from '../../db/jobs/job-store-waits.js';
import { WaitRefusedError } from '../../db/task-wait-store.js';
import { UUID } from '../../identifiers.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad, body } from '../helpers.js';
import { callerClaimOf } from './job-handlers-follow-up.js';
import { storeFor } from './job-context.js';
import { HTTP_FORBIDDEN, noBoard } from './job-limits.js';

/**
 * `POST /api/waits` (210, docs/orchestration.md): a running coordinator says "start me again when these requests are
 * answered, when one is, or at this time". Under the claim its token was minted for, held by the writing transaction.
 * An answer already there is returned at once and nothing is stored (200); otherwise the wait is stored (201) and the
 * caller ends its turn.
 */

const HTTP_CREATED = 201;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const WAIT_CALLER_MESSAGE = 'Only a running coordinator waits for its requests.';

interface WaitFields {
    requestIds: string[];
    mode: TaskWaitMode;
    timeoutSeconds: number;
}

/** The body's fields, each well-formed, or the message of what is wrong. */
function parseWait(fields: Record<string, unknown>): WaitFields | string {
    const { requestIds, mode = TASK_WAIT_ALL, timeoutSeconds = TASK_WAIT_DEFAULT_SECONDS } = fields;
    if (!Array.isArray(requestIds) || requestIds.length < 1 || requestIds.length > TASK_WAIT_MAX_REQUESTS) {
        return `requestIds must list 1 to ${TASK_WAIT_MAX_REQUESTS} request ids`;
    }
    const ids = requestIds.map((id) => (typeof id === 'string' ? id.toLowerCase() : ''));
    if (!ids.every((id) => UUID.test(id))) return 'requestIds must be request ids';
    if (new Set(ids).size !== ids.length) return 'requestIds must be different';
    if (!TASK_WAIT_MODES.some((m) => m === mode)) return `mode must be ${TASK_WAIT_MODES.join(' or ')}`;
    if (
        typeof timeoutSeconds !== 'number' ||
        !Number.isInteger(timeoutSeconds) ||
        timeoutSeconds < TASK_WAIT_MIN_SECONDS ||
        timeoutSeconds > TASK_WAIT_MAX_SECONDS
    ) {
        return `timeoutSeconds must be a whole number from ${TASK_WAIT_MIN_SECONDS} to ${TASK_WAIT_MAX_SECONDS}`;
    }
    return { requestIds: ids, mode: mode as TaskWaitMode, timeoutSeconds };
}

/** The refusal of a registration the request itself got wrong; nothing was written. */
function refuse(reply: FastifyReply, refusal: WaitRefusedError) {
    switch (refusal.reason) {
        case 'unknown':
            return bad(reply, ERROR_CODES.REQUEST_NOT_FOUND, refusal.message, HTTP_NOT_FOUND);
        case 'not-first':
            return reply.code(HTTP_CONFLICT).send({
                error: refusal.message,
                code: ERROR_CODES.WAIT_REQUEST_NOT_FIRST,
                requestId: refusal.requestId,
            });
        case 'subtask':
            return bad(reply, ERROR_CODES.WAIT_REQUEST_SUBTASK, refusal.message, HTTP_CONFLICT);
        default:
            return bad(reply, ERROR_CODES.FORBIDDEN, refusal.message, HTTP_FORBIDDEN);
    }
}

async function handleRegister(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const store = await storeFor<keyof JobWaitStore>(orgs, request);
    if (!store) return noBoard(reply);
    const claim = callerClaimOf(request);
    // Only a coordinator parks on a wait: a repository task's requests are subtasks, which it waits for within its run.
    if (!claim || callerOf(request)?.task?.kind !== 'coordinator') {
        return bad(reply, ERROR_CODES.FORBIDDEN, WAIT_CALLER_MESSAGE, HTTP_FORBIDDEN);
    }
    const parsed = parseWait(body(request.body));
    if (typeof parsed === 'string') return bad(reply, ERROR_CODES.BAD_WAIT, parsed);
    const registered = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'wait registration failed'),
        async () => {
            try {
                return await store.registerWait({ ...parsed, claim });
            } catch (e) {
                if (e instanceof WaitRefusedError) return e;
                throw e;
            }
        }
    );
    if (!registered.ok) return reply;
    const { value } = registered;
    if (value instanceof WaitRefusedError) return refuse(reply, value);
    const answered = value.answers.filter((a) => a.answered).length;
    const shape = { mode: parsed.mode, answered, expected: value.answers.length, answers: value.answers };
    if (value.result === 'satisfied') return reply.send({ result: 'satisfied', ...shape });
    return reply
        .code(HTTP_CREATED)
        .send({ result: 'waiting', waitId: value.waitId, deadlineAt: value.deadlineAt, ...shape });
}

export function taskWaitRoutes({ orgs }: { orgs: OrgRegistry }): FastifyPluginAsync {
    return async (app) => {
        app.post('/api/waits', (request, reply) => handleRegister(orgs, request, reply));
    };
}
