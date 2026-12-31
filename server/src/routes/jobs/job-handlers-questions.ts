import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../../auth/plugin.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad, body } from '../helpers.js';
import { guard } from '../../error-handler.js';
import { validateAnswerBody, validateQuestionBody } from './job-field-validation-questions.js';
import {
    HTTP_CONFLICT,
    HTTP_CREATED,
    HTTP_OK,
    HTTP_TOO_MANY_REQUESTS,
    QUESTION_ID,
    leaseLost,
    notFoundJob,
} from './job-limits.js';
import { refuseOutsideSubtree, resolveLeasedRoute, resolveJobRoute } from '../route-guards.js';
import { callerClaimOf } from './job-handlers-follow-up.js';
import type { JobQuestionStore } from '../../db/jobs/job-store-questions.js';

/**
 * The agent's questions (050). The question text and the answers are member content:
 * nothing here logs them — the failure logs below carry the error alone.
 */

// The driver reports a question the agent asked: lease-fenced like every worker write, and a 409
// from it is not a kill order (the artifact rule) — the question is retention for the member.
export async function handleQuestion(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveLeasedRoute<keyof JobQuestionStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id, fields, leaseToken } = route;
    const parsed = validateQuestionBody(fields);
    if (!parsed.ok) return bad(reply, parsed.code, parsed.message);

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job question report failed'),
        () => store.askQuestion(id, leaseToken, parsed.value)
    );
    if (!result.ok) return reply;
    const outcome = result.value;
    if (outcome.result === 'missing') return notFoundJob(reply);
    if (outcome.result === 'lost') return leaseLost(reply);
    if (!('question' in outcome)) {
        return reply
            .code(HTTP_TOO_MANY_REQUESTS)
            .send({ error: 'This attempt has asked its question limit', code: ERROR_CODES.QUESTION_LIMIT });
    }
    return reply.code(outcome.result === 'created' ? HTTP_CREATED : HTTP_OK).send(outcome.question);
}

// An answer. Any authenticated member of the task's org may answer — the same rule as Stop, the actor off the
// session, never the body. A running task answers too, for the tasks and subtasks below it and for no other, judged
// before anything of the question is read, as a follow-up is (`refuseOutsideSubtree`, answer, never itself); the
// answer then records the task's run and no person, though the task runs as one. The store's one conditional update
// is what makes a retried or concurrent answer land once; the loser is told what the winner left.
export async function handleAnswer(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobQuestionStore | 'relationToTask'>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;
    if (await refuseOutsideSubtree(store, request, reply, { id, to: 'steer', delegation: true })) return reply;

    const { questionId } = request.params as { questionId: string };
    if (!QUESTION_ID.test(questionId)) return notFoundJob(reply);
    const parsed = validateAnswerBody(body(request.body));
    if (!parsed.ok) return bad(reply, parsed.code, parsed.message);

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job question answer failed'),
        // A task answers as its claim, and no person: the user it runs as is not the one who answered.
        () =>
            store.answerQuestion(
                id,
                questionId,
                parsed.value,
                callerClaimOf(request) ?? callerOf(request)?.user.id ?? null
            )
    );
    if (!result.ok) return reply;
    const outcome = result.value;
    if (outcome.result === 'unknown') return notFoundJob(reply);
    if (outcome.result === 'invalid') return bad(reply, ERROR_CODES.INVALID_ANSWER, outcome.message);
    if (outcome.result === 'ok') return reply.code(HTTP_OK).send(outcome.question);
    if (outcome.reason === 'answered') {
        return reply.code(HTTP_CONFLICT).send({
            error: 'Question already answered',
            code: ERROR_CODES.QUESTION_ANSWERED,
            answers: outcome.question.answers,
            answeredBy: outcome.question.answeredBy,
            answeredByTask: outcome.question.answeredByTask,
        });
    }
    if (outcome.reason === 'expired') {
        return reply.code(HTTP_CONFLICT).send({ error: 'Question expired', code: ERROR_CODES.QUESTION_EXPIRED });
    }
    return reply
        .code(HTTP_CONFLICT)
        .send({ error: 'The run that asked is no longer waiting', code: ERROR_CODES.QUESTION_CLOSED });
}
