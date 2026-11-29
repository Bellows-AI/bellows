import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply } from 'fastify';
import { bad } from '../helpers.js';
import { HTTP_CONFLICT, HTTP_FORBIDDEN, batchesDisabled, notFoundJob } from './job-limits.js';

/**
 * The shared refusal renderers of the job routes' person writes — "what the store's refusal
 * reason answers, status code and envelope included" — split out of `job-field-validation.ts`
 * for that file's line budget. They render; they validate nothing.
 */

export type FollowUpRefusal =
    | 'missing'
    | 'not_finished'
    | 'task_done'
    | 'task_archived'
    | 'forbidden'
    | 'batches_disabled';
export type RetryRefusal = FollowUpRefusal;

/** The refusals follow-up and retry share; only the verb in the forbidden message differs. */
function finishedTaskRefusal(reply: FastifyReply, reason: FollowUpRefusal, verb: string) {
    switch (reason) {
        case 'missing':
            return notFoundJob(reply);
        case 'not_finished':
            return reply.code(HTTP_CONFLICT).send({ error: 'Task is not finished', code: ERROR_CODES.NOT_FINISHED });
        case 'task_done':
            return reply.code(HTTP_CONFLICT).send({ error: 'Task is done', code: ERROR_CODES.TASK_DONE });
        case 'task_archived':
            return reply.code(HTTP_CONFLICT).send({
                error: 'Task is archived — unarchive it first',
                code: ERROR_CODES.TASK_ARCHIVED,
            });
        case 'batches_disabled':
            return batchesDisabled(reply);
        case 'forbidden':
            return bad(
                reply,
                ERROR_CODES.FORBIDDEN,
                `Only the account that queued the task or an organization admin can ${verb}`,
                HTTP_FORBIDDEN
            );
    }
}

export const followUpRefusal = (reply: FastifyReply, reason: FollowUpRefusal) =>
    finishedTaskRefusal(reply, reason, 'follow it up');

export const retryRefusal = (reply: FastifyReply, reason: RetryRefusal) =>
    finishedTaskRefusal(reply, reason, 'retry it');

/** The refusal answers both wait-control verbs share; the ok paths differ per route. */
export type WaitControlRefusal = 'missing' | 'forbidden' | 'no_wait';

export function waitControlRefusal(reply: FastifyReply, reason: WaitControlRefusal) {
    switch (reason) {
        case 'missing':
            return notFoundJob(reply);
        case 'forbidden':
            return reply.code(HTTP_FORBIDDEN).send({
                error: 'Only the account that queued the task or an organization admin can control its wait',
                code: ERROR_CODES.FORBIDDEN,
            });
        case 'no_wait':
            return reply
                .code(HTTP_CONFLICT)
                .send({ error: 'The task has no open wait', code: ERROR_CODES.NO_OPEN_WAIT });
    }
}
