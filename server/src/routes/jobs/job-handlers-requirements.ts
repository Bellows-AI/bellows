import { ADMIN_ROLE, ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { callerOf } from '../../auth/plugin.js';
import { BINDABLE_PROVIDERS } from '../../db/connection-bindings.js';
import type { JobActionStore } from '../../db/jobs/job-store-action-types.js';
import type { JobWorkerStore } from '../../db/jobs/job-store-worker.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad } from '../helpers.js';
import { guard } from '../../error-handler.js';
import { resolveJobRoute, resolveLeasedRoute } from '../route-guards.js';
import { HTTP_CONFLICT, HTTP_OK, leaseLost, notFoundJob, refuseReadOnlyRun } from './job-limits.js';

/** The runtime connection requirement: the runner's ask and the owner's dismissal. */
const TARGET = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;

// The running attempt asks for a connection its task needs: lease-fenced like every worker write. The
// answer is the store's verdict; `waiting` is what makes the driver end the run and hand it back.
export async function handleRequirement(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveLeasedRoute<keyof JobWorkerStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id, fields, leaseToken } = route;
    const { provider, target } = fields;
    if (typeof provider !== 'string' || !BINDABLE_PROVIDERS.includes(provider)) {
        return bad(reply, ERROR_CODES.BAD_CONNECTION, `provider must be one of: ${BINDABLE_PROVIDERS.join(', ')}`);
    }

    // What the helper needs of the provider (for Jira the site): optional, a short printable string.
    if (target !== undefined && (typeof target !== 'string' || !TARGET.test(target))) {
        return bad(reply, ERROR_CODES.BAD_CONNECTION, 'target must be a short host-like string');
    }

    const asked = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job connection requirement failed'),
        () => store.requireConnection(id, leaseToken, provider, target)
    );
    if (!asked.ok) return reply;
    if (asked.value.result === 'read_only') return refuseReadOnlyRun(reply);
    if (asked.value.result !== 'ok') return asked.value.result === 'missing' ? notFoundJob(reply) : leaseLost(reply);
    return reply.code(HTTP_OK).send({ answer: asked.value.answer });
}

// the owner declines a provider the thread asked for. The store decides who owns the thread (anyone else is
// a 404) and whether a requirement is still open (409).
export async function handleDismissRequirement(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<keyof JobActionStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;
    const userId = callerOf(request)?.user.id ?? null;
    if (userId === null) return notFoundJob(reply);

    const { provider } = request.params as { provider: string };
    if (!BINDABLE_PROVIDERS.includes(provider)) {
        return bad(reply, ERROR_CODES.BAD_CONNECTION, `provider must be one of: ${BINDABLE_PROVIDERS.join(', ')}`);
    }

    const dismissed = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'job requirement dismiss failed'),
        () => store.dismissRequirement(id, provider, userId, callerOf(request)?.role === ADMIN_ROLE)
    );
    if (!dismissed.ok) return reply;
    if (dismissed.value.ok) return reply.code(HTTP_OK).send({});
    if (dismissed.value.reason === 'missing') return notFoundJob(reply);
    return reply
        .code(HTTP_CONFLICT)
        .send({ error: 'No requirement is open for that provider', code: ERROR_CODES.NO_OPEN_REQUIREMENT });
}
