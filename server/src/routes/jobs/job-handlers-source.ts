import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SourceStore } from '../../db/jobs/job-store-source.js';
import type { OrgRegistry } from '../../orgs.js';
import { bad } from '../helpers.js';
import { guard } from '../../error-handler.js';
import { resolveLeasedRoute } from '../route-guards.js';
import { CONTROL_BODY_LIMIT, HTTP_OK, leaseLost, notFoundJob } from './job-limits.js';

/** The longest `identity` or `fingerprint` the board stores: text it never interprets. */
export const SOURCE_TEXT_MAX = 512;

/** A non-empty string of at most `SOURCE_TEXT_MAX` characters, or undefined. */
const textOf = (raw: unknown): string | undefined =>
    typeof raw === 'string' && raw.length > 0 && raw.length <= SOURCE_TEXT_MAX ? raw : undefined;

/**
 * `POST /api/jobs/:id/source-volume`: the identity of the volume a subtask read, under the attempt's lease. 200 `recorded`
 * or `replaced`; a lost lease is a 409 and a missing run, or one that is no subtask, a 404.
 */
export async function handleSourceVolume(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveLeasedRoute<keyof SourceStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id, fields, leaseToken } = route;
    const identity = textOf(fields.identity);
    if (identity === undefined) {
        return bad(
            reply,
            ERROR_CODES.BAD_BODY,
            `identity must be a non-empty string of at most ${SOURCE_TEXT_MAX} characters`
        );
    }
    const written = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'source volume write failed'),
        () => store.recordSourceVolume(id, leaseToken, identity)
    );
    if (!written.ok) return reply;
    if (written.value.result === 'missing') return notFoundJob(reply);
    if (written.value.result === 'lost') return leaseLost(reply);
    return reply.code(HTTP_OK).send({ state: written.value.state });
}

/**
 * `POST /api/jobs/:id/source-fingerprint`: the digest of the files a subtask reads, answered with the one the run holds
 * (the first it reported). Same answers as the identity route.
 */
export async function handleSourceFingerprint(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveLeasedRoute<keyof SourceStore>(orgs, request, reply);
    if (!route) return reply;
    const { store, id, fields, leaseToken } = route;
    const fingerprint = textOf(fields.fingerprint);
    if (fingerprint === undefined) {
        return bad(
            reply,
            ERROR_CODES.BAD_BODY,
            `fingerprint must be a non-empty string of at most ${SOURCE_TEXT_MAX} characters`
        );
    }
    const written = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'source fingerprint write failed'),
        () => store.recordSourceFingerprint(id, leaseToken, fingerprint)
    );
    if (!written.ok) return reply;
    if (written.value.result === 'missing') return notFoundJob(reply);
    if (written.value.result === 'lost') return leaseLost(reply);
    return reply.code(HTTP_OK).send({ fingerprint: written.value.fingerprint });
}

/** The worker routes of a subtask's source (`204_subtask.sql`), under the attempt's lease. */
export function sourceRoutes(app: FastifyInstance, orgs: OrgRegistry): void {
    app.post('/api/jobs/:id/source-volume', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleSourceVolume(orgs, request, reply)
    );
    app.post('/api/jobs/:id/source-fingerprint', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleSourceFingerprint(orgs, request, reply)
    );
}
