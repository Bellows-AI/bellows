import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { boardScan, fairBoardScan } from './job-context.js';
import {
    handleClaimJob,
    handleClaimSubtask,
    handleCreateJob,
    handleGates,
    handleHeartbeat,
    handleLeases,
    handleOutput,
    handleSession,
    handleSuspend,
    handleInterrupt,
    handleConclusion,
} from './job-handlers-worker.js';
import { handleFollowUp } from './job-handlers-follow-up.js';
import {
    handleCompleteJob,
    handleDone,
    handleEditJob,
    handleBindConnection,
    handleGetJob,
    handleJobActivity,
    handleListJobs,
    handleReclaimsAck,
    handleReclaimsClaim,
    handleReclaimsRenew,
    handleReopen,
    handleRetry,
    handleStop,
    registerThreadReadRoutes,
    handleWaitCancel,
    handleWaitPoke,
} from './job-handlers-actions.js';
import { OCTET_STREAM_CONTENT_TYPE } from '@factory-ai/core/contract';
import { MAX_CHUNK_BYTES } from '../../db/artifact-store.js';
import {
    handleArtifactChunk,
    handleArtifactManifest,
    handleListArtifacts,
    handleReadArtifacts,
} from './job-handlers-artifacts.js';
import { handleAnswer, handleQuestion } from './job-handlers-questions.js';
import { handleDismissRequirement, handleRequirement } from './job-handlers-requirements.js';
import { handleReviewRead, handleReviewRequest } from './job-handlers-reviews.js';
import { gateRunRoutes } from './job-handlers-gate-runs.js';
import { prOperationRoutes } from './job-handlers-pr-operations.js';
import { phaseCheckpointRoutes } from './job-handlers-phase-checkpoints.js';
import { startRevisionRoute } from './job-handlers-start-revision.js';
import { registerRestoreRoutes } from './job-handlers-restore.js';
import {
    BODY_LIMIT,
    BYTES_PER_KIB,
    CLAIM_SUBTASK_BODY_LIMIT,
    CONCLUSION_BODY_LIMIT,
    CONTROL_BODY_LIMIT,
    QUESTION_BODY_LIMIT,
} from './job-limits.js';
import type { ClaimPollOutcome } from '../../metrics.js';
import type { GitIdentity } from '../../github/git-identity.js';
import { handleArchive, handleArchivePreview, handleUnarchive } from './job-handlers-archive.js';
import type { OrgRegistry } from '../../orgs.js';

// A session report may carry the claim's gate configuration, which outgrows the control limit.
const SESSION_BODY_LIMIT_KIB = 2048;
const SESSION_BODY_LIMIT = SESSION_BODY_LIMIT_KIB * BYTES_PER_KIB;

export interface JobRouteDeps {
    /** The per-org runtimes; the store a request touches is the CALLER's org's. */
    orgs: OrgRegistry;
    /** Counts each claim poll by outcome; absent in the route tests. */
    claimPoll?: (outcome: ClaimPollOutcome) => void;
    /** The author of a claimed task's commits, stamped on every claim; absent in the route tests and offline. */
    gitIdentity?: () => Promise<GitIdentity>;
}

/** Archive and its inverse: a person's action on a thread, registered beside stop/done like them, and the count it announces. */
function archiveRoutes(app: FastifyInstance, orgs: OrgRegistry): void {
    app.post('/api/jobs/:id/archive', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleArchive(orgs, request, reply)
    );
    app.post('/api/jobs/:id/unarchive', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleUnarchive(orgs, request, reply)
    );
    app.get('/api/jobs/:id/archive-preview', (request, reply) => handleArchivePreview(orgs, request, reply));
}

/** The worktree-reclaim queue's routes: the driver's claim, ack and renew, and the reaper's holds lookup. */
function reclaimRoutes(app: FastifyInstance, orgs: OrgRegistry): void {
    const firstReclaimClaim = boardScan();
    app.post('/api/reclaims/claim', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleReclaimsClaim(orgs, firstReclaimClaim, request, reply)
    );
    app.post('/api/reclaims/:id/ack', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleReclaimsAck(orgs, request, reply)
    );
    app.post('/api/reclaims/:id/renew', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleReclaimsRenew(orgs, request, reply)
    );
}

/** The two claim routes: every poll's, and a full driver's claim of the subtasks of its own runs. */
function claimRoutes(app: FastifyInstance, deps: JobRouteDeps): void {
    const firstJobClaim = fairBoardScan();
    const firstSubtaskClaim = boardScan();
    // POST, not GET: claiming mutates. The worker id is required — it is the only thing that
    // says which container is holding a job when one has to be found and killed.
    app.post('/api/jobs/claim', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
        handleClaimJob({ ...deps, firstJobClaim }, request, reply)
    );
    // A full driver's claim of the subtasks of its own runs, which use their asker's slot (212). Static segment
    // beside /claim, no demand reads.
    app.post('/api/jobs/claim-subtask', { bodyLimit: CLAIM_SUBTASK_BODY_LIMIT }, (request, reply) =>
        handleClaimSubtask({ ...deps, firstSubtaskClaim }, request, reply)
    );
}

/**
 * The job board's HTTP surface. The validation and the per-route logic live beside it in
 * `job-limits.ts` (sizes, status codes, the shared refusals), `job-field-validation.ts` (body/query
 * shape checks), `job-context.ts` (the org/board lookups every route shares) and the two
 * `job-handlers-*.ts` files (one route handler per export) — split purely to keep each file under
 * the repo's line-count ceiling. See docs/jobs.md for the protocol these routes implement.
 */
export const jobRoutes =
    (deps: JobRouteDeps): FastifyPluginAsync =>
    async (app) => {
        const { orgs } = deps;

        app.post('/api/jobs', { bodyLimit: BODY_LIMIT }, (request, reply) => handleCreateJob(orgs, request, reply));

        claimRoutes(app, deps);
        // The orphan reaper's batched lease lookup. Static segment, registered
        // beside /claim — it wins over /api/jobs/:id the same way the claim route already does.
        app.post('/api/jobs/leases', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleLeases(orgs, request, reply)
        );
        app.post('/api/jobs/:id/heartbeat', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleHeartbeat(orgs, request, reply)
        );
        app.post('/api/jobs/:id/requirements', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleRequirement(orgs, request, reply)
        );
        app.post('/api/jobs/:id/session', { bodyLimit: SESSION_BODY_LIMIT }, (request, reply) =>
            handleSession(orgs, request, reply)
        );
        app.post('/api/jobs/:id/output', { bodyLimit: BODY_LIMIT }, (request, reply) =>
            handleOutput(orgs, request, reply)
        );
        app.post('/api/jobs/:id/gates', { bodyLimit: BODY_LIMIT }, (request, reply) =>
            handleGates(orgs, request, reply)
        );
        app.post('/api/jobs/:id/suspend', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleSuspend(orgs, request, reply)
        );
        app.post('/api/jobs/:id/interrupt', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleInterrupt(orgs, request, reply)
        );
        app.post('/api/jobs/:id/follow-up', { bodyLimit: BODY_LIMIT }, (request, reply) =>
            handleFollowUp(orgs, request, reply)
        );
        app.post('/api/jobs/:id/connections', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleBindConnection(orgs, request, reply)
        );
        app.post('/api/jobs/:id/requirements/:provider/dismiss', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleDismissRequirement(orgs, request, reply)
        );
        app.post('/api/jobs/:id/retry', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleRetry(orgs, request, reply)
        );
        // The edit of a queued task's command: person-gated like the follow-up it
        // sits beside, no lease token — a queued task is nobody's. The command can be 16 KiB,
        // so the create body limit.
        app.patch('/api/jobs/:id', { bodyLimit: BODY_LIMIT }, (request, reply) => handleEditJob(orgs, request, reply));
        app.post('/api/jobs/:id/done', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleDone(orgs, request, reply)
        );
        app.post('/api/jobs/:id/stop', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleStop(orgs, request, reply)
        );
        archiveRoutes(app, orgs);
        // Done's inverse: the mistake undone, while the worktree it would resume in
        // still exists. Person-gated like done, beside which it is registered.
        app.post('/api/jobs/:id/reopen', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleReopen(orgs, request, reply)
        );
        // Both control a thread parked on a durable PR wait — person's actions on a
        // wait no worker holds a lease on, so no token and the actor off the session, exactly as
        // stop/done/archive take them. The store author-scopes both and answers the no-open-wait
        // conflict the issue mandates.
        app.post('/api/jobs/:id/wait/cancel', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleWaitCancel(orgs, request, reply)
        );
        app.post('/api/jobs/:id/wait/poke', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleWaitPoke(orgs, request, reply)
        );
        reclaimRoutes(app, orgs);
        app.post('/api/jobs/:id/complete', { bodyLimit: BODY_LIMIT }, (request, reply) =>
            handleCompleteJob(orgs, request, reply)
        );
        app.post('/api/jobs/:id/conclusion', { bodyLimit: CONCLUSION_BODY_LIMIT }, (request, reply) =>
            handleConclusion(orgs, request, reply)
        );
        phaseCheckpointRoutes(app, orgs);
        startRevisionRoute(app, orgs);
        gateRunRoutes(app, orgs);
        prOperationRoutes(app, orgs);
        // The agent's questions (050): the driver's reports are worker
        // routes; the answer is a person's, and no organization token reaches it.
        app.post('/api/jobs/:id/question', { bodyLimit: QUESTION_BODY_LIMIT }, (request, reply) =>
            handleQuestion(orgs, request, reply)
        );
        app.post('/api/jobs/:id/questions/:questionId/answer', { bodyLimit: QUESTION_BODY_LIMIT }, (request, reply) =>
            handleAnswer(orgs, request, reply)
        );
        // A named reviewer's separate run (056): the driver's request and its read of
        // the verdict, both worker routes — the agent reaches them only through the control endpoint.
        app.post('/api/jobs/:id/review', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleReviewRequest(orgs, request, reply)
        );
        app.post('/api/jobs/:id/review-read', { bodyLimit: CONTROL_BODY_LIMIT }, (request, reply) =>
            handleReviewRead(orgs, request, reply)
        );
        // The restore reads, under the live lease: the thread's checkpoint and raw transcripts.
        registerRestoreRoutes(app, orgs);
        // Artifact uploads (070), authorized by claim sequence rather than the lease. A child scope,
        // so the raw-bytes parser reaches only the chunk route.
        void app.register(async (scope) => {
            scope.addContentTypeParser(OCTET_STREAM_CONTENT_TYPE, { parseAs: 'buffer' }, (_request, raw, done) =>
                done(null, raw)
            );
            scope.put('/api/jobs/:id/artifact/chunk', { bodyLimit: MAX_CHUNK_BYTES }, (request, reply) =>
                handleArtifactChunk(orgs, request, reply)
            );
            scope.put('/api/jobs/:id/artifact/manifest', { bodyLimit: BODY_LIMIT }, (request, reply) =>
                handleArtifactManifest(orgs, request, reply)
            );
        });
        app.get('/api/jobs/:id', (request, reply) => handleGetJob(orgs, request, reply));
        registerThreadReadRoutes(app, orgs);
        app.get('/api/jobs/:id/activity', (request, reply) => handleJobActivity(orgs, request, reply));
        // The analysis reads over the artifact index: person routes, no worker or lease.
        app.get('/api/jobs/:id/artifacts', (request, reply) => handleListArtifacts(orgs, request, reply));
        app.get('/api/jobs/:id/artifacts/read', (request, reply) => handleReadArtifacts(orgs, request, reply));
        app.get('/api/jobs', (request, reply) => handleListJobs(orgs, request, reply));
    };
