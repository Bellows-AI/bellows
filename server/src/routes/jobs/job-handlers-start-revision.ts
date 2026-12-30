import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { StartRevisionStore } from '../../db/jobs/job-store-start-revision.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad } from '../helpers.js';
import { guard } from '../../error-handler.js';
import { resolveLeasedRoute } from '../route-guards.js';
import { subtaskRoutes } from './job-handlers-subtask.js';
import { CONTROL_BODY_LIMIT, HTTP_OK, leaseLost, notFoundJob } from './job-limits.js';

/** A full git object name: 40 lowercase hex digits (sha-1) or 64 (sha-256). */
const REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Records the commit a root task started from under the attempt's lease: the driver's own report after
 * the startup sync. A write that changed nothing (not a root, or already recorded) is a 200 with
 * `recorded: false`, never an error. On a read-only thread `startRevision` names the commit the root holds afterwards,
 * which the driver waits for before it starts the agent.
 */
export async function handleStartRevision(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveLeasedRoute<keyof StartRevisionStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id, fields, leaseToken } = route;
    const { head, base } = fields;
    if (typeof head !== 'string' || !REVISION.test(head) || typeof base !== 'string' || !REVISION.test(base)) {
        return bad(reply, ERROR_CODES.BAD_BODY, 'head and base must each be a full lowercase git object name');
    }
    const written = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'start revision write failed'),
        () => store.recordStartRevision(id, leaseToken, { head, base })
    );
    if (!written.ok) return reply;
    if (written.value.result === 'missing') return notFoundJob(reply);
    if (written.value.result === 'lost') return leaseLost(reply);
    const { result, startRevision } = written.value;
    return reply
        .code(HTTP_OK)
        .send({ id, recorded: result === 'ok', ...(startRevision === undefined ? {} : { startRevision }) });
}

/** The worker route (`190_job_start_revision.sql`), under the attempt's lease. */
export function startRevisionRoute(app: FastifyInstance, orgs: OrgRegistry): void {
    app.post('/api/jobs/:id/start-revision', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleStartRevision(orgs, request, reply)
    );
    // The start of a subtask and the driver's reports of its source ride with the start commit's: one family of routes.
    subtaskRoutes(app, orgs);
}
