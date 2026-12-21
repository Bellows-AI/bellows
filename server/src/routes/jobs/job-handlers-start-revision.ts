import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { StartRevisionStore } from '../../db/jobs/job-store-start-revision.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad } from '../helpers.js';
import { guard } from '../../error-handler.js';
import { resolveLeasedRoute } from '../route-guards.js';
import { CONTROL_BODY_LIMIT, HTTP_OK, leaseLost, notFoundJob } from './job-limits.js';

/** A full git object name: 40 lowercase hex digits (sha-1) or 64 (sha-256). */
const REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Records the commit a root task started from under the attempt's lease: the driver's own report after
 * the startup sync. A write that changed nothing (not a root, or already recorded) is a 200 with
 * `recorded: false`, never an error.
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
    return reply.code(HTTP_OK).send({ id, recorded: written.value.result === 'ok' });
}

/** The worker route (`190_job_start_revision.sql`), under the attempt's lease. */
export function startRevisionRoute(app: FastifyInstance, orgs: OrgRegistry): void {
    app.post('/api/jobs/:id/start-revision', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleStartRevision(orgs, request, reply)
    );
}
