import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../../auth/plugin.js';
import type { OrgRegistry } from '../../orgs.js';
import type { JobReadStore } from '../../db/jobs/job-store-reads.js';
import { guard } from '../../error-handler.js';
import { refuseOutsideSubtree, resolveJobRoute } from '../route-guards.js';
import { HTTP_OK, notFoundJob } from './job-limits.js';

/**
 * The tree of the task `:id` belongs to: every task below it, its waits, the open questions of the whole tree and its
 * tokens. A task caller is judged like a thread read and its path up ends at its own thread. A failed read is the
 * guard's 503, never an empty tree.
 */
export async function handleTree(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobReadStore | 'relationToTask'>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;
    if (await refuseOutsideSubtree(store, request, reply, { id })) return reply;

    const tree = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'task tree read failed'),
        () => store.tree(id, callerOf(request)?.task?.rootJobId ?? null)
    );
    if (!tree.ok) return reply;
    if (tree.value === null) return notFoundJob(reply);
    return reply.code(HTTP_OK).send(tree.value);
}
