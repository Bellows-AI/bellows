import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../../auth/plugin.js';
import type { ArchiveBelowStore, JobActionStore } from '../../db/jobs/job-store-action-types.js';
import { guard } from '../../error-handler.js';
import type { OrgRegistry } from '../../orgs.js';
import { resolveJobRoute } from '../route-guards.js';
import { archiveCascadeFor } from './job-context.js';
import { cascadeWithinBudget } from './job-handlers-actions.js';
import { HTTP_CONFLICT, HTTP_OK, notFoundJob } from './job-limits.js';

/** A person's archive and unarchive of a thread, and the count an archive announces. */

// The user's archive: the thread leaves the active list and stays readable; a running task is stopped first.
// Person-gated like every job write here — a driver credential has no use for it, and the actor
// comes from the session, never a body, as on create.
export async function handleArchive(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobActionStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job archive failed'),
        () => store.archiveThread(id, callerOf(request)?.user.id ?? null)
    );
    if (!result.ok) return reply;
    if (result.value === 'missing') return notFoundJob(reply);
    // Everything below the task is archived with it. The act is committed: the answer does not wait for the cascade past
    // a small budget, and a failure of it never changes the answer. The loop finishes the rest.
    await cascadeWithinBudget(orgs, request, id, archiveCascadeFor);
    return reply.code(HTTP_OK).send({ id, archived: true });
}

// What an archive would take along: the tasks below that are not archived yet, and how many of them have a run that
// is stopped. Read before the archive; a read that fails is the retryable 503, never a count of zero.
export async function handleArchivePreview(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof ArchiveBelowStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job archive preview failed'),
        () => store.archivePreview(id)
    );
    if (!result.ok) return reply;
    if (result.value === 'missing') return notFoundJob(reply);
    return reply.code(HTTP_OK).send(result.value);
}

// Archive's inverse. Not idempotent, like reopen: a thread nobody archived answers the state it is in.
export async function handleUnarchive(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobActionStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;

    const result = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job unarchive failed'),
        () => store.unarchiveThread(id, callerOf(request)?.user.id ?? null)
    );
    if (!result.ok) return reply;
    if (result.value === 'missing') return notFoundJob(reply);
    if (result.value === 'not_archived') {
        return reply
            .code(HTTP_CONFLICT)
            .send({ error: 'The task is not archived', code: ERROR_CODES.TASK_NOT_ARCHIVED });
    }
    await cascadeWithinBudget(orgs, request, id, archiveCascadeFor);
    return reply.code(HTTP_OK).send({ id, archived: false });
}
