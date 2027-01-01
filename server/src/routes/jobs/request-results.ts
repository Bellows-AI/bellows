import { ERROR_CODES, RESULT_DATA_NOTICE } from '@factory-ai/core/contract';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { guard } from '../../error-handler.js';
import { ResultRefusedError } from '../../db/request-result-store.js';
import type { JobResultStore } from '../../db/jobs/job-store-results.js';
import type { JobReadStore } from '../../db/jobs/job-store-reads.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad, body } from '../helpers.js';
import { UUID } from '../../identifiers.js';
import { lastWordsOf } from '../../mcp/tools/run-state.js';
import { callerClaimOf } from './job-handlers-follow-up.js';
import { storeFor } from './job-context.js';
import { refuseOutsideSubtree, resolveLeasedRoute } from '../route-guards.js';
import { leaseLost, notFoundJob } from './job-limits.js';

/**
 * A request's typed result (205, docs/request-results.md): the two doors that submit it. `POST /api/results` is a task's own,
 * under the claim its token was minted for (held by the writing transaction); `POST /api/jobs/:id/result` is the runner's,
 * under its lease, through the driver. Both take `{ schema, payload }` and use one store, so one payload is judged one way.
 * `GET /api/requests/:id/result` reads one request's answer: `pending`, or the final row, whatever came after the request.
 */

const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_UNPROCESSABLE = 422;
const HTTP_LOCKED = 423;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_UNAVAILABLE = 503;
const HTTP_NOT_FOUND = 404;
const SUBMIT_FORBIDDEN_MESSAGE = 'Only a running task submits a result.';

/** The shape of a submission's body: `{ schema, payload }`, or the message of what is wrong. */
function parseSubmission(fields: Record<string, unknown>): { schema: string; payload: unknown } | string {
    const { schema, payload } = fields;
    if (typeof schema !== 'string' || schema === '') return 'schema must be a result schema name';
    if (payload === undefined) return 'payload is required';
    return { schema, payload };
}

/** The refusal of a submission the request itself got wrong; nothing was written. */
function refuseSubmission(reply: FastifyReply, refusal: ResultRefusedError, leased: boolean) {
    switch (refusal.reason) {
        case 'too-large':
            return bad(reply, ERROR_CODES.RESULT_TOO_LARGE, refusal.message, HTTP_PAYLOAD_TOO_LARGE);
        case 'artifact-unreadable':
            return bad(reply, ERROR_CODES.ARTIFACT_VERSION_NOT_AUTHORIZED, refusal.message, HTTP_FORBIDDEN);
        case 'producer-gone':
        case 'replay':
            // A runner tells this from a refused credential by the code; a task by the plain refusal.
            return leased
                ? bad(reply, ERROR_CODES.RESULT_NOT_SUBMITTABLE, SUBMIT_FORBIDDEN_MESSAGE, HTTP_UNPROCESSABLE)
                : bad(reply, ERROR_CODES.FORBIDDEN, SUBMIT_FORBIDDEN_MESSAGE, HTTP_FORBIDDEN);
        default:
            return bad(reply, ERROR_CODES.BAD_RESULT, refusal.message, HTTP_BAD_REQUEST);
    }
}

/** `POST /api/results`: a task submits its own result. A person has no run to submit from and is refused. */
async function handleSubmit(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const store = await storeFor<'submitResult'>(orgs, request);
    if (!store) return bad(reply, ERROR_CODES.JOBS_UNAVAILABLE, 'No job board for this organization', HTTP_UNAVAILABLE);
    const claim = callerClaimOf(request);
    if (!claim) return bad(reply, ERROR_CODES.FORBIDDEN, SUBMIT_FORBIDDEN_MESSAGE, HTTP_FORBIDDEN);
    const parsed = parseSubmission(body(request.body));
    if (typeof parsed === 'string') return bad(reply, ERROR_CODES.BAD_RESULT, parsed);
    const submitted = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'result submission failed'),
        async () => {
            try {
                return await store.submitResult({ ...parsed, claim });
            } catch (e) {
                if (e instanceof ResultRefusedError) return e;
                throw e;
            }
        }
    );
    if (!submitted.ok) return reply;
    if (submitted.value instanceof ResultRefusedError) return refuseSubmission(reply, submitted.value, false);
    return reply.code(HTTP_CREATED).send(submitted.value);
}

/**
 * `POST /api/jobs/:id/result`: the runner of job `id` submits under its lease. A stale lease is 409, a recorded stop 423, an
 * unknown job 404; each refusal carries a code of this route, so the driver tells the board's from a refused credential.
 */
async function handleLeasedSubmit(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveLeasedRoute<keyof JobResultStore>(orgs, request, reply);
    if (!route) return reply;
    const parsed = parseSubmission(route.fields);
    if (typeof parsed === 'string') return bad(reply, ERROR_CODES.BAD_RESULT, parsed);
    const submitted = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'result submission under a lease failed'),
        async () => {
            try {
                return await route.store.submitResultLeased(route.id, route.leaseToken, parsed);
            } catch (e) {
                if (e instanceof ResultRefusedError) return e;
                throw e;
            }
        }
    );
    if (!submitted.ok) return reply;
    const { value } = submitted;
    if (value instanceof ResultRefusedError) return refuseSubmission(reply, value, true);
    if (value.result === 'stopping') {
        return bad(
            reply,
            ERROR_CODES.RESULT_SUBMIT_STOPPING,
            'This run is being stopped. Nothing was submitted.',
            HTTP_LOCKED
        );
    }
    if (value.result !== 'ok') return value.result === 'missing' ? notFoundJob(reply) : leaseLost(reply);
    return reply.code(HTTP_CREATED).send(value.submitted);
}

/**
 * `GET /api/requests/:id/result`: a person of the organization reads any request's result; a task one in its own thread or
 * below (`refuseOutsideSubtree`, judged before the read). An id that is a run but not a request's first run is a 404 that
 * names the request's id; a read that fails is the retryable 503, never `pending`. The payload is data written by an agent.
 */
async function handleRead(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const store = await storeFor<'requestResult' | keyof JobReadStore>(orgs, request);
    if (!store) return bad(reply, ERROR_CODES.JOBS_UNAVAILABLE, 'No job board for this organization', HTTP_UNAVAILABLE);
    const { id } = request.params as { id: string };
    const requestId = id.toLowerCase();
    if (!UUID.test(requestId)) return bad(reply, ERROR_CODES.REQUEST_NOT_FOUND, 'No such request', HTTP_NOT_FOUND);
    if (await refuseOutsideSubtree(store, request, reply, { id: requestId })) return reply;
    const read = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'request result read failed'),
        () => store.requestResult(requestId)
    );
    if (!read.ok) return reply;
    if (read.value.result === 'missing') {
        return bad(reply, ERROR_CODES.REQUEST_NOT_FOUND, 'No such request', HTTP_NOT_FOUND);
    }
    if (read.value.result === 'not-first') {
        return reply.code(HTTP_NOT_FOUND).send({
            error: `${requestId} is a run of the request ${read.value.requestId}, not a request: read the result of ${read.value.requestId}.`,
            code: ERROR_CODES.REQUEST_NOT_FOUND,
            requestId: read.value.requestId,
        });
    }
    // What get_task_result shows of the run that ended the request: its whole final message, not the list's cut of it.
    const { answer, finalMessage } = read.value;
    const summary = lastWordsOf({ summary: answer.summary, finalMessage });
    return reply.send({ ...answer, summary, notice: RESULT_DATA_NOTICE });
}

export function requestResultRoutes({ orgs }: { orgs: OrgRegistry }): FastifyPluginAsync {
    return async (app) => {
        app.get('/api/requests/:id/result', (request, reply) => handleRead(orgs, request, reply));
        app.post('/api/results', (request, reply) => handleSubmit(orgs, request, reply));
        app.post('/api/jobs/:id/result', (request, reply) => handleLeasedSubmit(orgs, request, reply));
    };
}
