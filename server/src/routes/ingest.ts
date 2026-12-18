import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { JOB_ID_HEADER, LEASE_TOKEN_HEADER, orgOf } from '../auth/plugin.js';
import { UUID } from '../identifiers.js';
import type { OrgRegistry } from '../orgs.js';
import { flattenMetrics } from '../telemetry/otlp.js';
import type { SessionBranchReport, SessionClaimant, TelemetryStore } from '../telemetry/store.js';
import { sendFailure } from '../error-handler.js';
import { storeFor } from './jobs/job-context.js';
import { SESSION_ID } from './jobs/job-limits.js';
import { CLAUDE_CODE, CONTENT_TYPE_HEADER, ERROR_CODES, OPENCODE } from '@factory-ai/core/contract';

/**
 * A misconfigured exporter can POST into the same process that serves the SPA, every few
 * seconds, forever. 1 MB is far above a real Claude Code export.
 */
const BODY_LIMIT = 1_000_000;
/** No payload past a branch report needs more than a control route's headroom. */
const CONTROL_BODY_LIMIT = 4096;

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;

const isJson = (type: string | undefined) => typeof type === 'string' && /^application\/json\b/.test(type);

function branchReport(body: unknown): SessionBranchReport | null {
    const b = body as Record<string, unknown> | null;
    if (!b || typeof b !== 'object') return null;
    const { sessionId, repo, branch, headSha, at, agent } = b as Record<string, unknown>;
    if (typeof sessionId !== 'string' || !sessionId) return null;
    if (typeof repo !== 'string' || !repo) return null;
    if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return null;
    // A detached HEAD legitimately has no branch, but the literal 'HEAD' is not a branch name
    // and would join to nothing while looking like one.
    if (branch !== null && (typeof branch !== 'string' || !branch || branch === 'HEAD')) return null;
    return {
        agent: typeof agent === 'string' && agent ? agent : CLAUDE_CODE,
        sessionId,
        repo,
        branch: branch as string | null,
        headSha: typeof headSha === 'string' && headSha ? headSha : null,
        at,
    };
}

/**
 * An opencode report's session, recorded on the attempt its pair names: opencode mints
 * its own id and the driver learns it only at close, so a run lost mid-flight would leave its
 * takeover nothing to resume. The write is the driver's own lease-guarded session report — the
 * pair is the credential, and an attempt no longer live, or a session the attempt already
 * carries, changes nothing.
 */
async function recordLiveSession(orgs: OrgRegistry, request: FastifyRequest, report: SessionBranchReport) {
    const jobId = request.headers[JOB_ID_HEADER];
    const leaseToken = request.headers[LEASE_TOKEN_HEADER];
    if (report.agent !== OPENCODE || !SESSION_ID.test(report.sessionId)) return;
    if (typeof jobId !== 'string' || !UUID.test(jobId) || typeof leaseToken !== 'string' || !UUID.test(leaseToken)) {
        return;
    }
    await (await storeFor(orgs, request))?.session(jobId, leaseToken, report.sessionId, {
        agent: report.agent,
        observed: true,
    });
}

/**
 * The credential's claim on a session: its org, and its attempt when it is one. The one input to
 * `TelemetryStore.claimSessions`, the session-ownership check both write routes share.
 */
const claimantOf = (request: FastifyRequest): SessionClaimant => ({
    orgId: orgOf(request),
    jobId: request.auth?.kind === 'job' ? request.auth.jobId : null,
});

export const ingestRoutes =
    (store: TelemetryStore, orgs: OrgRegistry): FastifyPluginAsync =>
    async (app) => {
        app.post('/api/otlp/v1/metrics', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
            if (!isJson(request.headers[CONTENT_TYPE_HEADER])) {
                return reply.code(HTTP_UNSUPPORTED_MEDIA_TYPE).send({ error: 'Expected application/json' });
            }

            const { rows, skipped } = flattenMetrics(request.body);
            let kept = rows;
            try {
                // A point on a session another attempt or organization holds is refused, never written under
                // this credential's org. The lookup runs first: when it cannot answer nothing is written (5xx).
                const claimant = claimantOf(request);
                const sessionIds = rows.flatMap((row) => (row.sessionId === null ? [] : [row.sessionId]));
                const foreign = await store.claimSessions(claimant, sessionIds);
                kept = rows.filter((row) => row.sessionId === null || !foreign.has(row.sessionId));
                await store.insertMetrics(kept, claimant.orgId, claimant.jobId);
            } catch (e) {
                // 5xx is the ONE signal that means "resend". Reserve it for a genuine
                // write failure, which is exactly the case a retry can fix.
                request.log.error({ err: e }, 'otlp insert failed');
                return sendFailure(reply, request, e);
            }

            // 200 with an empty partialSuccess is the OTLP success shape. A body we could
            // not fully parse is reported here, never as 5xx: exporters retry 5xx forever,
            // so a shape our parser rejects would become an infinite loop. A refused point
            // is a partial rejection, which an exporter does not resend.
            const rejected = rows.length - kept.length;
            app.log.debug({ accepted: kept.length, rejected, skipped }, 'otlp metrics');
            if (rejected > 0) {
                return reply.code(HTTP_OK).send({
                    partialSuccess: {
                        rejectedDataPoints: rejected,
                        errorMessage: 'a session another attempt or organization holds',
                    },
                });
            }
            return reply.code(HTTP_OK).send({ partialSuccess: {} });
        });

        // Accepted and dropped. Log records carry prompt.id and message.uuid, which are only
        // worth storing once there is a per-prompt view to spend them on (M6). Returning 200
        // keeps a configured exporter from retrying forever in the meantime.
        app.post('/api/otlp/v1/logs', { bodyLimit: BODY_LIMIT }, async (request, reply) => {
            if (!isJson(request.headers[CONTENT_TYPE_HEADER])) {
                return reply.code(HTTP_UNSUPPORTED_MEDIA_TYPE).send({ error: 'Expected application/json' });
            }
            return reply.code(HTTP_OK).send({ partialSuccess: {} });
        });

        app.post('/api/sessions/branch', { bodyLimit: CONTROL_BODY_LIMIT }, async (request, reply) => {
            const report = branchReport(request.body);
            // 400, never 5xx: the hook is fire-and-forget and a 5xx would make a well-behaved
            // client retry a body it can never fix. (The credential check has already happened —
            // the hook answers 401 before this route ever runs.)
            if (!report) return reply.code(HTTP_BAD_REQUEST).send({ error: 'Malformed session branch report' });

            try {
                // A report naming a session another attempt or organization holds would make the usage
                // reader drop that session from its owner's figures: refused before anything is written.
                // A lookup that cannot answer is a 5xx below, never an acceptance.
                const claimant = claimantOf(request);
                if ((await store.claimSessions(claimant, [report.sessionId])).size > 0) {
                    return reply
                        .code(HTTP_FORBIDDEN)
                        .send({ error: 'The session belongs to another attempt', code: ERROR_CODES.FORBIDDEN });
                }
                // The org is the credential's, never the report's: `repo` is caller-controlled
                // payload, and the owner match it used to drive would let a report name another
                // organization's repository and poison its telemetry (CWE-862).
                await store.recordBranch(report, claimant.orgId);
                await recordLiveSession(orgs, request, report);
            } catch (e) {
                request.log.error({ err: e }, 'session branch upsert failed');
                return sendFailure(reply, request, e);
            }
            return reply.code(HTTP_ACCEPTED).send({ ok: true });
        });
    };
