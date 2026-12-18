import { ERROR_CODES } from '@factory-ai/core/contract';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { JOB_ID_HEADER, LEASE_TOKEN_HEADER } from '../auth/plugin.js';
import type { AttemptCheck, AttemptOfLease, LiveAttempt } from '../db/attempt-of-lease.js';
import type { LiveConnection } from '../db/connection-bindings.js';
import { UUID } from '../identifiers.js';
import { leasePending } from './helpers.js';

/**
 * `GET /api/jobs/:id/credentials/connections` (docs/connections.md): the managed connections a running attempt's thread
 * root is bound to, as metadata for the runner's Jira and Linear helpers. Never a credential: a provider's token stays
 * in the gateway (docs/gateway-connections.md). The attempt pair is the only credential the route accepts (`CONNECTOR_ROUTES` in
 * auth/plugin.ts). It is re-read on every call, so a bind made mid-run is seen and a takeover is survived; a confirmed
 * empty list is `[]`, and a check or a query that throws is 503, never 403.
 */

/** What the runner's helper may be told of a thread root's connections. */
export interface ConnectionListing {
    connectionsOf: (orgId: string, rootJobId: string) => Promise<LiveConnection[]>;
    /** The provider API base of one resource, or null when the provider is not configured (the entry is omitted). */
    apiBaseOf: (provider: string, resource: string) => string | null;
}

export interface ConnectionListDeps {
    attemptOfLease: AttemptOfLease;
    listing: ConnectionListing;
}

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_SERVICE_UNAVAILABLE = 503;

/** One sentence for every refusal of the attempt: which check failed is not the caller's to learn. */
const ATTEMPT_REFUSED =
    'This attempt may not use this connection: it is no longer running, or its task is no longer authorized. Do not retry.';
const UNREADABLE = 'The connection could not be read just now. Retry shortly.';

const unauthenticated = (reply: FastifyReply) =>
    reply.code(HTTP_UNAUTHORIZED).send({ error: 'Job id and lease token required', code: ERROR_CODES.UNAUTHENTICATED });

const unavailable = (reply: FastifyReply) =>
    reply
        .code(HTTP_SERVICE_UNAVAILABLE)
        .header('retry-after', '1')
        .send({ error: UNREADABLE, code: ERROR_CODES.UNAVAILABLE, retryable: true });

const refused = (reply: FastifyReply, message: string) =>
    reply.code(HTTP_FORBIDDEN).send({ error: message, code: ERROR_CODES.CONNECTION_NOT_AUTHORIZED });

/** The reply to a refused check: transient while the task still runs, else the terminal 403. */
const refusedBy = (reply: FastifyReply, check: { pending: boolean }) =>
    check.pending ? leasePending(reply) : refused(reply, ATTEMPT_REFUSED);

interface Pair {
    jobId: string;
    leaseToken: string;
}

/** The request's pair, or the reason it is no request for this route. */
function pairOf(request: FastifyRequest<{ Params: { id: string } }>): Pair | 'unauthenticated' | 'malformed' {
    const { id: jobId } = request.params;
    const leaseToken = request.headers[LEASE_TOKEN_HEADER];
    if (request.headers[JOB_ID_HEADER] !== jobId || typeof leaseToken !== 'string') return 'unauthenticated';
    // A malformed id is no attempt, refused before the database's uuid cast can throw.
    if (!UUID.test(jobId) || !UUID.test(leaseToken)) return 'malformed';
    return { jobId, leaseToken };
}

/** The helper's list: each live connection with the API base of its resource, one whose provider is off omitted. */
async function listedFor(source: ConnectionListing, attempt: LiveAttempt) {
    const live = await source.connectionsOf(attempt.orgId, attempt.rootJobId);
    return live.flatMap(({ id, provider, site, resource, access }) => {
        const apiBase = source.apiBaseOf(provider, resource);
        return apiBase === null ? [] : [{ id, provider, site, resource, access, apiBase }];
    });
}

export function connectionListRoutes({ attemptOfLease, listing }: ConnectionListDeps): FastifyPluginAsync {
    /** The lease check; a throw confirmed nothing and is `null`, never a refusal. */
    const check = async (pair: Pair): Promise<AttemptCheck | null> => {
        try {
            return await attemptOfLease(pair.jobId, pair.leaseToken);
        } catch {
            return null;
        }
    };

    const list = async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        reply.header('cache-control', 'no-store');
        const pair = pairOf(request);
        if (pair === 'unauthenticated') return unauthenticated(reply);
        if (pair === 'malformed') return refused(reply, ATTEMPT_REFUSED);
        const attempt = await check(pair);
        if (attempt === null) {
            request.log.warn({ jobId: pair.jobId }, 'connection list lease check failed');
            return unavailable(reply);
        }
        if (!attempt.ok) return refusedBy(reply, attempt);
        try {
            return reply.send({ connections: await listedFor(listing, attempt) });
        } catch {
            request.log.warn({ jobId: pair.jobId }, 'connection list read failed');
            return unavailable(reply);
        }
    };

    return async (app) => {
        app.get<{ Params: { id: string } }>('/api/jobs/:id/credentials/connections', list);
    };
}
