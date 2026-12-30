import { ADMIN_ROLE, ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../../auth/plugin.js';
import type { TaskClaim } from '../../db/jobs/caller-claim.js';
import type { JobActionStore } from '../../db/jobs/job-store-action-types.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad, body } from '../helpers.js';
import { refuseOutsideSubtree, resolveJobRoute } from '../route-guards.js';
import { validateCommandField, validateModelField } from './job-field-validation.js';
import { validateExpectResultField } from './job-result-field.js';
import { guardKeyed, idempotencyOf, sendQueued } from './job-idempotency.js';
import { followUpRefusal } from './job-refusals.js';
import { taskRefsOf } from './job-task-refs.js';

/**
 * The role is the route's question, the org scoping the store's: an org admin may follow up, retry and control the wait
 * of a thread another member owns. A request with no caller is never an admin.
 */
export const adminOf = (request: FastifyRequest): boolean => callerOf(request)?.role === ADMIN_ROLE;

/** The claim a task principal's write must still hold when it commits; undefined for every other caller. */
export function callerClaimOf(request: FastifyRequest): TaskClaim | undefined {
    const task = callerOf(request)?.task;
    return task && { jobId: task.jobId, claimSeq: task.claimSeq };
}

// A person's action on a finished task: queue an adjustment as a continuation of the run it just
// did. The store decides every refusal atomically with the insert, so a follow-up can never land
// on a parent that turns out to be running or done. No lease token — the task is finished, nobody
// holds it, and this is a person's action for exactly that reason. The executor is NOT taken from
// the body: the adjustment is bound to the executor that ran the task, copied from the parent at
// insert like the repo and the session. Only `model` may change: the parent's otherwise.
export async function handleFollowUp(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobActionStore | 'relationToTask'>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;
    if (await refuseOutsideSubtree(store, request, reply, { id, to: 'steer' })) return reply;

    const fields = body(request.body);
    const commandResult = validateCommandField(fields.command);
    if (!commandResult.ok) return bad(reply, ERROR_CODES.BAD_COMMAND, commandResult.message);
    // A follow-up may choose the model its run gets, never the agent: the agent never changes in a thread.
    const model = validateModelField(fields.model);
    if (!model.ok) return bad(reply, ERROR_CODES.BAD_BODY, model.message);
    const expectResult = validateExpectResultField(fields.expectResult);
    if (!expectResult.ok) return bad(reply, ERROR_CODES.BAD_BODY, expectResult.message);

    // Read off the authenticated request, never off the body — the create route's rule about
    // impersonation applies word for word here.
    const createdBy = callerOf(request)?.user.id ?? null;

    const refs = taskRefsOf(reply, fields);
    if (!refs) return reply;
    const { connectionIds, attachmentIds, artifactIds } = refs;

    const fingerprint = {
        id,
        command: commandResult.value,
        connections: fields.connections,
        attachments: fields.attachments,
        artifacts: fields.artifacts,
        model: model.value,
        // Left out when not set, so a request saved before expectResult existed still repeats.
        ...(expectResult.value === null ? {} : { expectResult: expectResult.value }),
    };
    const idempotency = idempotencyOf(request, reply, 'follow-up', fingerprint);
    if (!idempotency.ok) return reply;
    const admin = adminOf(request);

    const created = await guardKeyed(
        reply,
        (e) => request.log.error({ err: e }, 'job follow-up failed'),
        () =>
            store.createFollowUp(
                id,
                commandResult.value,
                createdBy,
                idempotency.value,
                connectionIds,
                admin,
                attachmentIds,
                model.value,
                callerClaimOf(request),
                artifactIds,
                expectResult.value
            )
    );
    if (!created.ok) return reply;
    if (typeof created.value === 'string') return followUpRefusal(reply, created.value);
    return sendQueued(reply, created.value);
}
