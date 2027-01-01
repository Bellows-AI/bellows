import { randomUUID } from 'node:crypto';
import { ERROR_CODES, OBJECTIVE_MODE, USER_SCOPE, WORKFLOW_MODE } from '@factory-ai/core/contract';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { LOCAL_ORG_ID } from '../src/identifiers.js';
import { type RepoSource, type StaticRepoSource, staticRepoSource } from '../src/github/repo-source.js';
import type { OrgRuntime } from '../src/orgs.js';
import { createStatsService } from '../src/stats-service.js';
import { validateWaitQuery } from '../src/routes/jobs/job-field-validation.js';
import { IdempotencyKeyReusedError, type IdempotencyInput } from '../src/db/jobs/job-store-idempotency.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type {
    GateReport,
    Job,
    JobStatus,
    RuntimeVitals,
    SettleOutcome,
    SettleResult,
} from '../src/db/jobs/job-store-job-types.js';
import { TelemetryError } from '../src/db/telemetry-errors.js';
import type { ActivityRecords } from '../src/telemetry/run-activity.js';
import { SubtaskSourceGoneError, type TaskRelation, type TreeBudget } from '../src/db/jobs/job-store-orchestration.js';
import type { TaskTree } from '../src/db/jobs/job-store-tree.js';
import { WaitRefusedError } from '../src/db/task-wait-store.js';
import { activityWorld, minute } from './helpers-activity.js';
import { trackApps } from './helpers-http.js';
import type {
    AnswerQuestionResult,
    AskedQuestion,
    AskQuestionResult,
    JobQuestion,
} from '../src/db/jobs/job-store-questions.js';
import type {
    CancelWaitResult,
    EditCommandResult,
    FollowUpRefusal,
    PokeWaitResult,
    ArchiveResult,
    RemoveResult,
    UnarchiveResult,
    ReopenResult,
    RetryRefusal,
    StopResult,
} from '../src/db/jobs/job-store-action-types.js';
import type { JobStore } from '../src/db/jobs/job-store-types.js';
import type { LeaseResult } from '../src/db/jobs/job-store-job-types.js';
import type {
    ReadReviewResult,
    RequestReviewResult,
    ReviewRequest,
    ReviewView,
} from '../src/db/jobs/job-store-reviews.js';
import type { ReclaimClaim, ReclaimRenewal } from '../src/db/jobs/job-store-reclaims.js';
import type { OrgDemand } from '../src/db/jobs/job-store-admission.js';
import type { OrgSubagentRecord, OrgSubagentStore } from '../src/db/org-subagent-store.js';
import type { WorkflowRecord, WorkflowStore } from '../src/db/workflows/workflow-store.js';
import type { WorkflowDefinition } from '../src/db/workflows/workflow-schema.js';
import { buildJobsApp } from './harness-area.js';
import type { UserExecutorStore } from '../src/db/user-executor-store.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { bridgedRequestClass } from '../src/bridge-binding.js';
import type { Caller } from '../src/auth/store.js';
import { SUBTASK_CALLER_MESSAGE, ownRepositoryMessage } from '../src/routes/jobs/job-handlers-subtask.js';
import { SUBAGENT_CALLER_MESSAGE } from '../src/routes/jobs/job-subagent.js';
import { makeClaim } from './helpers-claim.js';
import { githubAuth, testConfig, TEST_DRIVER_CREDENTIAL, testDriverCredentials } from './helpers-config.js';
import { memoryEnvVarStore } from './helpers-env-var-store.js';
import { signedIn } from './helpers-identity.js';
import { jobStoreSlice, staticRegistry } from './helpers-registry.js';
import { STOP_CASCADE_BUDGET_MS } from '../src/routes/jobs/job-handlers-actions.js';
import { stubTelemetryClient } from './helpers-telemetry.js';
import { memoryUserExecutorStore } from './helpers-user-executor-store.js';
import { storeOutage } from './helpers-outage.js';

const track = trackApps();

const ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';

/** The settle answer for the thread rooted at `ID`, headed by `ID` unless told otherwise. */
const outcomeOf = (result: SettleResult, overrides: Partial<SettleOutcome> = {}): SettleOutcome => ({
    result,
    rootJobId: ID,
    headJobId: ID,
    headStatus: result === 'terminal' ? 'succeeded' : 'running',
    waitReason: null,
    questionId: null,
    ...overrides,
});
const TOKEN = '22222222-2222-4222-8222-222222222222';
const FOLLOW_UP_ID = '44444444-4444-4444-8444-444444444444';
const RETRY_ID = '66666666-6666-4666-8666-666666666666';
const CONNECTION_ID = '77777777-7777-4777-8777-777777777777';

interface StoreStub extends JobStore {
    created: {
        command: string;
        createdBy: string | null;
        repo: string | null;
        executor: string | null;
        executorScope: string | null;
        agentModel?: string | null;
    }[];
    /** The skills each create was handed, parallel to `created`. */
    skillSelections: (readonly string[] | undefined)[];
    /** The workflow triple the create was handed, when one resolved — empty in objective mode. */
    workflowTargets: {
        id: string;
        name: string;
        node: string;
        snapshot: unknown;
        params?: unknown;
    }[];
    listed: { status?: JobStatus | 'terminal' | undefined; repo?: string | undefined; limit: number }[];
    /** Every command a create was handed, in call order. */
    commands: string[];
    completed: {
        id: string;
        output: string | null;
        contextTokens: number | null;
        contextCostUsd: number | null;
        modelUsage: unknown;
        agentTurns: number | null;
        setupMs: number | null;
        summary: string | null;
        answer: string | null;
        failureKind: string | null;
        failureCause: string | null;
        evidence: unknown;
    }[];
    sessions: { id: string; sessionId: string | null }[];
    sessionEvidence: unknown[];
    progressed: { id: string; output: string; runtime: RuntimeVitals | null }[];
    suspended: string[];
    interrupted: {
        id: string;
        interruption: {
            reason: string;
            release: boolean;
            claimSeq?: number | null;
            refused?: boolean;
            blocked?: boolean;
            nodeLoss?: boolean;
            daemonLoss?: boolean;
            providerBudgetExhausted?: { message: string };
        };
    }[];
    followUps: { parentId: string; command: string; createdBy: string | null; model?: string | null }[];
    retries: { id: string; createdBy: string | null }[];
    /** The idempotency input each create, follow-up and retry was handed, in call order. */
    idempotencies: (IdempotencyInput | undefined)[];
    edited: { id: string; command: string; caller: string | null }[];
    markedDone: { id: string; doneBy: string | null }[];
    gatesReported: { id: string; results: GateReport[] }[];
    treesRead: { id: string; callerRootId: string | null }[];
    stopped: { id: string; stoppedBy: string | null }[];
    archived: { id: string; archivedBy: string | null }[];
    unarchived: string[];
    removed: { id: string; removedBy: string | null }[];
    cancelledWaits: { id: string; cancelledBy: string | null }[];
    pokes: { id: string; pokedBy: string | null }[];
    /** The `admin` argument each verb received, in call order (kept apart so the per-verb captures stay exact). */
    adminFlags: { verb: 'follow-up' | 'retry' | 'wait-cancel' | 'wait-poke'; admin: boolean | undefined }[];
    reopened: string[];
    reclaimClaims: { worker: string; leaseSeconds: number }[];
    reclaimAcks: { id: string; token: string }[];
    reclaimRenewals: { id: string; token: string; leaseSeconds: number }[];
    /** The lease lookups the orphan reaper's batched route made, with the ids it asked for. */
    leased: { ids: string[]; threads?: true }[];
    /** The long-poll holds the route requested, with the timeout it was given. */
    waits: { id: string; timeoutMs: number }[];
    recordsRead: string[][];
    /** The question reports and answers the routes handed the store (050). */
    asked: { id: string; questionId: string; questions: AskedQuestion[] }[];
    answered: {
        id: string;
        questionId: string;
        answers: Record<string, string>;
        answeredBy: string | null;
        claim: { jobId: string; claimSeq: number } | undefined;
    }[];
    /** The named-reviewer requests and reads the routes handed the store (056). */
    reviewRequests: { id: string; request: ReviewRequest }[];
    reviewReads: { id: string; key: string }[];
}

const QUESTION: JobQuestion = {
    id: 'toolu_01',
    attempt: 1,
    questions: [],
    status: 'pending',
    answerable: true,
    answers: null,
    answeredBy: null,
    answeredByTask: null,
    workAskedBy: 'person',
    askedAt: '2026-08-21T12:00:00.000Z',
    answeredAt: null,
};

const REVIEW: ReviewView = {
    id: '99999999-9999-4999-8999-999999999999',
    key: 'security-1',
    profile: 'security',
    status: 'queued',
    verdict: 'none',
    revision: 'abc:def',
    findings: null,
    failureKind: null,
    evidence: { state: 'incomplete' },
};

/**
 * Deliberately not a lease implementation. These tests are about the HTTP contract — which body is
 * refused, which code a store verdict maps to — and a second copy of the claim rules here would
 * only ever agree with itself. The real ones are exercised against a database in
 * test-db/job-store.test.ts.
 */
function stubStore(
    options: {
        fail?: boolean;
        claim?: Claim | null;
        /** Every claim call the store received, its arguments whole. */
        claimed?: unknown[][];
        verdict?: LeaseResult;
        interruptExhausted?: boolean;
        /** The terminality answer the store computes at the verdict moment, on the 'ok' path. */
        threadDone?: boolean;
        reclaimId?: string | null;
        job?: Job | null;
        thread?: Job[] | null;
        /** What `treeBudget` answers; null (no such task) when absent. */
        treeBudget?: TreeBudget | null;
        /** What `tree` answers; null (no such task) when absent. */
        tree?: TaskTree | null;
        /** What `activityRecords` answers (issue #983 S4); empty when absent. */
        records?: ActivityRecords;
        /** What `taskJobIds` answers: the canonical task's job ids, from board records; just the asked id when absent. */
        taskJobs?: string[];
        followUp?: FollowUpRefusal;
        retry?: RetryRefusal;
        /** What the store answers a queued-command edit with; ok echoes the new command back. */
        edit?: EditCommandResult;
        /** The store recognizes the request's key: it answers the row already made. */
        replayed?: boolean;
        /** The store finds the request's key already used for a different request. */
        keyReused?: boolean;
        done?: { status: JobStatus; doneAt: string } | 'missing' | 'conflict';
        /** Where the board says the suspend landed, on the 'ok' path. */
        suspendStatus?: JobStatus;
        stop?: StopResult;
        archive?: ArchiveResult;
        unarchive?: UnarchiveResult;
        archivePreview?: { below: number; running: number } | 'missing';
        remove?: RemoveResult;
        cancelWait?: CancelWaitResult;
        pokeWait?: PokeWaitResult;
        reopen?: ReopenResult;
        reclaimClaim?: ReclaimClaim | null;
        /** The org's demand on the cluster, which orders the job claim scan. */
        demand?: OrgDemand;
        ackReclaim?: 'ok' | 'lost' | 'missing';
        renewReclaim?: ReclaimRenewal;
        heartbeatCancelRequested?: boolean;
        heartbeatStopCause?: 'wall-time' | null;
        heartbeatRelease?: 'org-suspended' | null;
        answeredQuestions?: { questionId: string; answers: Record<string, string> }[];
        /** What the question store answers a report and an answer with (050). */
        ask?: AskQuestionResult;
        answer?: AnswerQuestionResult;
        /** What `relationToTask` answers a task caller's judgment with; `'fail'` throws, null is no such task. */
        relation?: TaskRelation | null | 'fail';
        reviewRequest?: RequestReviewResult;
        reviewRead?: ReadReviewResult;
        /** The lease rows the store answers a batched lookup with; absent means none. */
        leaseRows?: { id: string; status: JobStatus; leaseToken: string | null }[];
        /**
         * What `waitForSettle` answers; null → 404. A function may delay to model
         * the store's hold — the route must await it, never answer first.
         */
        waitFor?: (id: string, timeoutMs: number) => Promise<SettleOutcome | null>;
    } = {}
): StoreStub {
    const boom = () => {
        if (options.fail) throw storeOutage('database is down');
    };
    const reuse = () => {
        if (options.keyReused) throw new IdempotencyKeyReusedError();
    };
    const stub: StoreStub = {
        created: [],
        skillSelections: [],
        workflowTargets: [],
        listed: [],
        commands: [],
        completed: [],
        sessions: [],
        sessionEvidence: [],
        progressed: [],
        suspended: [],
        interrupted: [],
        followUps: [],
        retries: [],
        idempotencies: [],
        edited: [],
        markedDone: [],
        gatesReported: [],
        treesRead: [],
        stopped: [],
        archived: [],
        unarchived: [],
        removed: [],
        cancelledWaits: [],
        pokes: [],
        adminFlags: [],
        reopened: [],
        reclaimClaims: [],
        reclaimAcks: [],
        reclaimRenewals: [],
        leased: [],
        waits: [],
        recordsRead: [],
        asked: [],
        answered: [],
        reviewRequests: [],
        reviewReads: [],
        async suspend(id) {
            boom();
            stub.suspended.push(id);
            const result = options.verdict ?? 'ok';
            return result === 'ok' ? { result: 'ok', status: options.suspendStatus ?? 'stopped' } : { result };
        },
        async interrupt(id, _leaseToken, interruption) {
            boom();
            stub.interrupted.push({ id, interruption });
            if (options.interruptExhausted) return { result: 'exhausted' };
            const result = options.verdict ?? 'ok';
            return result === 'ok' ? { result: 'ok', status: options.suspendStatus ?? 'queued' } : { result };
        },
        async create(command, createdBy, target) {
            boom();
            stub.created.push({
                command,
                createdBy: createdBy ?? null,
                repo: target?.repo ?? null,
                executor: target?.executor ?? null,
                executorScope: target?.executorScope ?? null,
                ...(target?.agentModel !== undefined ? { agentModel: target.agentModel } : {}),
            });
            stub.skillSelections.push(target?.skills);
            if (target?.workflow) stub.workflowTargets.push(target.workflow);
            stub.commands.push(command);
            stub.idempotencies.push(target?.idempotency);
            reuse();
            return { id: ID, ...(options.replayed ? { replayed: true } : {}) };
        },
        // The rest tuple keeps the interface's six parameters (the params ceiling is for hand-written signatures).
        async createFollowUp(...[parentId, command, createdBy, idempotency, , admin, , model]) {
            boom();
            stub.adminFlags.push({ verb: 'follow-up', admin });
            stub.followUps.push({ parentId, command, createdBy: createdBy ?? null, ...(model ? { model } : {}) });
            stub.idempotencies.push(idempotency);
            reuse();
            return options.followUp ?? { id: FOLLOW_UP_ID, ...(options.replayed ? { replayed: true } : {}) };
        },
        async bindConnection() {
            boom();
            return { ok: true as const, revision: 1 };
        },
        async dismissRequirement() {
            boom();
            return { ok: true as const };
        },
        async requireConnection() {
            boom();
            return { result: 'ok' as const, answer: 'waiting' as const };
        },
        async createRetry(id, createdBy, idempotency, admin) {
            boom();
            stub.adminFlags.push({ verb: 'retry', admin });
            stub.retries.push({ id, createdBy: createdBy ?? null });
            stub.idempotencies.push(idempotency);
            reuse();
            return options.retry ?? { id: RETRY_ID, ...(options.replayed ? { replayed: true } : {}) };
        },
        async editCommand(id, command, caller) {
            boom();
            stub.edited.push({ id, command, caller: caller ?? null });
            return options.edit ?? { result: 'ok', command };
        },
        async renameTask() {
            throw new Error('renameTask is not stubbed here: routes.job-title.test.ts owns it');
        },
        async markDone(id, doneBy) {
            boom();
            stub.markedDone.push({ id, doneBy: doneBy ?? null });
            return options.done ?? { status: 'succeeded', doneAt: '2026-08-21T12:10:00.000Z' };
        },
        async claim(...args: unknown[]) {
            boom();
            options.claimed?.push(args);
            return options.claim ?? null;
        },
        async demand() {
            return options.demand ?? { takeover: false, running: 0, oldestWaiting: null };
        },
        async heartbeat() {
            boom();
            const result = options.verdict ?? 'ok';
            return {
                result,
                leaseExpiresAt: result === 'ok' ? '2026-08-21T12:05:00.000Z' : null,
                cancelRequested: result === 'ok' ? (options.heartbeatCancelRequested ?? false) : false,
                answeredQuestions: result === 'ok' ? (options.answeredQuestions ?? []) : [],
                requirementWait: false,
                stopCause: result === 'ok' ? (options.heartbeatStopCause ?? null) : null,
                release: result === 'ok' ? (options.heartbeatRelease ?? null) : null,
            };
        },
        async askQuestion(id, _token, ask) {
            boom();
            stub.asked.push({ id, ...ask });
            return options.ask ?? { result: 'created', question: QUESTION };
        },
        async createReplay() {
            boom();
            return { result: 'missing' };
        },
        async getReplayMeta() {
            boom();
            return null;
        },
        async getRunEnvironment() {
            boom();
            return { imageId: null, gateConfig: null };
        },
        async listReplays() {
            boom();
            return [];
        },
        async putReplayVerdict() {
            boom();
            return null;
        },
        async listReplayVerdicts() {
            boom();
            return [];
        },
        async requestReview(id, _token, request) {
            boom();
            stub.reviewRequests.push({ id, request });
            return options.reviewRequest ?? { result: 'created', review: REVIEW };
        },
        async readReview(id, _token, key) {
            boom();
            stub.reviewReads.push({ id, key });
            return options.reviewRead ?? { result: 'ok', review: REVIEW };
        },
        async answerQuestion(id, questionId, answers, by) {
            boom();
            const claim = typeof by === 'object' && by !== null ? by : undefined;
            stub.answered.push({ id, questionId, answers, answeredBy: claim ? null : (by as string | null), claim });
            return options.answer ?? { result: 'ok', question: QUESTION };
        },
        async stop(id, stoppedBy) {
            boom();
            stub.stopped.push({ id, stoppedBy: stoppedBy ?? null });
            return options.stop ?? { result: 'stopped' };
        },
        async stopBelow() {
            boom();
            return options.stop ?? { result: 'stopped' };
        },
        async followArchive() {
            boom();
            return 'none';
        },
        async archivePreview() {
            boom();
            return options.archivePreview ?? { below: 0, running: 0 };
        },
        async archiveThread(id, archivedBy) {
            boom();
            stub.archived.push({ id, archivedBy: archivedBy ?? null });
            return options.archive ?? { result: 'ok', rootJobId: ID };
        },
        async unarchiveThread(id) {
            boom();
            stub.unarchived.push(id);
            return options.unarchive ?? { result: 'ok' };
        },
        async removeThread(id, removedBy) {
            boom();
            stub.removed.push({ id, removedBy: removedBy ?? null });
            return options.remove ?? { result: 'ok', rootJobId: ID, repo: null, workspacePath: null };
        },
        async cancelWait(id, cancelledBy, admin) {
            boom();
            stub.adminFlags.push({ verb: 'wait-cancel', admin });
            stub.cancelledWaits.push({ id, cancelledBy: cancelledBy ?? null });
            return options.cancelWait ?? { result: 'ok' };
        },
        async pokeWait(id, pokedBy, admin) {
            boom();
            stub.adminFlags.push({ verb: 'wait-poke', admin });
            stub.pokes.push({ id, pokedBy: pokedBy ?? null });
            return options.pokeWait ?? { result: 'ok', woken: true };
        },
        async reopen(id) {
            boom();
            stub.reopened.push(id);
            return options.reopen ?? { result: 'ok' };
        },
        async claimReclaim(worker, leaseSeconds) {
            boom();
            stub.reclaimClaims.push({ worker, leaseSeconds });
            return options.reclaimClaim ?? null;
        },
        async ackReclaim(id, token) {
            boom();
            stub.reclaimAcks.push({ id, token });
            return options.ackReclaim ?? 'ok';
        },
        async renewReclaim(id, token, leaseSeconds) {
            boom();
            stub.reclaimRenewals.push({ id, token, leaseSeconds });
            return options.renewReclaim ?? { result: 'ok', leaseExpiresAt: '2026-08-21T12:10:00.000Z' };
        },
        async leases(ids, withThreads) {
            boom();
            stub.leased.push({ ids: [...ids], ...(withThreads ? { threads: true } : {}) });
            return options.leaseRows ?? [];
        },
        async artifactScope() {
            boom();
            return null;
        },
        async restoreScope() {
            boom();
            return { result: 'missing' };
        },
        async attachmentSet() {
            boom();
            return { result: 'missing' };
        },
        async skillPin() {
            boom();
            return { result: 'missing' };
        },
        async session(id, _token, sessionId, evidence) {
            boom();
            stub.sessions.push({ id, sessionId });
            stub.sessionEvidence.push(evidence);
            return options.verdict ?? 'ok';
        },
        async progress(id: string, _token: string, output: string, runtime: RuntimeVitals | null) {
            boom();
            stub.progressed.push({ id, output, runtime });
            return options.verdict ?? 'ok';
        },
        async complete(
            id: string,
            _token: string,
            {
                output,
                contextTokens,
                contextCostUsd,
                modelUsage,
                agentTurns,
                setupMs,
                summary,
                answer,
                failureKind,
                failureCause,
                evidence,
            }
        ) {
            boom();
            stub.completed.push({
                id,
                output,
                contextTokens: contextTokens ?? null,
                contextCostUsd: contextCostUsd ?? null,
                modelUsage: modelUsage ?? null,
                agentTurns: agentTurns ?? null,
                setupMs: setupMs ?? null,
                summary: summary ?? null,
                answer: answer ?? null,
                failureKind: failureKind ?? null,
                failureCause: failureCause ?? null,
                evidence: evidence ?? null,
            });
            const verdict = options.verdict ?? 'ok';
            return verdict === 'ok'
                ? { result: 'ok', threadDone: options.threadDone ?? false, reclaimId: options.reclaimId ?? null }
                : { result: verdict };
        },
        async stageConclusion() {
            boom();
            return { result: options.verdict ?? 'ok' };
        },
        async writePhaseCheckpoint() {
            boom();
            return { result: 'ok' };
        },
        async readPhaseCheckpoints() {
            boom();
            return { result: 'ok', checkpoints: [] };
        },
        async writeGateRun() {
            boom();
            return { result: 'ok' };
        },
        async readGateRuns() {
            boom();
            return { result: 'ok', runs: [] };
        },
        async writeFinishPass() {
            boom();
            return { result: 'ok' };
        },
        async readFinishRounds() {
            boom();
            return { result: 'ok', failedRounds: 0 };
        },
        async writePrOperation() {
            boom();
            return { result: 'ok' };
        },
        async ingestTranscriptTools() {
            boom();
            return { result: 'ok', written: 0 };
        },
        async gates(id, _token, results) {
            boom();
            stub.gatesReported.push({ id, results });
            return options.verdict ?? 'ok';
        },
        async get() {
            boom();
            return options.job ?? null;
        },
        async treeBudget() {
            boom();
            return options.treeBudget ?? null;
        },
        async tree(id, callerRootId) {
            boom();
            stub.treesRead.push({ id, callerRootId });
            return options.tree ?? null;
        },
        async relationToTask() {
            // A person's read is never judged; a task caller's is, and a test says how.
            if (options.relation === 'fail') throw storeOutage('relation read failed');
            if (options.relation === undefined) throw new Error('relationToTask is not stubbed');
            return options.relation;
        },
        async artifactVersion() {
            throw new Error('artifactVersion is not stubbed: routes.artifact-versions.test.ts covers it');
        },
        async artifactContent() {
            throw new Error('artifactContent is not stubbed: routes.attachment-content.test.ts covers it');
        },
        async publishArtifact() {
            throw new Error('publishArtifact is not stubbed: the database suites cover it');
        },
        async publishArtifactLeased() {
            throw new Error('publishArtifactLeased is not stubbed: the database suites cover it');
        },
        async submitResult() {
            throw new Error('submitResult is not stubbed: routes.artifact-versions.test.ts covers it');
        },
        async requestResult() {
            throw new Error('requestResult is not stubbed: routes.artifact-versions.test.ts covers it');
        },
        async submitResultLeased() {
            throw new Error('submitResultLeased is not stubbed: routes.artifact-versions.test.ts covers it');
        },
        async registerWait() {
            throw new Error('registerWait is not stubbed: the database suites cover it');
        },
        async waitForSettle(id, timeoutMs) {
            boom();
            stub.waits.push({ id, timeoutMs });
            const answer = options.waitFor ?? (async () => outcomeOf('terminal'));
            return answer(id, timeoutMs);
        },
        async thread() {
            boom();
            return options.thread ?? null;
        },
        async taskJobIds(id) {
            boom();
            return options.taskJobs ?? [id];
        },
        async activityRecords(jobIds) {
            boom();
            stub.recordsRead.push([...jobIds]);
            return options.records ?? { gateRuns: [], reusedGates: [], prOperations: [], toolEvents: [] };
        },
        async recordStartRevision() {
            boom();
            return { result: 'ok' };
        },
        async subtaskDefaultsOf() {
            boom();
            return { repo: null, executor: null, executorScope: null, agentModel: null, baseBranch: null };
        },
        async recordSourceVolume() {
            boom();
            return { result: 'ok', state: 'recorded' };
        },
        async recordSourceFingerprint(_id, _lease, fingerprint) {
            boom();
            return { result: 'ok', fingerprint };
        },
        async createSubtask() {
            boom();
            return { id: 'subtask-id' };
        },
        async recordedCreateOf() {
            boom();
            return null;
        },
        async list(filter) {
            boom();
            stub.listed.push(filter);
            return options.job ? [options.job] : [];
        },
        async listTasks() {
            boom();
            return {
                navigation: { counts: { running: 0, review: 0, past: 0, archived: 0 }, running: [], review: [] },
                page: { items: [], nextCursor: null },
            };
        },
        async listTaskTrees() {
            boom();
            return {
                navigation: {
                    counts: { running: 0, review: 0, past: 0, archived: 0 },
                    running: [],
                    review: [],
                    open: null,
                },
                asking: { total: 0, items: [] },
                page: { items: [], nextCursor: null },
            };
        },
        async closeMergedPr() {
            boom();
            return { outcome: 'applied', closedRoots: 0 };
        },
        async invokeAgent() {
            boom();
            return { kind: 'refused', status: 404, code: ERROR_CODES.UNKNOWN_AGENT, message: 'No such agent' };
        },
        async invocationByKey() {
            boom();
            return null;
        },
        async invocationOf() {
            boom();
            return null;
        },
        async invocationsOf() {
            boom();
            return [];
        },
        async openAgentLinks() {
            boom();
            return [];
        },
        async followUpAgent() {
            boom();
            return { kind: 'not_linked' };
        },
    };
    return stub;
}

/** The repository every create in this file targets: the board tracks it unless a test says otherwise. */
const TRACKED = { owner: 'acme', name: 'web' };

async function harnessWith(
    jobs?: StoreStub,
    workflows?: WorkflowStore,
    telemetry = stubTelemetryClient(),
    repos: RepoSource = staticRepoSource([TRACKED, { owner: 'owner', name: 'name' }])
) {
    const config = testConfig();
    const instance = await buildJobsApp({
        config,
        orgs: staticRegistry({ config, jobs, workflows, telemetry, repos }),
    });
    track(instance);
    return instance;
}

const post = (instance: FastifyInstance, url: string, payload: unknown) =>
    instance.inject({ method: 'POST', url, payload: payload as object });

const patch = (instance: FastifyInstance, url: string, payload: unknown) =>
    instance.inject({ method: 'PATCH', url, payload: payload as object });

/**
 * A github-mode harness whose registry lists one organization PER board stub — the shape a worker
 * claim actually sees: the shared secret authenticates the driver, not an org, so the poll is
 * offered every org's queue in the registry's order.
 */
async function harnessOfBoards(boards: readonly (readonly [string, StoreStub])[]) {
    const config = testConfig({ auth: githubAuth() });
    const runtimes = new Map<string, OrgRuntime>(
        boards.map(([orgId, jobs]): [string, OrgRuntime] => {
            const repos = staticRepoSource([]);
            const telemetry = stubTelemetryClient();
            return [
                orgId,
                { orgId, repos, telemetry, service: createStatsService({ config, repos, telemetry }), jobs },
            ];
        })
    );
    const instance = await buildJobsApp({
        config,
        auth: memoryAuthStore(),
        driverCredentials: testDriverCredentials,
        orgs: {
            for: async (orgId) => runtimes.get(orgId) ?? null,
            list: async () => boards.map(([orgId]) => ({ id: orgId, name: orgId, installationId: null })),
            warmAll: async () => {},
            followPrs: async () => {},
        },
    });
    track(instance);
    return instance;
}

/** The worker's credential: a pool driver credential, so the poll names no org and reaches every board. */
const postAsWorker = (instance: FastifyInstance, url: string, payload: unknown) =>
    instance.inject({
        method: 'POST',
        url,
        payload: payload as object,
        headers: { authorization: `Bearer ${TEST_DRIVER_CREDENTIAL}` },
    });

describe('POST /api/jobs', () => {
    it('queues a command', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, '/api/jobs', { repo: 'acme/web', command: 'claude -p "fix the build"' });

        expect(response.statusCode).toBe(201);
        expect(response.json()).toEqual({ id: ID, status: 'queued' });
        expect(store.commands).toEqual(['claude -p "fix the build"']);
    });

    it.each([
        ['a missing command', {}],
        ['an empty command', { command: '' }],
        ['whitespace only', { command: '   ' }],
        ['a non-string command', { command: 42 }],
        ['an oversized command', { command: 'x'.repeat(16_385) }],
    ])('refuses %s', async (_label, payload) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, '/api/jobs', payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_COMMAND');
    });

    it('queues a command with a repository and an executor', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, '/api/jobs', {
            command: 'claude -p "fix the build"',
            repo: 'acme/web',
            executor: 'main',
        });

        expect(response.statusCode).toBe(201);
        expect(response.json()).toEqual({ id: ID, status: 'queued' });
        expect(store.created).toEqual([
            {
                command: 'claude -p "fix the build"',
                createdBy: null,
                repo: 'acme/web',
                executor: 'main',
                executorScope: 'user',
            },
        ]);
    });

    it('records no executor when the body has none', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, '/api/jobs', { repo: 'acme/web', command: 'echo hi' });

        expect(response.statusCode).toBe(201);
        expect(store.created).toEqual([
            { command: 'echo hi', createdBy: null, repo: 'acme/web', executor: null, executorScope: 'user' },
        ]);
    });

    // Absent and explicit null are the same "not given" for the executor — JSON null is what a
    // client that clears a dropdown sends.
    it('takes an explicit null executor as not given', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, '/api/jobs', {
            command: 'echo hi',
            repo: 'acme/web',
            executor: null,
        });

        expect(response.statusCode).toBe(201);
        expect(store.created).toEqual([
            { command: 'echo hi', createdBy: null, repo: 'acme/web', executor: null, executorScope: 'user' },
        ]);
    });

    it.each([
        ['absent', { command: 'echo hi' }],
        ['null', { command: 'echo hi', repo: null }],
    ])('queues a repository-free create whose repo is %s (201, repo null)', async (_label, payload) => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, '/api/jobs', payload);

        expect(response.statusCode).toBe(201);
        expect(store.created).toHaveLength(1);
        expect(store.created[0]).toMatchObject({ repo: null });
    });

    it('refuses baseBranch on a repository-free create with 400 BAD_BASE_BRANCH, queueing nothing', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, '/api/jobs', { command: 'echo hi', baseBranch: 'main' });

        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_BASE_BRANCH');
        expect(response.json().error).toBe('baseBranch requires a repo');
        expect(store.created).toEqual([]);
    });

    it('queues a create on a tracked repository with no selection row (201)', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, '/api/jobs', { command: 'echo hi', repo: 'acme/web' });

        expect(response.statusCode).toBe(201);
        expect(store.created).toHaveLength(1);
    });

    it('refuses a create on an untracked repository with 400 UNKNOWN_REPO, writing nothing', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, '/api/jobs', { command: 'echo hi', repo: 'acme/other' });

        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('UNKNOWN_REPO');
        expect(store.created).toEqual([]);
    });

    it('answers 503, never UNKNOWN_REPO, while the repo list read has failed and the list is empty', async () => {
        const store = stubStore();
        const repos = staticRepoSource([], { error: 'database down' });
        const instance = await harnessWith(store, undefined, stubTelemetryClient(), repos);

        const response = await post(instance, '/api/jobs', { command: 'echo hi', repo: 'acme/web' });

        expect(response.statusCode).toBe(503);
        expect(response.json().code).toBe('UNAVAILABLE');
        expect(store.created).toEqual([]);
    });

    it('answers 503, not UNKNOWN_REPO, for a repo missing from a stale list while lastError is set', async () => {
        const store = stubStore();
        const repos = staticRepoSource([TRACKED], { error: 'refresh failed' });
        const instance = await harnessWith(store, undefined, stubTelemetryClient(), repos);

        const response = await post(instance, '/api/jobs', { command: 'echo hi', repo: 'acme/other' });

        expect(response.statusCode).toBe(503);
        expect(response.json().code).toBe('UNAVAILABLE');
        expect(store.created).toEqual([]);
    });

    it('accepts a repo that became visible after the cached read: one invalidate, then 201', async () => {
        const store = stubStore();
        const base = staticRepoSource([TRACKED]);
        let fresh = false;
        const visible = [
            { ...TRACKED, private: false, defaultBranch: null, pushedAt: null },
            { owner: 'acme', name: 'late', private: false, defaultBranch: null, pushedAt: null },
        ];
        const repos: StaticRepoSource = {
            ...base,
            detail: async () => ({
                repos: fresh ? visible : (await base.detail()).repos,
                installation: null,
                error: null,
            }),
            invalidate: () => {
                fresh = true;
                base.invalidate();
            },
        };
        const instance = await harnessWith(store, undefined, stubTelemetryClient(), repos);

        const response = await post(instance, '/api/jobs', { command: 'echo hi', repo: 'acme/late' });

        expect(response.statusCode).toBe(201);
        expect(base.invalidations()).toBe(1);
    });

    it('stamps the organization scope beside the executor label (issue 391)', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'echo hi',
            executor: 'team-runner',
            executorScope: 'org',
        });

        expect(response.statusCode).toBe(201);
        expect(store.created).toEqual([
            {
                command: 'echo hi',
                createdBy: null,
                repo: 'acme/web',
                executor: 'team-runner',
                executorScope: 'org',
            },
        ]);
    });

    it.each([
        ['a scope outside the pair', 'repo'],
        ['a non-string scope', 7],
    ])('refuses %s as executorScope', async (_label, executorScope) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'echo hi',
            executor: 'x',
            executorScope,
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_EXECUTOR_SCOPE');
    });

    it.each([
        ['an empty model', ''],
        ['a whitespace-only model', '   '],
        ['a model over 200 characters', 'm'.repeat(201)],
        ['a non-string model', 7],
    ])('refuses %s with 400 and queues nothing', async (_label, model) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, '/api/jobs', { repo: 'acme/web', command: 'echo hi', model });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_BODY');
        expect(store.created).toEqual([]);
    });

    it('hands a chosen model to the store as the task model', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, '/api/jobs', { repo: 'acme/web', command: 'echo hi', model: 'm-200' });
        expect(response.statusCode).toBe(201);
        expect(store.created[0]?.agentModel).toBe('m-200');
    });

    it.each([
        ['a repo without an owner', 'web'],
        ['a repo with three segments', 'acme/web/extra'],
        ['a repo with an empty name', 'acme/'],
        ['a repo whose owner starts with "-"', '-weird/web'],
        ['a repo whose name is ".."', 'acme/..'],
        ['an oversized repo owner', `${'x'.repeat(101)}/web`],
        ['a non-string repo', 42],
    ])('refuses %s', async (_label, repo) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, '/api/jobs', { command: 'echo hi', repo });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_REPO');
    });

    it.each([
        ['an empty executor', ''],
        ['an executor with a path separator', 'a/b'],
        ['an executor starting with "."', '.hidden'],
        ['a non-string executor', 7],
    ])('refuses %s', async (_label, executor) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, '/api/jobs', { repo: 'acme/web', command: 'echo hi', executor });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_EXECUTOR');
    });
});

/**
 * The in-memory workflow-store double: what the resolution tests need is which methods the route
 * called with which arguments, and one resolvable record. The store's real rules live in
 * server/test-db/workflow-store.test.ts.
 */
function stubWorkflows(options: { found?: WorkflowRecord | null; definition?: WorkflowDefinition } = {}) {
    const definition: WorkflowDefinition = options.definition ?? {
        entry: 'implement',
        params: [],
        nodes: [{ name: 'implement', kind: 'agent', session: 'resume', prompt: 'work', publish: true }],
        edges: [],
    };
    const record: WorkflowRecord = {
        id: 'wf-1',
        name: 'fix-issue',
        scope: 'org',
        userId: null,
        repo: null,
        params: definition.params,
        createdAt: '2026-09-15T00:00:00.000Z',
        updatedAt: '2026-09-15T00:00:00.000Z',
        definition,
    };
    const calls = { findByName: [] as string[] };
    return {
        calls,
        record: options.found === undefined ? record : options.found,
        async create() {
            return { id: 'wf-x' };
        },
        async listVisible() {
            return [];
        },
        async get() {
            return null;
        },
        async remove() {
            return true;
        },
        async findByName(name: string) {
            calls.findByName.push(name);
            return options.found === undefined ? record : options.found;
        },
    } as unknown as WorkflowStore & { calls: typeof calls; record: WorkflowRecord | null };
}

describe('POST /api/jobs workflow resolution', () => {
    it('refuses a workflow on a repository-free create with 400 BAD_WORKFLOW, queueing nothing', async () => {
        const jobs = stubStore();
        const workflows = stubWorkflows();
        const instance = await harnessWith(jobs, workflows);

        const response = await post(instance, '/api/jobs', { command: 'fix it', workflow: 'fix-issue' });

        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_WORKFLOW');
        expect(response.json().error).toBe('a workflow needs a repository: name repo, or omit workflow');
        expect(workflows.calls.findByName).toEqual([]);
        expect(jobs.created).toEqual([]);
    });

    it('freezes the resolved definition onto the create when the body names a workflow', async () => {
        const jobs = stubStore();
        const workflows = stubWorkflows();
        const instance = await harnessWith(jobs, workflows);

        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'fix it',
            workflow: 'fix-issue',
        });

        expect(response.statusCode).toBe(201);
        expect(workflows.calls.findByName).toEqual(['fix-issue']);
        expect(jobs.workflowTargets).toEqual([
            { id: 'wf-1', name: 'fix-issue', node: 'implement', snapshot: workflows.record!.definition, params: {} },
        ]);
        // The root command IS the interpolated entry prompt — a workflow task launches its entry
        // node, not the raw chat line.
        expect(jobs.commands).toEqual(['work']);
    });

    it('refuses an unknown workflow name with a named error and queues nothing', async () => {
        const jobs = stubStore();
        const workflows = stubWorkflows({ found: null });
        const instance = await harnessWith(jobs, workflows);

        const response = await post(instance, '/api/jobs', { repo: 'acme/web', command: 'fix it', workflow: 'ghost' });

        expect(response.statusCode).toBe(404);
        expect(response.json().code).toBe('UNKNOWN_WORKFLOW');
        expect(jobs.created).toEqual([]);
    });

    // Objective mode: a body without a workflow field resolves nothing — the named
    // workflow store is not read, no workflow target reaches the store, and the command is raw.
    it('creates an objective-mode task with the raw command, reading no workflows, when the body names none', async () => {
        const jobs = stubStore();
        const workflows = stubWorkflows();
        const instance = await harnessWith(jobs, workflows);

        const response = await post(instance, '/api/jobs', { command: 'echo hi', repo: 'acme/web' });

        expect(response.statusCode).toBe(201);
        expect(workflows.calls.findByName).toEqual([]);
        expect(jobs.workflowTargets).toEqual([]);
        expect(jobs.commands).toEqual(['echo hi']);
    });

    it('ignores a legacy defaultWorkflow body field: still objective mode, no workflow target', async () => {
        const jobs = stubStore();
        const instance = await harnessWith(jobs, stubWorkflows());

        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'echo hi',
            defaultWorkflow: { reviewReconciliation: true, mergeConflictAutofix: true },
        });

        expect(response.statusCode).toBe(201);
        expect(jobs.workflowTargets).toEqual([]);
        expect(jobs.commands).toEqual(['echo hi']);
    });
});

describe('POST /api/jobs skill selection', () => {
    it('forwards the selected skills to the store', async () => {
        const jobs = stubStore();
        const instance = await harnessWith(jobs, stubWorkflows());

        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'echo hi',
            skills: ['factory-github', 'factory-jira'],
        });

        expect(response.statusCode).toBe(201);
        expect(jobs.skillSelections).toEqual([['factory-github', 'factory-jira']]);
    });

    it('forwards no skills when the body names none', async () => {
        const jobs = stubStore();
        const instance = await harnessWith(jobs, stubWorkflows());

        await post(instance, '/api/jobs', { repo: 'acme/web', command: 'echo hi' });
        await post(instance, '/api/jobs', { repo: 'acme/web', command: 'echo hi', skills: null });

        expect(jobs.skillSelections).toEqual([[], []]);
    });

    const readOf =
        (...names: string[]) =>
        async () => ({
            revision: 'sha',
            skills: names.map((name) => ({ name, description: 'd' })),
            unreadable: [] as string[],
            complete: true,
        });
    const harnessReading = async (jobs: StoreStub, repoSkills: ReturnType<typeof readOf>) => {
        const config = testConfig();
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({
                config,
                jobs,
                workflows: stubWorkflows(),
                telemetry: stubTelemetryClient(),
                repos: staticRepoSource([TRACKED]),
                repoSkills,
            }),
        });
        track(instance);
        return instance;
    };
    const createWith = (instance: FastifyInstance, extra: object = {}) =>
        post(instance, '/api/jobs', { repo: 'acme/web', command: 'echo hi', skills: ['repo-only'], ...extra });

    it('accepts a name the repository ships, read at the task base branch', async () => {
        const jobs = stubStore();
        const reads: unknown[] = [];
        const instance = await harnessReading(jobs, async (...args) => {
            reads.push(args.slice(0, 3));
            return readOf('repo-only')();
        });
        const response = await createWith(instance, { baseBranch: 'dev' });
        expect(response.statusCode).toBe(201);
        expect(jobs.skillSelections).toEqual([['repo-only']]);
        // No executor store: nothing resolves, the task runs claude, and claude scans `.claude/skills`.
        expect(reads).toEqual([['acme/web', 'dev', ['.claude/skills']]]);
    });

    it('accepts when the repository read fails: an unconfirmed read is no verdict', async () => {
        const jobs = stubStore();
        const instance = await harnessReading(jobs, async () => {
            throw new Error('github is down');
        });
        expect((await createWith(instance)).statusCode).toBe(201);
        expect(jobs.skillSelections).toEqual([['repo-only']]);
    });

    it('accepts when the board cannot read repository skills at all', async () => {
        const jobs = stubStore();
        const instance = await harnessWith(jobs, stubWorkflows());
        expect((await createWith(instance)).statusCode).toBe(201);
    });

    it('accepts a name whose directory the repository read could not parse', async () => {
        const jobs = stubStore();
        const instance = await harnessReading(jobs, async () => ({
            revision: 'sha',
            skills: [],
            unreadable: ['repo-only'],
            complete: true,
        }));
        expect((await createWith(instance)).statusCode).toBe(201);
    });

    it('accepts a name missing from a cut listing: a truncated read is no verdict', async () => {
        const jobs = stubStore();
        const instance = await harnessReading(jobs, async () => ({
            revision: 'sha',
            skills: [{ name: 'another', description: 'd' }],
            unreadable: [],
            complete: false,
        }));
        expect((await createWith(instance)).statusCode).toBe(201);
        expect(jobs.skillSelections).toEqual([['repo-only']]);
    });

    it('refuses a name a successful repository read lacks, queueing nothing', async () => {
        const jobs = stubStore();
        const instance = await harnessReading(jobs, readOf('another'));
        const response = await createWith(instance);
        expect(response.statusCode).toBe(404);
        expect(response.json().code).toBe('UNKNOWN_SKILL');
        expect(response.json().error).toContain('"repo-only"');
        expect(jobs.created).toEqual([]);
    });

    it('does not read the repository when every name is a built-in', async () => {
        const jobs = stubStore();
        let reads = 0;
        const instance = await harnessReading(jobs, async () => {
            reads += 1;
            return readOf()();
        });
        expect((await createWith(instance, { skills: ['factory-jira'] })).statusCode).toBe(201);
        expect(reads).toBe(0);
    });

    it('refuses an unknown skill with a named, actionable error and queues nothing', async () => {
        const jobs = stubStore();
        const instance = await harnessReading(jobs, readOf());

        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'echo hi',
            skills: ['factory-github', 'ghost'],
        });

        expect(response.statusCode).toBe(404);
        expect(response.json().code).toBe('UNKNOWN_SKILL');
        expect(response.json().error).toContain('"ghost"');
        expect(response.json().error).toContain('installed: ');
        expect(jobs.created).toEqual([]);
    });

    it.each([
        ['a string', 'github'],
        ['a non-string entry', ['github', 7]],
        ['a malformed name', ['Not A Skill']],
        ['a repeated name', ['github', 'github']],
        ['too many names', Array.from({ length: 17 }, (_, i) => `skill-${i}`)],
    ])('refuses %s as BAD_SKILLS and queues nothing', async (_label, skills) => {
        const jobs = stubStore();
        const instance = await harnessWith(jobs, stubWorkflows());

        const response = await post(instance, '/api/jobs', { repo: 'acme/web', command: 'echo hi', skills });

        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_SKILLS');
        expect(jobs.created).toEqual([]);
    });
});

describe('POST /api/jobs workflow parameters', () => {
    const parammedDefinition: WorkflowDefinition = {
        entry: 'fetch',
        params: [{ name: 'issue', pattern: '#\\d+' }],
        nodes: [
            {
                name: 'fetch',
                kind: 'agent',
                session: 'resume',
                prompt: 'fetch {{param.issue}}\n\nasked: {{command}}',
            },
            { name: 'work', kind: 'agent', session: 'resume', prompt: 'work', publish: true },
        ],
        edges: [{ from: 'fetch', to: 'work', when: 'succeeded' }],
    };

    const boot = async () => {
        const jobs = stubStore();
        const workflows = stubWorkflows({ definition: parammedDefinition });
        const instance = await harnessWith(jobs, workflows);
        return { jobs, instance };
    };

    it('refuses a missing required param with BAD_WORKFLOW_PARAMS and queues nothing', async () => {
        const { jobs, instance } = await boot();
        // Exactly the issue's repro: "fix the bug" with fix-issue selected used to launch.
        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'fix the login bug',
            workflow: 'fix-issue',
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_WORKFLOW_PARAMS');
        expect(jobs.created).toEqual([]);
    });

    it('refuses a malformed param value with BAD_WORKFLOW_PARAMS', async () => {
        const { jobs, instance } = await boot();
        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'fix the login bug',
            workflow: 'fix-issue',
            workflowParams: { issue: '42' },
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_WORKFLOW_PARAMS');
        expect(jobs.created).toEqual([]);
    });

    it('refuses workflowParams sent with no workflow resolved at all', async () => {
        const jobs = stubStore();
        const workflows = stubWorkflows({ found: null });
        const instance = await harnessWith(jobs, workflows);
        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'echo hi',
            workflowParams: { issue: '#42' },
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_WORKFLOW_PARAMS');
        expect(jobs.created).toEqual([]);
    });

    it('builds the root command from the entry prompt, carrying the param and the member command', async () => {
        const { jobs, instance } = await boot();
        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'fix the login bug',
            workflow: 'fix-issue',
            workflowParams: { issue: '#127' },
        });
        expect(response.statusCode).toBe(201);
        expect(jobs.commands).toEqual(['fetch #127\n\nasked: fix the login bug']);
        expect(jobs.workflowTargets).toEqual([
            { id: 'wf-1', name: 'fix-issue', node: 'fetch', snapshot: parammedDefinition, params: { issue: '#127' } },
        ]);
    });

    it('stamps the RESOLVED record name — a client-supplied workflowName has no authority', async () => {
        const jobs = stubStore();
        const workflows = stubWorkflows({ definition: parammedDefinition });
        const instance = await harnessWith(jobs, workflows);

        const forged = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'fix the login bug',
            workflow: 'fix-issue',
            workflowParams: { issue: '#127' },
            workflowName: 'forged',
        });
        expect(forged.statusCode).toBe(201);
        // The name came off the record the store resolved, never off the body.
        expect(jobs.workflowTargets[0]!.name).toBe('fix-issue');

        // A body naming no workflow ignores a client-supplied workflowName entirely: objective
        // mode, no workflow target at all.
        const ghost = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'echo hi',
            workflowName: 'ghost',
        });
        expect(ghost.statusCode).toBe(201);
        expect(jobs.workflowTargets).toHaveLength(1);
    });

    it('refuses an interpolated root command over the cap with BAD_COMMAND', async () => {
        const jobs = stubStore();
        const workflows = stubWorkflows({
            definition: {
                entry: 'a',
                params: [],
                nodes: [{ name: 'a', kind: 'agent', session: 'resume', prompt: '{{command}}!', publish: true }],
                edges: [],
            },
        });
        const instance = await harnessWith(jobs, workflows);
        // The raw command is under the cap; the filled entry prompt is not.
        const response = await post(instance, '/api/jobs', {
            repo: 'acme/web',
            command: 'x'.repeat(16_384),
            workflow: 'fix-issue',
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_COMMAND');
        expect(jobs.created).toEqual([]);
    });
});

describe('POST /api/jobs/claim', () => {
    const claim = makeClaim({ id: ID, command: 'echo hi', leaseToken: TOKEN });

    it('hands out the job with its lease token', async () => {
        const instance = await harnessWith(stubStore({ claim }));
        const response = await post(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(claim);
    });

    it('stamps the claim with the board’s commit identity, and sends none without a provider', async () => {
        const config = testConfig();
        const gitIdentity = async () => ({ name: 'acme[bot]', email: '9+acme[bot]@users.noreply.github.com' });
        const withIdentity = track(
            await buildJobsApp({ config, orgs: staticRegistry({ config, jobs: stubStore({ claim }) }), gitIdentity })
        );
        const stamped = await post(withIdentity, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(stamped.json()).toEqual({
            ...claim,
            gitIdentity: { name: 'acme[bot]', email: '9+acme[bot]@users.noreply.github.com' },
        });

        const bare = await harnessWith(stubStore({ claim }));
        const plain = await post(bare, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(plain.json()).not.toHaveProperty('gitIdentity');
    });

    // The claim's env is the board's business, resolved in the store, and the route must not
    // reshape it — the driver forwards exactly what it is handed. The route reshapes only a Claude Code claim that
    // carries a gateway token (`withoutModelRoute`).
    it('tells the store whether the driver knows a read-only run: only an explicit true does', async () => {
        for (const [said, told] of [
            [{ readOnlyRuns: true }, true],
            [{}, false],
            [{ readOnlyRuns: false }, false],
            [{ readOnlyRuns: 'true' }, false],
            [{ readOnlyRuns: 1 }, false],
        ] as const) {
            const claimed: unknown[][] = [];
            const instance = await harnessWith(stubStore({ claim, claimed }));
            await post(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300, ...said });
            expect(claimed).toEqual([['w1', 300, expect.objectContaining({ readOnlyRuns: told })]]);
        }
    });

    it('tells the store whether the driver can mount a source: only an explicit true counts, as for a read-only run', async () => {
        for (const [said, told] of [
            [{ subtasks: true }, true],
            [{}, false],
            [{ subtasks: false }, false],
            [{ subtasks: 'true' }, false],
            [{ subtasks: 1 }, false],
        ] as const) {
            const claimed: unknown[][] = [];
            const instance = await harnessWith(stubStore({ claim, claimed }));
            await post(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300, ...said });
            expect(claimed).toEqual([['w1', 300, expect.objectContaining({ subtasks: told })]]);
        }
    });

    it('claims subtasks of the named askers only, and tells the store which', async () => {
        const claimed: unknown[][] = [];
        const instance = await harnessWith(stubStore({ claim, claimed }));
        const askers = [ID];
        const response = await post(instance, '/api/jobs/claim-subtask', {
            worker: 'w1',
            leaseSeconds: 300,
            readOnlyRuns: true,
            subtasks: true,
            askers,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(claim);
        expect(claimed).toEqual([['w1', 300, expect.objectContaining({ readOnlyRuns: true, subtasks: true, askers })]]);
    });

    it('stamps a subtask claim with the board’s commit identity, as every claim is', async () => {
        const config = testConfig();
        const gitIdentity = async () => ({ name: 'acme[bot]', email: '9+acme[bot]@users.noreply.github.com' });
        const withIdentity = track(
            await buildJobsApp({ config, orgs: staticRegistry({ config, jobs: stubStore({ claim }) }), gitIdentity })
        );
        const stamped = await post(withIdentity, '/api/jobs/claim-subtask', {
            worker: 'w1',
            leaseSeconds: 300,
            readOnlyRuns: true,
            subtasks: true,
            askers: [ID],
        });
        expect(stamped.json()).toEqual({
            ...claim,
            gitIdentity: { name: 'acme[bot]', email: '9+acme[bot]@users.noreply.github.com' },
        });
    });

    it('refuses no askers, too many or a malformed id on the subtask claim with a 400', async () => {
        const claimed: unknown[][] = [];
        const instance = await harnessWith(stubStore({ claim, claimed }));
        const base = { worker: 'w1', leaseSeconds: 300, readOnlyRuns: true, subtasks: true };
        for (const askers of [
            undefined,
            null,
            [],
            'x',
            ['not-a-uuid'],
            [ID, 7],
            Array.from({ length: 101 }, () => ID),
        ]) {
            const response = await post(instance, '/api/jobs/claim-subtask', { ...base, askers });
            expect(response.statusCode).toBe(400);
        }
        expect(claimed).toEqual([]);
    });

    it('lets a task with a repository start a task in its own repository only, and a subtask in the same way', async () => {
        const caller = (kind: 'coordinator' | 'task', delegation = true): Caller => ({
            ...memoryAuthStore().seedMember('org-a', 'octocat', 'member'),
            scopes: ['factory:read', 'factory:write'],
            task: { jobId: ID, rootJobId: ID, claimSeq: 1, kind, delegation },
        });
        const config = testConfig({ auth: githubAuth() });
        const created: { repo: string | null }[] = [];
        const subtasks: { repo: string | null }[] = [];
        let own: { repo: string | null } | null | Error = { repo: 'acme/web' };
        const jobs = stubStore({});
        jobs.subtaskDefaultsOf = async () => {
            if (own instanceof Error) throw own;
            return own && { ...own, executor: null, executorScope: null, agentModel: null, baseBranch: null };
        };
        jobs.create = (async (_command: string, _by: string | null, target: { repo: string | null }) => {
            created.push(target);
            return { id: OTHER_ID, status: 'queued' };
        }) as never;
        jobs.createSubtask = (async (_command: string, _by: string | null, target: { repo: string | null }) => {
            subtasks.push(target);
            return { id: OTHER_ID, status: 'queued' };
        }) as never;
        const instance = track(
            await buildJobsApp({
                config,
                auth: memoryAuthStore(),
                orgs: staticRegistry({ config, jobs, repos: staticRepoSource([TRACKED]) }),
            })
        );
        const as = (who: Caller, url: string, payload: object = {}) =>
            instance.inject({
                Request: bridgedRequestClass(who as never),
                method: 'POST',
                url,
                payload: { command: 'do it', ...payload },
            });
        const message = ownRepositoryMessage('acme/web');
        // Its own repository: the root's spelling reaches the store, whatever case the caller used.
        expect((await as(caller('task'), '/api/jobs', { repo: 'acme/web' })).statusCode).toBe(201);
        expect((await as(caller('task'), '/api/jobs', { repo: 'ACME/Web' })).statusCode).toBe(201);
        expect(created.map((t) => t.repo)).toEqual(['acme/web', 'acme/web']);
        // Another repository or none: refused with what is allowed, and nothing is created.
        for (const payload of [{ repo: 'acme/other' }, {}, { repo: null }]) {
            const refused = await as(caller('task'), '/api/jobs', payload);
            expect(refused.statusCode).toBe(403);
            expect(refused.json()).toMatchObject({ code: 'FORBIDDEN', error: message });
        }
        expect(created).toHaveLength(2);
        // An unconfirmed read of its repository starts nothing.
        for (own of [Object.assign(new Error('down'), { code: 'ECONNREFUSED' }), null, { repo: null }]) {
            expect((await as(caller('task'), '/api/jobs', { repo: 'acme/web' })).statusCode).toBe(503);
        }
        expect(created).toHaveLength(2);
        own = { repo: 'acme/web' };
        // Delegation off covers a repository task; a subtask is not turned off by it.
        const off = await as(caller('task', false), '/api/jobs', { repo: 'acme/web' });
        expect(off.statusCode).toBe(403);
        expect(off.json()).toMatchObject({ code: 'DELEGATION_DISABLED' });
        expect((await as(caller('task', false), '/api/jobs/subtasks')).statusCode).toBe(201);
        // A subtask: the other case passes and is stored as the root spells it; another repository is refused alike.
        expect((await as(caller('task'), '/api/jobs/subtasks', { repo: 'ACME/web' })).statusCode).toBe(201);
        expect(subtasks.map((t) => t.repo)).toEqual(['acme/web', 'acme/web']);
        const other = await as(caller('task'), '/api/jobs/subtasks', { repo: 'acme/other' });
        expect(other.statusCode).toBe(403);
        expect(other.json()).toMatchObject({ error: message });
        // A person has no volume for a subtask to read.
        const person = await as({ ...caller('task'), task: undefined }, '/api/jobs/subtasks');
        expect(person.statusCode).toBe(403);
        expect(person.json()).toMatchObject({ error: SUBTASK_CALLER_MESSAGE });
    });

    it('registers a wait only for a running task: a person is refused, a bad body is 400, a refused id keeps its status', async () => {
        const jobs = stubStore({});
        const asked: unknown[] = [];
        jobs.registerWait = async (input) => {
            asked.push(input);
            if (input.requestIds[0] === OTHER_ID)
                throw new WaitRefusedError('subtask', 'it is a subtask: use wait_task');
            return { result: 'waiting', waitId: 'w-1', deadlineAt: '2026-01-02T00:00:00.000Z', answers: [] };
        };
        const config = testConfig({ auth: githubAuth() });
        const instance = track(
            await buildJobsApp({ config, auth: memoryAuthStore(), orgs: staticRegistry({ config, jobs }) })
        );
        const coordinator: Caller = {
            ...memoryAuthStore().seedMember('org-a', 'octocat', 'member'),
            scopes: ['factory:read', 'factory:write'],
            task: { jobId: ID, rootJobId: ID, claimSeq: 1, kind: 'coordinator', delegation: true },
        };
        const as = (who: Caller, payload: object) =>
            instance.inject({
                Request: bridgedRequestClass(who as never),
                method: 'POST',
                url: '/api/waits',
                payload,
            });
        const person = await as({ ...coordinator, task: undefined }, { requestIds: [ID] });
        expect(person.statusCode).toBe(403);
        expect(asked).toEqual([]);
        // A task with a repository registers a wait as a coordinator does.
        const repositoryTask = { ...coordinator, task: { ...coordinator.task!, kind: 'task' as const } };
        expect((await as(repositoryTask, { requestIds: [ID] })).statusCode).toBe(201);
        expect(asked).toHaveLength(1);
        asked.length = 0;
        expect((await as(coordinator, { requestIds: [] })).statusCode).toBe(400);
        expect((await as(coordinator, { requestIds: [ID, ID] })).statusCode).toBe(400);
        expect((await as(coordinator, { requestIds: [ID], timeoutSeconds: 5 })).statusCode).toBe(400);
        const made = await as(coordinator, { requestIds: [ID] });
        expect(made.statusCode).toBe(201);
        expect(asked).toHaveLength(1);
        const refused = await as(coordinator, { requestIds: [OTHER_ID] });
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({ code: 'WAIT_REQUEST_SUBTASK' });
    });

    it('gives a subtask the caller’s model only on the caller’s own executor', async () => {
        const made: unknown[] = [];
        const jobs = stubStore({});
        jobs.subtaskDefaultsOf = async () => ({
            repo: null,
            executor: 'main',
            executorScope: 'user',
            agentModel: 'm1',
            baseBranch: null,
        });
        jobs.createSubtask = async (_command, _by, target) => {
            made.push(target.agentModel);
            return { id: 'subtask-id' };
        };
        const config = testConfig({ auth: githubAuth() });
        const instance = track(
            await buildJobsApp({ config, auth: memoryAuthStore(), orgs: staticRegistry({ config, jobs }) })
        );
        const caller: Caller = {
            ...memoryAuthStore().seedMember('org-a', 'octocat', 'member'),
            scopes: ['factory:read', 'factory:write'],
            task: { jobId: ID, rootJobId: ID, claimSeq: 1, kind: 'coordinator', delegation: true },
        };
        const ask = (payload: object) =>
            instance.inject({
                Request: bridgedRequestClass(caller as never),
                method: 'POST',
                url: '/api/jobs/subtasks',
                payload,
            });
        expect((await ask({ command: 'look' })).statusCode).toBe(201);
        expect((await ask({ command: 'look', executor: 'other' })).statusCode).toBe(201);
        expect((await ask({ command: 'look', executor: 'other', model: 'm2' })).statusCode).toBe(201);
        expect(made).toEqual(['m1', null, 'm2']);
    });

    /** A subagent of the organization. */
    const PLANNER: OrgSubagentRecord = {
        id: 'planner-id',
        name: 'planner',
        enabled: true,
        version: 3,
        content: '---\nname: planner\n---\nPlan first.\n',
        updatedAt: '2026-01-02T00:00:00.000Z',
        updatedBy: null,
    };

    /** The board of a running coordinator whose repository `acme/web` has the subagent `reviewer`. */
    async function subagentBoard(read: { prompt?: string; fails?: boolean; recorded?: string } = {}) {
        const made: { command: string; target: unknown }[] = [];
        const reads: unknown[] = [];
        const jobs = stubStore({});
        jobs.createSubtask = async (command, _by, target) => {
            made.push({ command, target });
            return { id: 'subtask-id' };
        };
        jobs.recordedCreateOf = async () => read.recorded ?? null;
        jobs.subtaskDefaultsOf = async () => ({
            repo: 'acme/web',
            executor: null,
            executorScope: null,
            agentModel: null,
            baseBranch: null,
        });
        jobs.create = async (command, _by, target) => {
            made.push({ command, target });
            return { id: 'task-id' };
        };
        const config = testConfig({ auth: githubAuth() });
        const orgs = staticRegistry({
            config,
            jobs,
            // Only `list` is read here.
            orgSubagents: { list: async () => [PLANNER] } as unknown as OrgSubagentStore,
            workflows: stubWorkflows(),
            repos: staticRepoSource([{ owner: 'acme', name: 'web' }]),
            repoSubagents: async (repo, branch) => {
                reads.push([repo, branch]);
                if (read.fails) throw new Error('forbidden');
                const prompt = read.prompt ?? 'Look for bugs.';
                const path = '.opencode/agents/reviewer.md';
                const subagent = { name: 'reviewer', description: 'Reviews', model: 'acme/large', permissions: null };
                return { revision: 'c1', subagents: [{ ...subagent, prompt, path }], unreadable: [], complete: true };
            },
        });
        const instance = track(await buildJobsApp({ config, auth: memoryAuthStore(), orgs }));
        const caller: Caller = {
            ...memoryAuthStore().seedMember('org-a', 'octocat', 'member'),
            scopes: ['factory:read', 'factory:write'],
            task: { jobId: ID, rootJobId: ID, claimSeq: 1, kind: 'coordinator', delegation: true },
        };
        const ask = (
            payload: object,
            url = '/api/jobs/subtasks',
            by: Caller = caller,
            headers: Record<string, string> = {}
        ) => instance.inject({ Request: bridgedRequestClass(by as never), method: 'POST', url, headers, payload });
        return { ask, made, reads, caller };
    }

    it('starts a subtask as a subagent of the repository a coordinator names', async () => {
        const { ask, made, reads } = await subagentBoard();
        const started = await ask({ command: 'check it', repo: 'acme/web', subagent: 'reviewer' });
        expect(started.statusCode, started.body).toBe(201);
        const subagent = {
            name: 'reviewer',
            source: 'repo',
            path: '.opencode/agents/reviewer.md',
            revision: 'c1',
            description: 'Reviews',
            model: 'acme/large',
        };
        expect(started.json()).toEqual({ id: 'subtask-id', status: 'queued', subagent });
        expect(reads).toEqual([['acme/web', null]]);
        expect(made).toHaveLength(1);
        expect(made[0]!.command.startsWith('check it\n')).toBe(true);
        expect(made[0]!.command.endsWith('\nLook for bugs.')).toBe(true);
        expect(made[0]!.target).toMatchObject({ repo: 'acme/web' });
        expect((made[0]!.target as { subagent: unknown }).subagent).toEqual(subagent);
    });

    it('starts a subtask and a task as a subagent of the organization, with and without a repository', async () => {
        const { ask, made, reads } = await subagentBoard();
        const kept = { name: 'planner', source: 'org', path: null, revision: 'v3' };
        const subtask = await ask({ command: 'plan it', subagent: 'planner' });
        expect(subtask.statusCode, subtask.body).toBe(201);
        expect(reads).toEqual([]);
        const task = await ask({ command: 'plan it', repo: 'acme/web', subagent: 'planner' }, '/api/jobs');
        expect(task.statusCode, task.body).toBe(201);
        for (const { command, target } of made) {
            expect(command.endsWith('\nPlan first.')).toBe(true);
            expect(target).toMatchObject({ subagent: kept });
        }
        expect(made).toHaveLength(2);
    });

    it('starts no subtask for a subagent it cannot confirm or fit', async () => {
        const named = { command: 'check it', repo: 'acme/web', subagent: 'reviewer' };
        for (const [board, payload, status, code] of [
            [{}, { command: 'check it', subagent: 'reviewer' }, 404, 'UNKNOWN_SUBAGENT'],
            [{}, { ...named, subagent: 'no such' }, 400, 'BAD_SUBAGENT'],
            [{}, { ...named, subagent: 'ghost' }, 404, 'UNKNOWN_SUBAGENT'],
            [{ fails: true }, named, 503, 'UNAVAILABLE'],
            [{ prompt: 'x'.repeat(16_384) }, named, 400, 'SUBAGENT_TOO_LONG'],
        ] as const) {
            const { ask, made } = await subagentBoard(board);
            const refused = await ask(payload);
            expect(refused.statusCode, code).toBe(status);
            expect(refused.json()).toMatchObject({ code });
            expect(made, code).toEqual([]);
        }
    });

    it('answers the first run of a repeated key, subtask or task, although the subagent can no longer be read', async () => {
        const { ask, made, reads, caller } = await subagentBoard({ fails: true, recorded: 'first-run' });
        const key = { 'idempotency-key': 'subagent-key-0001' };
        for (const url of ['/api/jobs/subtasks', '/api/jobs']) {
            const repeated = await ask(
                { command: 'check it', repo: 'acme/web', subagent: 'reviewer' },
                url,
                caller,
                key
            );
            expect(repeated.statusCode, repeated.body).toBe(201);
            expect(repeated.json()).toEqual({ id: 'first-run', status: 'queued' });
            expect(repeated.headers['idempotency-replayed']).toBe('true');
        }
        expect(reads).toEqual([]);
        expect(made).toEqual([]);
    });

    it('accepts a subtask command above 4 KiB', async () => {
        const { ask, made } = await subagentBoard();
        const started = await ask({ command: 'x'.repeat(10_000) });
        expect(started.statusCode, started.body).toBe(201);
        expect(made[0]!.command).toHaveLength(10_000);
    });

    it('creates a task that works as a subagent, read at the branch it starts from', async () => {
        const { ask, made, reads } = await subagentBoard();
        const payload = { command: 'fix it', repo: 'acme/web', baseBranch: 'release', subagent: 'reviewer' };
        const created = await ask(payload, '/api/jobs');
        expect(created.statusCode, created.body).toBe(201);
        expect(created.json()).toMatchObject({ id: 'task-id', status: 'queued', subagent: { name: 'reviewer' } });
        expect(reads).toEqual([['acme/web', 'release']]);
        expect(made[0]!.command.startsWith('fix it\n')).toBe(true);
        expect(made[0]!.command.endsWith('\nLook for bugs.')).toBe(true);
        expect(made[0]!.target).toMatchObject({ subagent: { name: 'reviewer', revision: 'c1' } });
    });

    it('lets a task with a repository create one as a subagent of its own repository, and reads no other', async () => {
        const { ask, made, reads, caller } = await subagentBoard();
        const own: Caller = { ...caller, task: { ...caller.task!, kind: 'task' } };
        const named = { command: 'fix it', repo: 'acme/web', subagent: 'reviewer' };
        const refused = await ask({ ...named, repo: 'acme/other' }, '/api/jobs', own);
        expect(refused.statusCode, refused.body).toBe(403);
        expect([reads, made]).toEqual([[], []]);
        const created = await ask(named, '/api/jobs', own);
        expect(created.statusCode, created.body).toBe(201);
        expect(reads).toEqual([['acme/web', null]]);
        expect(made[0]!.target).toMatchObject({ subagent: { name: 'reviewer' } });
    });

    it('creates no task as a subagent for a person, without a repository, beside a workflow or by an unknown name', async () => {
        const { ask, made, caller } = await subagentBoard();
        const named = { command: 'fix it', repo: 'acme/web', subagent: 'reviewer' };
        const person = await ask(named, '/api/jobs', { ...caller, task: undefined });
        expect(person.statusCode).toBe(403);
        expect(person.json()).toMatchObject({ code: 'FORBIDDEN', error: SUBAGENT_CALLER_MESSAGE });
        for (const [payload, status, code] of [
            [{ command: 'fix it', subagent: 'reviewer' }, 404, 'UNKNOWN_SUBAGENT'],
            [{ ...named, workflow: 'fix-issue' }, 400, 'BAD_SUBAGENT'],
            [{ ...named, subagent: 'ghost' }, 404, 'UNKNOWN_SUBAGENT'],
        ] as const) {
            const refused = await ask(payload, '/api/jobs');
            expect(refused.statusCode, code).toBe(status);
            expect(refused.json()).toMatchObject({ code });
        }
        expect(made).toEqual([]);
    });

    it('answers a follow-up of a subtask whose source is gone 409 with its own code', async () => {
        const jobs = stubStore({});
        jobs.createFollowUp = async () => {
            throw new SubtaskSourceGoneError();
        };
        jobs.createRetry = async () => {
            throw new SubtaskSourceGoneError();
        };
        const instance = await harnessWith(jobs);
        for (const [url, payload] of [
            [`/api/jobs/${ID}/follow-up`, { command: 'more' }],
            [`/api/jobs/${ID}/retry`, {}],
        ] as const) {
            const response = await post(instance, url, payload);
            expect(response.statusCode, url).toBe(409);
            expect(response.json()).toMatchObject({ code: 'SUBTASK_SOURCE_GONE' });
        }
    });

    it('passes a resolved environment through verbatim', async () => {
        const withEnv: Claim = { ...claim, env: { CORE: 'value', SECRET: 'value' } };
        const instance = await harnessWith(stubStore({ claim: withEnv }));
        const response = await post(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.statusCode).toBe(200);
        expect(response.json().env).toEqual({ CORE: 'value', SECRET: 'value' });
    });

    it('hands a Claude Code claim no model credential or endpoint', async () => {
        const withEnv: Claim = {
            ...claim,
            executorType: 'claude-code',
            gatewayToken: 'gwt_x',
            env: { ANTHROPIC_API_KEY: 'sk-conn', KEEP: '1' },
        };
        const instance = await harnessWith(stubStore({ claim: withEnv }));
        const response = await post(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.statusCode).toBe(200);
        expect(response.json().env).toEqual({ KEEP: '1' });
    });

    // Same rule for the gate declaration: read in the store, relayed untouched. The driver
    // decides what a null `gates` or a `planRefusal` means; the route is a pipe.
    it('passes the repo label and the gate declaration through verbatim', async () => {
        const withGates: Claim = {
            ...claim,
            repo: 'Bellows-AI/bellows',
            gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
        };
        const instance = await harnessWith(stubStore({ claim: withGates }));
        const response = await post(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(withGates);

        const withError: Claim = { ...claim, repo: 'Bellows-AI/bellows', planRefusal: '.bellows.yaml line 2: nope' };
        const instance2 = await harnessWith(stubStore({ claim: withError }));
        const response2 = await post(instance2, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response2.json()).toEqual(withError);
    });

    // The idle poll is the common case: it must be recognisable without parsing a body.
    it('answers 204 when nothing is waiting', async () => {
        const instance = await harnessWith(stubStore({ claim: null }));
        const response = await post(instance, '/api/jobs/claim', { worker: 'w1' });
        expect(response.statusCode).toBe(204);
        expect(response.body).toBe('');
    });

    // One org's claim preparation can fail alone (an installation-token mint): the poll must
    // still reach the other orgs' boards instead of dying in a 503 before them.
    it('keeps polling later boards when one board fails', async () => {
        const failing = stubStore();
        failing.claim = async () => {
            throw new Error('mint failed');
        };
        const healthy = stubStore({ claim });
        const instance = await harnessOfBoards([
            ['org-a', failing],
            ['org-b', healthy],
        ]);
        const response = await postAsWorker(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(claim);
    });

    // Every board down is still a broken board, not an idle one: the guard's 503 is what tells
    // the driver the poll failed, and it survives the per-board tolerance above.
    it('answers 503 when every board fails', async () => {
        const down = (reason: string): StoreStub => {
            const store = stubStore();
            store.claim = async () => {
                throw storeOutage(reason);
            };
            return store;
        };
        const instance = await harnessOfBoards([
            ['org-a', down('a is down')],
            ['org-b', down('b is down')],
        ]);
        const response = await postAsWorker(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.statusCode).toBe(503);
        expect(response.json().code).toBe('UNAVAILABLE');
    });

    // The registry lists organizations in a stable order, so a fixed first board would let one
    // busy org fill every driver slot while later orgs starve: the scan rotates one position
    // per poll.
    it('rotates the starting board across polls', async () => {
        const fromA: Claim = { ...claim, command: 'from-a' };
        const fromB: Claim = { ...claim, command: 'from-b' };
        const instance = await harnessOfBoards([
            ['org-a', stubStore({ claim: fromA })],
            ['org-b', stubStore({ claim: fromB })],
        ]);
        const first = await postAsWorker(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        const second = await postAsWorker(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(first.json().command).toBe('from-a');
        expect(second.json().command).toBe('from-b');
    });

    // Every replica orders the scan from the boards' rows: the org with fewer running
    // tasks is offered first on every poll, never only on the poll a rotation happens to start there.
    it('offers the board with fewer running tasks first on every poll', async () => {
        const fromA: Claim = { ...claim, command: 'from-a' };
        const fromB: Claim = { ...claim, command: 'from-b' };
        const instance = await harnessOfBoards([
            ['org-a', stubStore({ claim: fromA, demand: { takeover: false, running: 3, oldestWaiting: null } })],
            ['org-b', stubStore({ claim: fromB, demand: { takeover: false, running: 1, oldestWaiting: null } })],
        ]);
        for (let poll = 0; poll < 2; poll++) {
            const response = await postAsWorker(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
            expect(response.json().command).toBe('from-b');
        }
    });

    // A board whose demand cannot be read is still scanned, after the others.
    it('scans a board whose demand read fails last, not never', async () => {
        const scanned: string[] = [];
        const failing = stubStore({ claim });
        failing.demand = async () => {
            throw new Error('demand read failed');
        };
        failing.claim = async () => {
            scanned.push('org-a');
            return claim;
        };
        const healthy = stubStore();
        healthy.claim = async () => {
            scanned.push('org-b');
            return null;
        };
        const instance = await harnessOfBoards([
            ['org-a', failing],
            ['org-b', healthy],
        ]);
        const response = await postAsWorker(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.json()).toEqual(claim);
        expect(scanned).toEqual(['org-b', 'org-a']);
    });

    // A poll whose claim the global budget refused admits nothing from later boards: every later
    // board is claimed takeover-only, which needs no slot, whatever its demand read said.
    it('claims the later boards takeover-only after a claim was refused by the global budget', async () => {
        const modes: Record<string, boolean | undefined> = {};
        const unknown = stubStore();
        unknown.demand = async () => {
            throw new Error('demand read failed');
        };
        unknown.claim = async (_worker, _lease, options) => {
            modes['org-a'] = options?.takeoverOnly;
            return claim;
        };
        const full = stubStore();
        full.claim = async (_worker, _lease, options) => {
            modes['org-b'] = options?.takeoverOnly;
            if (options?.refusal) options.refusal.global = true;
            return null;
        };
        const known = stubStore();
        known.claim = async (_worker, _lease, options) => {
            modes['org-c'] = options?.takeoverOnly;
            return null;
        };
        const instance = await harnessOfBoards([
            ['org-a', unknown],
            ['org-b', full],
            ['org-c', known],
        ]);
        const response = await postAsWorker(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.json()).toEqual(claim);
        // org-b is scanned first and refused; org-c and the unknown-demand org-a follow takeover-only.
        expect(modes).toEqual({ 'org-b': false, 'org-c': true, 'org-a': true });
    });

    // The driver polls the reclaim queue between job polls, so the two scans must not share one
    // rotation counter: each interleaved reclaim poll would advance the job scan's phase, and
    // with two orgs every job claim would start at the same org and starve the other.
    it('rotates job claims independently of the interleaved reclaim polls', async () => {
        const fromA: Claim = { ...claim, command: 'from-a' };
        const fromB: Claim = { ...claim, command: 'from-b' };
        const instance = await harnessOfBoards([
            ['org-a', stubStore({ claim: fromA })],
            ['org-b', stubStore({ claim: fromB })],
        ]);
        await postAsWorker(instance, '/api/reclaims/claim', { worker: 'w1', leaseSeconds: 300 });
        const first = await postAsWorker(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        await postAsWorker(instance, '/api/reclaims/claim', { worker: 'w1', leaseSeconds: 300 });
        const second = await postAsWorker(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(first.json().command).toBe('from-a');
        expect(second.json().command).toBe('from-b');
    });

    it('requires a worker id, because a stuck job has to be traceable to a container', async () => {
        const instance = await harnessWith(stubStore({ claim }));
        const response = await post(instance, '/api/jobs/claim', { leaseSeconds: 300 });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_WORKER');
    });

    it.each([0, -1, 3601, 1.5, 'soon'])('refuses leaseSeconds %p', async (leaseSeconds) => {
        const instance = await harnessWith(stubStore({ claim }));
        const response = await post(instance, '/api/jobs/claim', { worker: 'w1', leaseSeconds });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_LEASE');
    });
});

describe('POST /api/jobs/:id/heartbeat', () => {
    it('extends the lease', async () => {
        const instance = await harnessWith(stubStore({ verdict: 'ok' }));
        const response = await post(instance, `/api/jobs/${ID}/heartbeat`, { leaseToken: TOKEN });
        expect(response.statusCode).toBe(200);
        expect(response.json().leaseExpiresAt).toBe('2026-08-21T12:05:00.000Z');
        expect(response.json().cancelRequested).toBe(false);
    });

    // The stop channel: the user's /stop stamped the row, and this beat delivers the request. The
    // worker kills its runner and parks with suspend, which clears the stamp.
    it('answers cancelRequested once a stop has been asked', async () => {
        const instance = await harnessWith(stubStore({ verdict: 'ok', heartbeatCancelRequested: true }));
        const response = await post(instance, `/api/jobs/${ID}/heartbeat`, { leaseToken: TOKEN });
        expect(response.statusCode).toBe(200);
        expect(response.json().cancelRequested).toBe(true);
        expect(response.json().stopCause).toBeNull();
    });

    it("names the plan's wall time as the stop's cause", async () => {
        const instance = await harnessWith(
            stubStore({ verdict: 'ok', heartbeatCancelRequested: true, heartbeatStopCause: 'wall-time' })
        );
        const response = await post(instance, `/api/jobs/${ID}/heartbeat`, { leaseToken: TOKEN });
        expect(response.json()).toMatchObject({ cancelRequested: true, stopCause: 'wall-time' });
    });

    it('asks the hand-back of a suspended organization’s attempt, and no release on an ordinary beat', async () => {
        const suspended = await harnessWith(stubStore({ verdict: 'ok', heartbeatRelease: 'org-suspended' }));
        const asked = await post(suspended, `/api/jobs/${ID}/heartbeat`, { leaseToken: TOKEN });
        expect(asked.json()).toMatchObject({ cancelRequested: false, release: 'org-suspended' });
        const plain = await harnessWith(stubStore({ verdict: 'ok' }));
        expect((await post(plain, `/api/jobs/${ID}/heartbeat`, { leaseToken: TOKEN })).json().release).toBeNull();
    });
});

describe('POST /api/jobs/leases — the orphan reaper’s batched lookup (issue #301)', () => {
    const JOB_B = '44444444-4444-4444-8444-444444444444';

    it('answers each known job’s status and current lease, and omits ids it does not know', async () => {
        const store = stubStore({
            leaseRows: [
                { id: ID, status: 'running', leaseToken: TOKEN },
                { id: JOB_B, status: 'dead', leaseToken: null },
            ],
        });
        const instance = await harnessWith(store);

        const UNKNOWN = '99999999-9999-4999-8999-999999999999';
        const response = await postAsWorker(instance, '/api/jobs/leases', { ids: [ID, JOB_B, UNKNOWN] });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
            jobs: [
                { id: ID, status: 'running', leaseToken: TOKEN },
                { id: JOB_B, status: 'dead', leaseToken: null },
            ],
        });
        // The unknown id reached the store — its absence from the ANSWER is the board's verdict.
        expect(store.leased).toEqual([{ ids: [ID, JOB_B, UNKNOWN] }]);
    });

    it('asks the store for thread facts only when the body says threads: true', async () => {
        const store = stubStore({ leaseRows: [] });
        const instance = await harnessWith(store);

        await postAsWorker(instance, '/api/jobs/leases', { ids: [ID], threads: true });
        await postAsWorker(instance, '/api/jobs/leases', { ids: [ID], threads: 'yes' });

        expect(store.leased).toEqual([{ ids: [ID], threads: true }, { ids: [ID] }]);
    });

    // The shared secret authenticates the driver, not an org, so this route — like the claim —
    // is offered every org's board, and one answer per org is merged by id.
    it('consults every org board under a worker token and merges the answers', async () => {
        const a = stubStore({ leaseRows: [{ id: ID, status: 'failed', leaseToken: null }] });
        const b = stubStore({ leaseRows: [{ id: JOB_B, status: 'running', leaseToken: TOKEN }] });
        const instance = await harnessOfBoards([
            ['org-a', a],
            ['org-b', b],
        ]);

        const response = await postAsWorker(instance, '/api/jobs/leases', { ids: [ID, JOB_B] });

        expect(response.statusCode).toBe(200);
        expect(response.json().jobs).toEqual([
            { id: ID, status: 'failed', leaseToken: null },
            { id: JOB_B, status: 'running', leaseToken: TOKEN },
        ]);
    });

    it('requires the worker token under AUTH_MODE=github', async () => {
        const instance = await harnessOfBoards([['org-a', stubStore()]]);
        const response = await instance.inject({ method: 'POST', url: '/api/jobs/leases', payload: { ids: [ID] } });
        expect(response.statusCode).toBe(401);
        expect(response.json().code).toBe('UNAUTHENTICATED');
    });

    it.each([
        ['a body without ids', {}],
        ['a non-array ids', { ids: ID }],
        ['a non-uuid entry', { ids: [ID, 'nope'] }],
        ['an empty list', { ids: [] }],
    ])('refuses %s with BAD_ID', async (_label, payload) => {
        const instance = await harnessWith(stubStore());
        const response = await postAsWorker(instance, '/api/jobs/leases', payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_ID');
    });

    it('refuses more ids than one request may carry with BAD_ID', async () => {
        const LEASE_BATCH_MAX = 100;
        const ids = Array.from({ length: LEASE_BATCH_MAX + 1 }, (_, i) => {
            const head = String(i).padStart(8, '0');
            return `${head}-1111-4111-8111-111111111111`;
        });
        const instance = await harnessWith(stubStore());

        const response = await postAsWorker(instance, '/api/jobs/leases', { ids });

        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_ID');
    });

    // "Absent means unknown" is only safe if every board actually answered: one org board down
    // must 503 the whole lookup, so the driver reaps nothing rather than guessing.
    it('answers 503 when any board throws', async () => {
        const failing = stubStore();
        failing.leases = async () => {
            throw storeOutage('database is down');
        };
        const instance = await harnessOfBoards([
            ['org-a', failing],
            ['org-b', stubStore({ leaseRows: [{ id: ID, status: 'dead', leaseToken: null }] })],
        ]);

        const response = await postAsWorker(instance, '/api/jobs/leases', { ids: [ID] });

        expect(response.statusCode).toBe(503);
        expect(response.json().code).toBe('UNAVAILABLE');
    });

    // The registry DROPS an org whose runtime failed to build — which would turn that org's
    // every id into "unknown to the board", a reap verdict. A registry that cannot fully answer
    // is a 503, exactly like a board that throws.
    it('answers 503 when an organization has no runtime at all', async () => {
        const config = testConfig({ auth: githubAuth() });
        const repos = staticRepoSource([]);
        const telemetry = stubTelemetryClient();
        const jobs = stubStore();
        const instance = await buildJobsApp({
            config,
            auth: memoryAuthStore(),
            driverCredentials: testDriverCredentials,
            orgs: {
                for: async (orgId) =>
                    orgId === 'org-alive'
                        ? {
                              orgId,
                              repos,
                              telemetry,
                              service: createStatsService({ config, repos, telemetry }),
                              jobs,
                          }
                        : null,
                list: async () => [
                    { id: 'org-alive', name: 'org-alive', installationId: null },
                    { id: 'org-dead', name: 'org-dead', installationId: null },
                ],
                warmAll: async () => {},
                followPrs: async () => {},
            },
        });
        track(instance);

        const response = await postAsWorker(instance, '/api/jobs/leases', { ids: [ID] });

        expect(response.statusCode).toBe(503);
        expect(response.json().code).toBe('UNAVAILABLE');
    });

    it('answers 503 when no board exists', async () => {
        const instance = await harnessOfBoards([]);
        const response = await postAsWorker(instance, '/api/jobs/leases', { ids: [ID] });
        expect(response.statusCode).toBe(503);
        expect(response.json().code).toBe('JOBS_UNAVAILABLE');
    });

    // None mode resolves the caller to the LOCAL org — one board, whatever foreign org rows a
    // shared database also holds. The every-org count check above must not apply there, or the
    // default dev workflow would 503 the reaper forever.
    it('answers the local org board under AUTH_MODE=none even when foreign org rows exist', async () => {
        const config = testConfig();
        const instance = await buildJobsApp({
            config,
            orgs: {
                for: async (orgId) =>
                    orgId === LOCAL_ORG_ID
                        ? {
                              orgId,
                              repos: staticRepoSource([]),
                              telemetry: stubTelemetryClient(),
                              service: createStatsService({
                                  config,
                                  repos: staticRepoSource([]),
                                  telemetry: stubTelemetryClient(),
                              }),
                              jobs: stubStore({ leaseRows: [{ id: ID, status: 'dead', leaseToken: null }] }),
                          }
                        : null,
                list: async () => [
                    { id: LOCAL_ORG_ID, name: LOCAL_ORG_ID, installationId: null },
                    { id: 'org-foreign', name: 'org-foreign', installationId: null },
                ],
                warmAll: async () => {},
                followPrs: async () => {},
            },
        });
        track(instance);

        const response = await post(instance, '/api/jobs/leases', { ids: [ID] });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ jobs: [{ id: ID, status: 'dead', leaseToken: null }] });
    });
});

describe('POST /api/jobs/:id/session', () => {
    const SESSION = '33333333-3333-4333-8333-333333333333';

    it('records the session the attempt is running as', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/session`, {
            leaseToken: TOKEN,
            sessionId: SESSION,
        });

        expect(response.statusCode).toBe(200);
        expect(store.sessions).toEqual([{ id: ID, sessionId: SESSION }]);
    });

    it('passes the reported agent and launch evidence on, defaulting to neither', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const path = `/api/jobs/${ID}/session`;

        await post(instance, path, { leaseToken: TOKEN, sessionId: SESSION, agent: 'claude-code', observed: true });
        await post(instance, path, { leaseToken: TOKEN, sessionId: SESSION, agent: 'martian', observed: 'yes' });

        expect(store.sessionEvidence).toEqual([
            { agent: 'claude-code', observed: true },
            { agent: null, observed: false },
        ]);
    });

    it('accepts a gate configuration above 4096 bytes', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const gateConfig = 'x'.repeat(100000);

        const response = await post(instance, `/api/jobs/${ID}/session`, {
            leaseToken: TOKEN,
            sessionId: SESSION,
            environment: { imageId: null, gateConfig },
        });

        expect(response.statusCode).toBe(200);
        expect(store.sessionEvidence).toEqual([
            { agent: null, observed: false, environment: { imageId: null, gateConfig } },
        ]);
    });

    it('refuses a malformed environment with BAD_BODY', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const bodies: unknown[] = [
            { imageId: 'has a space', gateConfig: null },
            { imageId: null, gateConfig: 'x'.repeat(262145) },
            'x',
        ];

        for (const environment of bodies) {
            const response = await post(instance, `/api/jobs/${ID}/session`, {
                leaseToken: TOKEN,
                sessionId: SESSION,
                environment,
            });
            expect(response.statusCode).toBe(400);
            expect(response.json().code).toBe('BAD_BODY');
        }
        expect(store.sessions).toEqual([]);
    });

    it('passes a valid environment on to the store', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        await post(instance, `/api/jobs/${ID}/session`, {
            leaseToken: TOKEN,
            sessionId: SESSION,
            observed: true,
            environment: { imageId: 'sha256:img1', gateConfig: 'g' },
        });

        expect(store.sessionEvidence).toEqual([
            { agent: null, observed: true, environment: { imageId: 'sha256:img1', gateConfig: 'g' } },
        ]);
    });

    /**
     * Not pinned to a uuid: claude-code's ids are, but opencode mints its own (`ses_…`), and the
     * board records the session the run used rather than second-guessing a foreign CLI's format.
     * What matters for the record is that it is a bounded opaque token, not free-form text.
     */
    it('takes an executor token such as opencode’s as a session id', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const ses = 'ses_f86188c3dffeZGYO4yZq4atba9';

        const response = await post(instance, `/api/jobs/${ID}/session`, { leaseToken: TOKEN, sessionId: ses });

        expect(response.statusCode).toBe(200);
        expect(store.sessions[0]?.sessionId).toBe(ses);
    });

    // A refused start reported its minted session before the spawn and never ran it; an explicit
    // null takes it back off the row, so a follow-up is not offered a conversation that is not there.
    it('clears the session on an explicit null', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/session`, { leaseToken: TOKEN, sessionId: null });

        expect(response.statusCode).toBe(200);
        expect(store.sessions).toEqual([{ id: ID, sessionId: null }]);
    });

    it.each([
        ['a missing session id', { leaseToken: TOKEN }, 'BAD_SESSION_ID'],
        ['a non-string session id', { leaseToken: TOKEN, sessionId: 42 }, 'BAD_SESSION_ID'],
        ['a session id starting with a dot', { leaseToken: TOKEN, sessionId: '.hidden' }, 'BAD_SESSION_ID'],
        ['a session id with whitespace in it', { leaseToken: TOKEN, sessionId: 'ses x' }, 'BAD_SESSION_ID'],
        ['an oversized session id', { leaseToken: TOKEN, sessionId: 'x'.repeat(257) }, 'BAD_SESSION_ID'],
        ['a malformed lease token', { leaseToken: 'nope', sessionId: SESSION }, 'BAD_TOKEN'],
    ])('refuses %s', async (_label, payload, code) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/session`, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe(code);
    });
});

describe('POST /api/jobs/:id/output', () => {
    const VITALS = {
        cpuPercent: 93,
        memUsedMb: 544,
        memPercent: 7,
        activity: '→ Read x.ts',
        sampledAt: '2026-09-09T10:00:00.000Z',
    };

    it('streams a rolling tail of the running attempt', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/output`, { leaseToken: TOKEN, output: 'step 1\n' });

        expect(response.statusCode).toBe(200);
        expect(store.progressed).toEqual([{ id: ID, output: 'step 1\n', runtime: null }]);
    });

    it.each([
        ['a missing tail', { leaseToken: TOKEN }, 'BAD_OUTPUT'],
        ['a non-string tail', { leaseToken: TOKEN, output: 42 }, 'BAD_OUTPUT'],
        ['a malformed lease token', { leaseToken: 'nope', output: 'x' }, 'BAD_TOKEN'],
    ])('refuses %s', async (_label, payload, code) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/output`, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe(code);
    });

    // The driver sends a bounded tail; this is the backstop, exactly as complete has one.
    it('truncates the tail before it reaches the store', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        await post(instance, `/api/jobs/${ID}/output`, { leaseToken: TOKEN, output: 'x'.repeat(100_000) });

        expect(store.progressed[0]?.output).toHaveLength(64 * 1024);
    });

    /**
     * The attempt's vitals ride beside the tail: the "is it stuck or working" answer. A full object
     * is validated and passed through; its absence (or an explicit null) means "no sample this
     * round", which the store reads as leave-the-last-one-alone — never as a clearance. The
     * attempt's `.bellows.yaml` services ride the same object, and null numbers are
     * honest data beside them — a cluster with no metrics-server still reports its fleet.
     */
    it('passes the runtime vitals beside the tail, and nothing when there is no sample', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const runtime = {
            cpuPercent: 93,
            memUsedMb: 544,
            memPercent: 7,
            activity: '→ Read server/src/routes/env.ts',
            sampledAt: '2026-09-09T10:00:00.000Z',
        };

        await post(instance, `/api/jobs/${ID}/output`, { leaseToken: TOKEN, output: 'step', runtime });
        await post(instance, `/api/jobs/${ID}/output`, { leaseToken: TOKEN, output: 'step' });
        await post(instance, `/api/jobs/${ID}/output`, { leaseToken: TOKEN, output: 'step', runtime: null });

        expect(store.progressed[0]?.runtime).toEqual(runtime);
        expect(store.progressed[1]?.runtime).toBeNull();
        expect(store.progressed[2]?.runtime).toBeNull();

        const withFleet = {
            ...runtime,
            services: [
                { name: 'db', image: 'postgres:16', state: 'running' },
                { name: 'cache', image: 'redis:7', state: 'exited' },
            ],
        };
        await post(instance, `/api/jobs/${ID}/output`, { leaseToken: TOKEN, output: 'step', runtime: withFleet });
        expect(store.progressed[3]?.runtime).toEqual(withFleet);

        // Null numbers with a fleet: the vitals read failed, the fleet read did not.
        const fleetOnly = {
            ...runtime,
            cpuPercent: null,
            memUsedMb: null,
            memPercent: null,
            activity: null,
            services: [{ name: 'db', image: 'postgres:16', state: 'running' }],
        };
        await post(instance, `/api/jobs/${ID}/output`, { leaseToken: TOKEN, output: 'step', runtime: fleetOnly });
        expect(store.progressed[4]?.runtime).toEqual(fleetOnly);

        // An empty list is "no fleet" — the key the driver never sends is the key not stored.
        await post(instance, `/api/jobs/${ID}/output`, {
            leaseToken: TOKEN,
            output: 'step',
            runtime: { ...runtime, services: [] },
        });
        expect('services' in (store.progressed[5]?.runtime ?? {})).toBe(false);
    });

    // The continuous transcript export's backlog rides the vitals: both counts, or a refusal.
    it('passes the transcript export backlog through and refuses a malformed one', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const backlog = { pendingBytes: 4096, oldestUnackedMs: 15_000 };

        await post(instance, `/api/jobs/${ID}/output`, {
            leaseToken: TOKEN,
            output: 'x',
            runtime: { ...VITALS, transcriptExport: backlog },
        });
        expect(store.progressed[0]?.runtime?.transcriptExport).toEqual(backlog);

        for (const bad of [
            { pendingBytes: -1, oldestUnackedMs: 0 },
            { pendingBytes: 1.5, oldestUnackedMs: 0 },
            {},
            'x',
        ]) {
            const refused = await post(instance, `/api/jobs/${ID}/output`, {
                leaseToken: TOKEN,
                output: 'x',
                runtime: { ...VITALS, transcriptExport: bad },
            });
            expect(refused.statusCode).toBe(400);
        }
        expect(store.progressed).toHaveLength(1);
    });

    // A dead service's ending rides the fleet: the exit, the reason, the log tail
    // (bounded to its END), the hint — and a malformed one is refused like any other bad field.
    it('passes a dead service ending through, bounding the log tail to its last lines', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const ending = { exitCode: 1, reason: 'Error', logTail: 'boom', hint: 'set unhardened: true' };
        const runtime = (service: object) => ({
            ...VITALS,
            services: [{ name: 'db', image: 'mongo', state: 'failed', ...service }],
        });

        await post(instance, `/api/jobs/${ID}/output`, { leaseToken: TOKEN, output: 'x', runtime: runtime(ending) });
        await post(instance, `/api/jobs/${ID}/output`, {
            leaseToken: TOKEN,
            output: 'x',
            runtime: runtime({ exitCode: null, reason: null, logTail: `${'a'.repeat(10_000)}END` }),
        });

        expect(store.progressed[0]?.runtime?.services).toEqual([
            { name: 'db', image: 'mongo', state: 'failed', ...ending },
        ]);
        const bounded = store.progressed[1]?.runtime?.services?.[0];
        expect(bounded?.exitCode).toBeNull();
        expect(bounded?.reason).toBeNull();
        expect(bounded?.logTail).toHaveLength(4096);
        expect(bounded?.logTail?.endsWith('END')).toBe(true);

        for (const bad of [{ exitCode: 1.5 }, { exitCode: '1' }, { reason: 7 }, { logTail: 7 }, { hint: 7 }]) {
            const response = await post(instance, `/api/jobs/${ID}/output`, {
                leaseToken: TOKEN,
                output: 'x',
                runtime: runtime(bad),
            });
            expect(response.statusCode).toBe(400);
        }
    });

    it.each([
        ['a non-object runtime', { leaseToken: TOKEN, output: 'x', runtime: 42 }],
        ['a negative cpu', { leaseToken: TOKEN, output: 'x', runtime: { ...VITALS, cpuPercent: -1 } }],
        ['an absurd cpu', { leaseToken: TOKEN, output: 'x', runtime: { ...VITALS, cpuPercent: 100_001 } }],
        ['a string memory', { leaseToken: TOKEN, output: 'x', runtime: { ...VITALS, memUsedMb: '544MiB' } }],
        ['a memPercent past 100', { leaseToken: TOKEN, output: 'x', runtime: { ...VITALS, memPercent: 101 } }],
        ['an empty activity line', { leaseToken: TOKEN, output: 'x', runtime: { ...VITALS, activity: '  ' } }],
        [
            'an unparseable sample time',
            { leaseToken: TOKEN, output: 'x', runtime: { ...VITALS, sampledAt: 'noonish' } },
        ],
        ['a runtime with no sample time', { leaseToken: TOKEN, output: 'x', runtime: { cpuPercent: 1, memUsedMb: 1 } }],
        [
            'a service list that is not a list',
            { leaseToken: TOKEN, output: 'x', runtime: { ...VITALS, services: 'db' } },
        ],
        [
            'more services than a workspace may declare',
            {
                leaseToken: TOKEN,
                output: 'x',
                runtime: {
                    ...VITALS,
                    services: Array.from({ length: 11 }, () => ({
                        name: 'db',
                        image: 'postgres:16',
                        state: 'running',
                    })),
                },
            },
        ],
        [
            'a service name that is not a DNS label',
            {
                leaseToken: TOKEN,
                output: 'x',
                runtime: { ...VITALS, services: [{ name: 'My DB', image: 'postgres:16', state: 'running' }] },
            },
        ],
        [
            'a service with no image',
            {
                leaseToken: TOKEN,
                output: 'x',
                runtime: { ...VITALS, services: [{ name: 'db', image: '', state: 'running' }] },
            },
        ],
        [
            'a service state that is not a lowercase word',
            {
                leaseToken: TOKEN,
                output: 'x',
                runtime: { ...VITALS, services: [{ name: 'db', image: 'postgres:16', state: 'Running!' }] },
            },
        ],
    ])('refuses %s with BAD_RUNTIME', async (_label, payload) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/output`, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_RUNTIME');
    });

    it('caps the activity line, which is one CLI line and not a log', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        await post(instance, `/api/jobs/${ID}/output`, {
            leaseToken: TOKEN,
            output: 'step',
            runtime: { ...VITALS, activity: 'a'.repeat(10_000) },
        });

        expect(store.progressed[0]?.runtime?.activity).toHaveLength(512);
    });
});

const GATE_RESULTS: GateReport[] = [
    { name: 'test', status: 'passed', exitCode: 0, output: 'all green' },
    { name: 'lint', status: 'failed', exitCode: 1, output: '2 problems' },
];

describe('POST /api/jobs/:id/gates', () => {
    const results = GATE_RESULTS;

    // REPLACE, not append — the progress precedent. "Current/last ran only" is the whole UI
    // contract, and the driver re-reports a gate's state as it moves.
    it('records the current gate state, replacing whatever was stored', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/gates`, { leaseToken: TOKEN, gates: results });

        expect(response.statusCode).toBe(200);
        expect(store.gatesReported).toEqual([{ id: ID, results }]);
    });

    // Issue #983: a gate served from an earlier verified pass says so, and names the execution.
    it('accepts the execution id and the reused attribution of a gate entry (issue #983)', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const executionId = '77777777-7777-4777-8777-777777777777';
        const reused = [
            {
                name: 'test',
                status: 'passed',
                exitCode: 0,
                output: '[reused]',
                executionId,
                reused: { executionId, finishedAt: '2026-10-26T10:01:00.000Z', reason: 'the tree is unchanged' },
            },
            { name: 'lint', status: 'passed', exitCode: 0, output: 'ok', executionId },
            {
                name: 'ui',
                status: 'passed',
                exitCode: 0,
                output: '[reused]',
                reused: { executionId, finishedAt: null, reason: 'x' },
            },
        ];

        const response = await post(instance, `/api/jobs/${ID}/gates`, { leaseToken: TOKEN, gates: reused });

        expect(response.statusCode).toBe(200);
        expect(store.gatesReported).toEqual([{ id: ID, results: reused }]);
    });

    it.each([
        ['an execution id that is not a uuid', { executionId: 'run-1' }],
        ['a numeric execution id', { executionId: 7 }],
        ['a reused that is not an object', { reused: 'yes' }],
        ['a reused without its execution id', { reused: { finishedAt: null, reason: 'x' } }],
        ['a reused with a numeric finish time', { reused: { executionId: ID, finishedAt: 7, reason: 'x' } }],
        ['a reused without a reason', { reused: { executionId: ID, finishedAt: null } }],
    ])('refuses %s on a gate entry (issue #983)', async (_label, extra) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/gates`, {
            leaseToken: TOKEN,
            gates: [{ name: 'test', status: 'passed', exitCode: 0, output: '', ...extra }],
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_GATES');
    });

    it("accepts a pending gate and a running gate's startedAt, and stores both", async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const gates = [
            { name: 'test', status: 'running', exitCode: null, output: null, startedAt: '2026-10-30T10:00:00.000Z' },
            { name: 'lint', status: 'pending', exitCode: null, output: null },
        ];

        const response = await post(instance, `/api/jobs/${ID}/gates`, { leaseToken: TOKEN, gates });

        expect(response.statusCode).toBe(200);
        expect(store.gatesReported).toEqual([{ id: ID, results: gates }]);
    });

    it("accepts a settled gate's finishedAt, timeoutMs and timedOut, and stores them", async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const gates = [
            {
                name: 'test',
                status: 'failed',
                exitCode: 124,
                output: null,
                startedAt: '2026-10-30T10:00:00.000Z',
                finishedAt: '2026-10-30T10:15:00.000Z',
                timeoutMs: 900_000,
                timedOut: true,
            },
        ];

        const response = await post(instance, `/api/jobs/${ID}/gates`, { leaseToken: TOKEN, gates });

        expect(response.statusCode).toBe(200);
        expect(store.gatesReported).toEqual([{ id: ID, results: gates }]);
    });

    it.each([
        ['an unparseable finishedAt', { finishedAt: 'yesterday' }],
        ['a fractional timeoutMs', { timeoutMs: 1.5 }],
        ['a zero timeoutMs', { timeoutMs: 0 }],
        ['a string timeoutMs', { timeoutMs: '900' }],
        ['a timedOut other than true', { timedOut: false }],
    ])('refuses %s on a gate entry', async (_label, extra) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/gates`, {
            leaseToken: TOKEN,
            gates: [{ name: 'test', status: 'failed', exitCode: 1, output: null, ...extra }],
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_GATES');
    });

    it('accepts a skipped gate entry and stores it', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const gates = [{ name: 'test', status: 'skipped', exitCode: null, output: 'no changes' }];

        const response = await post(instance, `/api/jobs/${ID}/gates`, { leaseToken: TOKEN, gates });

        expect(response.statusCode).toBe(200);
        expect(store.gatesReported).toEqual([{ id: ID, results: gates }]);
    });

    it.each([
        ['a numeric startedAt', { status: 'running', startedAt: 7 }],
        ['an unparseable startedAt', { status: 'running', startedAt: 'yesterday' }],
        ['an over-long startedAt', { status: 'running', startedAt: `2026-10-30T10:00:00.000Z${' '.repeat(40)}` }],
        ['a status outside the four', { status: 'queued' }],
    ])('refuses %s on a gate entry', async (_label, extra) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/gates`, {
            leaseToken: TOKEN,
            gates: [{ name: 'test', exitCode: null, output: null, ...extra }],
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_GATES');
    });

    it('truncates per-gate output before it reaches the store', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const long = 'x'.repeat(100_000);
        await post(instance, `/api/jobs/${ID}/gates`, {
            leaseToken: TOKEN,
            gates: [{ name: 'test', status: 'failed', exitCode: 1, output: long }],
        });

        expect(store.gatesReported[0]?.results[0]?.output).toHaveLength(64 * 1024);
    });

    it.each([
        ['a malformed lease token', { leaseToken: 'nope', gates: results }, 'BAD_TOKEN'],
        ['a missing gate list', { leaseToken: TOKEN }, 'BAD_GATES'],
        ['a non-array gate list', { leaseToken: TOKEN, gates: 'test' }, 'BAD_GATES'],
        [
            'an unknown status',
            { leaseToken: TOKEN, gates: [{ name: 'test', status: 'queued', exitCode: null, output: '' }] },
            'BAD_GATES',
        ],
        [
            'a gate without a name',
            { leaseToken: TOKEN, gates: [{ status: 'passed', exitCode: 0, output: '' }] },
            'BAD_GATES',
        ],
        [
            'a non-integer exit code',
            { leaseToken: TOKEN, gates: [{ name: 'test', status: 'passed', exitCode: 1.5, output: '' }] },
            'BAD_GATES',
        ],
        [
            'a non-string output',
            { leaseToken: TOKEN, gates: [{ name: 'test', status: 'passed', exitCode: 0, output: 7 }] },
            'BAD_GATES',
        ],
    ])('refuses %s', async (_label, payload, code) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/gates`, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe(code);
    });
});

describe('POST /api/jobs/:id/suspend', () => {
    it("ends a running job's attempt, echoing where the board landed it", async () => {
        const store = stubStore({ verdict: 'ok', suspendStatus: 'stopped' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/suspend`, { leaseToken: TOKEN });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: ID, status: 'stopped' });
        expect(store.suspended).toEqual([ID]);
    });
});

// Issue #792: an attempt the infrastructure interrupted, handed back or adopted, lease-guarded.
describe('POST /api/jobs/:id/interrupt', () => {
    it('hands the attempt back with its reason, echoing the status the board landed', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            reason: 'the driver was drained',
            release: true,
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: ID, status: 'queued' });
        expect(store.interrupted).toEqual([
            { id: ID, interruption: { reason: 'the driver was drained', release: true, claimSeq: null } },
        ]);
    });

    it('passes an adopter its earlier claim sequence', async () => {
        const store = stubStore({ verdict: 'ok', suspendStatus: 'running' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            reason: 'adopted',
            release: false,
            claimSeq: 3,
        });

        expect(response.statusCode).toBe(200);
        expect(store.interrupted[0]!.interruption).toEqual({ reason: 'adopted', release: false, claimSeq: 3 });
    });

    it('passes a refused start through on a release', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            reason: 'the runner reports the container never started',
            release: true,
            refused: true,
        });

        expect(response.statusCode).toBe(200);
        expect(store.interrupted[0]!.interruption).toEqual({
            reason: 'the runner reports the container never started',
            release: true,
            claimSeq: null,
            refused: true,
        });
    });

    it('passes a node-loss release through to the store', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            reason: 'the driver was drained',
            release: true,
            nodeLoss: true,
        });

        expect(response.statusCode).toBe(200);
        expect(store.interrupted[0]!.interruption).toEqual({
            reason: 'the driver was drained',
            release: true,
            claimSeq: null,
            nodeLoss: true,
        });
    });

    it('passes a provider budget exhaustion through, and refuses it beside a key rejection or on an adoption', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const url = `/api/jobs/${ID}/interrupt`;
        const message = 'Budget has been exceeded! Max budget: 10.0';

        const sent = await post(instance, url, {
            leaseToken: TOKEN,
            reason: 'the provider reported the budget used up',
            release: true,
            providerBudgetExhausted: { message },
        });
        expect(sent.statusCode).toBe(200);
        expect(store.interrupted[0]!.interruption).toEqual({
            reason: 'the provider reported the budget used up',
            release: true,
            claimSeq: null,
            providerBudgetExhausted: { message },
        });

        const both = await post(instance, url, {
            leaseToken: TOKEN,
            reason: 'x',
            release: true,
            providerKeyRejected: { message },
            providerBudgetExhausted: { message },
        });
        expect(both.statusCode).toBe(400);
        expect(both.json()).toMatchObject({ code: 'BAD_BODY' });
        const adoption = await post(instance, url, {
            leaseToken: TOKEN,
            reason: 'x',
            release: false,
            claimSeq: 2,
            providerBudgetExhausted: { message },
        });
        expect(adoption.statusCode).toBe(400);
        expect(adoption.json()).toMatchObject({ code: 'BAD_BODY' });
        expect(store.interrupted).toHaveLength(1);
    });

    it('passes a dockerd-loss release through to the store, beside its node-loss flag', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            reason: 'the docker daemon was lost under the gates',
            release: true,
            nodeLoss: true,
            daemonLoss: true,
        });

        expect(response.statusCode).toBe(200);
        expect(store.interrupted[0]!.interruption).toEqual({
            reason: 'the docker daemon was lost under the gates',
            release: true,
            claimSeq: null,
            nodeLoss: true,
            daemonLoss: true,
        });
    });

    it('stores no node-loss flag when the body sends none or false', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        await post(instance, `/api/jobs/${ID}/interrupt`, { leaseToken: TOKEN, reason: 'a', release: true });
        await post(instance, `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            reason: 'b',
            release: true,
            nodeLoss: false,
        });

        expect(store.interrupted.map((i) => i.interruption)).toEqual([
            { reason: 'a', release: true, claimSeq: null },
            { reason: 'b', release: true, claimSeq: null },
        ]);
    });

    it('passes an org-suspended hand-back through on a release', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            reason: 'the organization is suspended',
            release: true,
            orgSuspended: true,
        });

        expect(response.statusCode).toBe(200);
        expect(store.interrupted[0]!.interruption).toEqual({
            reason: 'the organization is suspended',
            release: true,
            claimSeq: null,
            orgSuspended: true,
        });
    });

    it('passes a deferred hand-back through on a release', async () => {
        const store = stubStore({ verdict: 'ok' });
        const interruption = { reason: 'the checkout got no answer', release: true, refused: true, deferred: true };
        const response = await post(await harnessWith(store), `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            ...interruption,
        });
        expect(response.statusCode).toBe(200);
        expect(store.interrupted[0]!.interruption).toEqual({ ...interruption, claimSeq: null });
    });

    it('passes a blocked hand-back through on a release', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            reason: 'the claim waits for a leftover still terminating',
            release: true,
            refused: true,
            blocked: true,
        });

        expect(response.statusCode).toBe(200);
        expect(store.interrupted[0]!.interruption).toEqual({
            reason: 'the claim waits for a leftover still terminating',
            release: true,
            claimSeq: null,
            refused: true,
            blocked: true,
        });
    });

    it('answers 409 INTERRUPTIONS_EXHAUSTED once the budget is spent', async () => {
        const store = stubStore({ interruptExhausted: true });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/interrupt`, {
            leaseToken: TOKEN,
            reason: 'evicted',
            release: true,
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ code: 'INTERRUPTIONS_EXHAUSTED' });
    });

    it.each([
        ['an empty reason', { reason: '', release: true }],
        ['an oversized reason', { reason: 'x'.repeat(501), release: true }],
        ['a missing release', { reason: 'evicted' }],
        ['a fractional claim sequence', { reason: 'evicted', release: false, claimSeq: 1.5 }],
        ['an adoption that names no adopted claim', { reason: 'adopted', release: false }],
        ['a refused flag that is not a boolean', { reason: 'evicted', release: true, refused: 'yes' }],
        ['a refused adoption', { reason: 'adopted', release: false, claimSeq: 2, refused: true }],
        ['a blocked flag that is not a boolean', { reason: 'blocked', release: true, blocked: 'yes' }],
        ['a blocked adoption', { reason: 'adopted', release: false, claimSeq: 2, blocked: true }],
        ['a deferred flag that is not a boolean', { reason: 'no answer', release: true, deferred: 'yes' }],
        ['a deferred adoption', { reason: 'adopted', release: false, claimSeq: 2, deferred: true }],
        ['a nodeLoss flag that is not a boolean', { reason: 'evicted', release: true, nodeLoss: 'yes' }],
        ['a nodeLoss adoption', { reason: 'adopted', release: false, claimSeq: 2, nodeLoss: true }],
        ['a daemonLoss flag that is not a boolean', { reason: 'lost', release: true, daemonLoss: 'yes' }],
        ['a daemonLoss adoption', { reason: 'adopted', release: false, claimSeq: 2, daemonLoss: true }],
        ['an orgSuspended flag that is not a boolean', { reason: 'suspended', release: true, orgSuspended: 'yes' }],
        ['an orgSuspended adoption', { reason: 'adopted', release: false, claimSeq: 2, orgSuspended: true }],
    ])('refuses %s with 400 BAD_BODY, touching nothing', async (_name, fields) => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/interrupt`, { leaseToken: TOKEN, ...fields });

        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: 'BAD_BODY' });
        expect(store.interrupted).toEqual([]);
    });
});

describe('POST /api/jobs/:id/stop', () => {
    // A queued job never started, so stopping it IS settling it — the turn ends before it began,
    // and the session (there is none yet) is untouched.
    it('settles a queued task directly', async () => {
        const store = stubStore({ stop: { result: 'stopped' } });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/stop`, {});

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: ID, status: 'stopped' });
        expect(store.stopped).toEqual([{ id: ID, stoppedBy: null }]);
    });

    // A running task keeps running until the worker parks it — the request RIDES the heartbeat —
    // and the 202 says so with the request's timestamp.
    it("asks a running task's worker to stop, answering 202 with the request", async () => {
        const instance = await harnessWith(
            stubStore({ stop: { result: 'requested', cancelRequestedAt: '2026-08-21T12:05:00.000Z' } })
        );
        const response = await post(instance, `/api/jobs/${ID}/stop`, {});
        expect(response.statusCode).toBe(202);
        expect(response.json()).toEqual({
            id: ID,
            status: 'running',
            cancelRequestedAt: '2026-08-21T12:05:00.000Z',
        });
    });

    // The cascade of this fence runs once the stop is committed, and the answer waits for it only so long.
    it('answers once the stop is committed, whatever the cascade does', async () => {
        const runFor = vi.fn(async () => {
            throw new Error('the cascade failed');
        });
        const config = testConfig();
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({
                config,
                jobs: stubStore({ stop: { result: 'stopped' } }),
                stopCascade: { run: vi.fn(), runFor },
            }),
        });
        track(instance);

        const response = await post(instance, `/api/jobs/${ID}/stop`, {});

        expect(response.statusCode).toBe(200);
        expect(runFor).toHaveBeenCalledWith(ID);
    });

    it('does not wait for a slow cascade past its budget', async () => {
        const config = testConfig();
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({
                config,
                jobs: stubStore({ stop: { result: 'stopped' } }),
                stopCascade: { run: vi.fn(), runFor: () => new Promise(() => undefined) },
            }),
        });
        track(instance);

        const started = Date.now();
        const response = await post(instance, `/api/jobs/${ID}/stop`, {});

        expect(response.statusCode).toBe(200);
        expect(Date.now() - started).toBeLessThan(STOP_CASCADE_BUDGET_MS * 3);
    });

    it('refuses a finished task, naming its status', async () => {
        const instance = await harnessWith(stubStore({ stop: { result: 'conflict', status: 'succeeded' } }));
        const response = await post(instance, `/api/jobs/${ID}/stop`, {});
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe('NOT_STOPPABLE');
        expect(response.json().status).toBe('succeeded');
    });
});

describe('POST /api/jobs/:id/archive and /unarchive', () => {
    it('archives the thread', async () => {
        const store = stubStore({ archive: { result: 'ok', rootJobId: ID } });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/archive`, {});

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: ID, archived: true });
        expect(store.archived).toEqual([{ id: ID, archivedBy: null }]);
    });

    it('unarchives the thread', async () => {
        const store = stubStore({ unarchive: { result: 'ok' } });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/unarchive`, {});

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: ID, archived: false });
        expect(store.unarchived).toEqual([ID]);
    });

    it('says how many tasks an archive takes along, before it', async () => {
        const instance = await harnessWith(stubStore({ archivePreview: { below: 7, running: 2 } }));
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}/archive-preview` });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ below: 7, running: 2 });
    });

    it('answers a preview of an unknown task 404, and a failed read 503, never zero', async () => {
        const missing = await harnessWith(stubStore({ archivePreview: 'missing' }));
        expect((await missing.inject({ method: 'GET', url: `/api/jobs/${ID}/archive-preview` })).statusCode).toBe(404);
        const failing = await harnessWith(stubStore({ fail: true }));
        const response = await failing.inject({ method: 'GET', url: `/api/jobs/${ID}/archive-preview` });
        expect(response.statusCode).toBe(503);
        expect(response.json()).not.toHaveProperty('below');
    });

    it('refuses to unarchive a task that is not archived', async () => {
        const instance = await harnessWith(stubStore({ unarchive: 'not_archived' }));
        const response = await post(instance, `/api/jobs/${ID}/unarchive`, {});
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe('TASK_NOT_ARCHIVED');
    });

    it('is gone: no route removes a task', async () => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/remove`, {});
        expect(response.statusCode).toBe(404);
    });

    describe('POST /api/jobs/:id/reopen', () => {
        it('reopens a done task', async () => {
            const store = stubStore({ reopen: { result: 'ok' } });
            const instance = await harnessWith(store);

            const response = await post(instance, `/api/jobs/${ID}/reopen`, {});

            expect(response.statusCode).toBe(200);
            expect(response.json()).toEqual({ id: ID, reopened: true });
            expect(store.reopened).toEqual([ID]);
        });

        // The done stamp is the only thing reopen reverses: a task that was never closed has
        // nothing to reopen, and the refusal names that rather than pretending to succeed.
        it('refuses a task that is not done', async () => {
            const instance = await harnessWith(stubStore({ reopen: 'not_done' }));
            const response = await post(instance, `/api/jobs/${ID}/reopen`, {});
            expect(response.statusCode).toBe(409);
            expect(response.json().code).toBe('TASK_NOT_DONE');
        });

        // The worktree a follow-up resumes in is gone — reopen cannot give it back.
        it('refuses once the worktree reclaim has run', async () => {
            const instance = await harnessWith(stubStore({ reopen: 'reclaimed' }));
            const response = await post(instance, `/api/jobs/${ID}/reopen`, {});
            expect(response.statusCode).toBe(409);
            expect(response.json().code).toBe('WORKTREE_RECLAIMED');
        });

        // A driver is mid-removal: retry once the reclaim settles rather than reopening over a
        // tree that is about to come down.
        it('refuses while a reclaim is in flight', async () => {
            const instance = await harnessWith(stubStore({ reopen: 'reclaiming' }));
            const response = await post(instance, `/api/jobs/${ID}/reopen`, {});
            expect(response.statusCode).toBe(409);
            expect(response.json().code).toBe('RECLAIM_IN_PROGRESS');
        });
    });
});

describe('POST /api/jobs/:id/wait/cancel', () => {
    it('cancels the thread\u2019s open wait, recording the caller', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/wait/cancel`, {});

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: ID, cancelled: true });
        expect(store.cancelledWaits).toEqual([{ id: ID, cancelledBy: null }]);
    });

    it('answers 409 NO_OPEN_WAIT when the thread has no open wait', async () => {
        const instance = await harnessWith(stubStore({ cancelWait: 'no_wait' }));
        const response = await post(instance, `/api/jobs/${ID}/wait/cancel`, {});
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe('NO_OPEN_WAIT');
    });
});

describe('POST /api/jobs/:id/wait/poke', () => {
    it('reports a woken round', async () => {
        const store = stubStore({ pokeWait: { result: 'ok', woken: true } });
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/wait/poke`, {});

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: ID, woken: true });
        expect(store.pokes).toEqual([{ id: ID, pokedBy: null }]);
    });

    it('reports woken: false when nothing was parked to wake', async () => {
        const instance = await harnessWith(stubStore({ pokeWait: { result: 'ok', woken: false } }));
        const response = await post(instance, `/api/jobs/${ID}/wait/poke`, {});
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: ID, woken: false });
    });

    it('answers 409 NO_OPEN_WAIT when the thread has no open wait', async () => {
        const instance = await harnessWith(stubStore({ pokeWait: 'no_wait' }));
        const response = await post(instance, `/api/jobs/${ID}/wait/poke`, {});
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe('NO_OPEN_WAIT');
    });
});

describe('lifecycle actor attribution', () => {
    // Stop, done and archive are a person's verdict (docs/auth.md), and the actor comes off the
    // session — never a body — on the create route's exact rule. Without an auth store the actor
    // is null, the state every AUTH_MODE=none deployment is in; the captures above pin that.

    const signedInHarness = async (role: 'admin' | 'member' = 'member') => {
        const auth = memoryAuthStore();
        const config = testConfig({ auth: githubAuth() });
        const store = stubStore();
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({
                config,
                jobs: store,
                telemetry: stubTelemetryClient(),
                repos: staticRepoSource([TRACKED]),
            }),
            auth,
        });
        track(instance);
        const caller = auth.seedMember('test-org', 'octocat', role);
        const cookie = await signedIn(auth, caller);
        return { instance, store, caller, cookie };
    };

    const postAs = (instance: FastifyInstance, url: string, cookie: string, payload: unknown = {}) =>
        instance.inject({ method: 'POST', url, payload: payload as object, headers: { cookie } });

    const patchAs = (instance: FastifyInstance, url: string, cookie: string, payload: unknown = {}) =>
        instance.inject({ method: 'PATCH', url, payload: payload as object, headers: { cookie } });

    it('create records the signed-in caller as the author', async () => {
        const { instance, store, caller, cookie } = await signedInHarness();

        const response = await postAs(instance, '/api/jobs', cookie, { command: 'echo hi', repo: 'acme/web' });

        expect(response.statusCode).toBe(201);
        expect(store.created).toEqual([
            {
                command: 'echo hi',
                createdBy: caller.user.id,
                repo: 'acme/web',
                executor: null,
                executorScope: 'user',
            },
        ]);
    });

    it('follow-up records the signed-in caller', async () => {
        const { instance, store, caller, cookie } = await signedInHarness();

        const response = await postAs(instance, `/api/jobs/${ID}/follow-up`, cookie, { command: 'again, tighter' });

        expect(response.statusCode).toBe(201);
        expect(store.followUps).toEqual([{ parentId: ID, command: 'again, tighter', createdBy: caller.user.id }]);
    });

    it('retry records the signed-in caller', async () => {
        const { instance, store, caller, cookie } = await signedInHarness();

        const response = await postAs(instance, `/api/jobs/${ID}/retry`, cookie);

        expect(response.statusCode).toBe(201);
        expect(store.retries).toEqual([{ id: ID, createdBy: caller.user.id }]);
    });

    it('edit records the signed-in caller', async () => {
        const { instance, store, caller, cookie } = await signedInHarness();

        const response = await patchAs(instance, `/api/jobs/${ID}`, cookie, { command: 'now, tighter' });

        expect(response.statusCode).toBe(200);
        expect(store.edited).toEqual([{ id: ID, command: 'now, tighter', caller: caller.user.id }]);
    });

    it('stop records the signed-in caller', async () => {
        const { instance, store, caller, cookie } = await signedInHarness();

        const response = await postAs(instance, `/api/jobs/${ID}/stop`, cookie);

        expect(response.statusCode).toBe(200);
        expect(store.stopped).toEqual([{ id: ID, stoppedBy: caller.user.id }]);
    });

    it('done records the signed-in caller', async () => {
        const { instance, store, caller, cookie } = await signedInHarness();

        const response = await postAs(instance, `/api/jobs/${ID}/done`, cookie);

        expect(response.statusCode).toBe(200);
        expect(store.markedDone).toEqual([{ id: ID, doneBy: caller.user.id }]);
    });

    it('archive records the signed-in caller', async () => {
        const { instance, store, caller, cookie } = await signedInHarness();

        const response = await postAs(instance, `/api/jobs/${ID}/archive`, cookie);

        expect(response.statusCode).toBe(200);
        expect(store.archived).toEqual([{ id: ID, archivedBy: caller.user.id }]);
    });

    it('wait-cancel records the signed-in caller', async () => {
        const { instance, store, caller, cookie } = await signedInHarness();

        const response = await postAs(instance, `/api/jobs/${ID}/wait/cancel`, cookie);

        expect(response.statusCode).toBe(200);
        expect(store.cancelledWaits).toEqual([{ id: ID, cancelledBy: caller.user.id }]);
    });

    it('wait-poke records the signed-in caller', async () => {
        const { instance, store, caller, cookie } = await signedInHarness();

        const response = await postAs(instance, `/api/jobs/${ID}/wait/poke`, cookie);

        expect(response.statusCode).toBe(200);
        expect(store.pokes).toEqual([{ id: ID, pokedBy: caller.user.id }]);
    });

    // The role is the route's question; the store gets the verdict as a trailing flag.
    const adminVerbs = [
        ['follow-up', `/api/jobs/${ID}/follow-up`, { command: 'again, tighter' }],
        ['retry', `/api/jobs/${ID}/retry`, {}],
        ['wait-cancel', `/api/jobs/${ID}/wait/cancel`, {}],
        ['wait-poke', `/api/jobs/${ID}/wait/poke`, {}],
    ] as const;

    it.each(adminVerbs)('%s forwards admin=true for an admin caller', async (verb, url, payload) => {
        const { instance, store, cookie } = await signedInHarness('admin');

        const response = await postAs(instance, url, cookie, payload);

        expect(response.statusCode).toBeLessThan(300);
        expect(store.adminFlags).toEqual([{ verb, admin: true }]);
    });

    it.each(adminVerbs)('%s forwards admin=false for a member caller', async (verb, url, payload) => {
        const { instance, store, cookie } = await signedInHarness('member');

        const response = await postAs(instance, url, cookie, payload);

        expect(response.statusCode).toBeLessThan(300);
        expect(store.adminFlags).toEqual([{ verb, admin: false }]);
    });

    it('the idempotency key on an admin follow-up is forwarded unchanged', async () => {
        const { instance, store, cookie } = await signedInHarness('admin');

        const response = await instance.inject({
            method: 'POST',
            url: `/api/jobs/${ID}/follow-up`,
            payload: { command: 'again, tighter' },
            headers: { cookie, 'idempotency-key': 'admin-key-1' },
        });

        expect(response.statusCode).toBe(201);
        expect(store.adminFlags).toEqual([{ verb: 'follow-up', admin: true }]);
        expect(store.idempotencies[0]).toMatchObject({ key: 'admin-key-1' });
    });

    it.each([
        ['follow-up', `/api/jobs/${ID}/follow-up`, { command: 'again' }, { followUp: 'forbidden' as const }],
        ['retry', `/api/jobs/${ID}/retry`, {}, { retry: 'forbidden' as const }],
        ['wait cancel', `/api/jobs/${ID}/wait/cancel`, {}, { cancelWait: 'forbidden' as const }],
        ['wait poke', `/api/jobs/${ID}/wait/poke`, {}, { pokeWait: 'forbidden' as const }],
    ])('%s refusal names the admin path', async (_verb, url, payload, options) => {
        const auth = memoryAuthStore();
        const config = testConfig({ auth: githubAuth() });
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({
                config,
                jobs: stubStore(options),
                telemetry: stubTelemetryClient(),
                repos: staticRepoSource([TRACKED]),
            }),
            auth,
        });
        track(instance);
        const cookie = await signedIn(auth, auth.seedMember('test-org', 'octocat'));

        const response = await postAs(instance, url, cookie, payload);

        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ code: 'FORBIDDEN' });
        expect(response.json().error).toContain('or an organization admin can');
    });
});

describe('POST /api/reclaims/claim', () => {
    const claim: ReclaimClaim = {
        id: '55555555-5555-4555-8555-555555555555',
        token: TOKEN,
        rootJobId: ID,
        repo: 'acme/web',
        workspacePath: 'test-org/user-7',
        leaseExpiresAt: '2026-08-21T12:05:00.000Z',
    };

    it('hands the driver a reclaim with its work order and lease', async () => {
        const instance = await harnessWith(stubStore({ reclaimClaim: claim }));
        const response = await post(instance, '/api/reclaims/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(claim);
    });

    // The idle poll is the common case: recognisable without parsing a body, like the job claim.
    it('answers 204 when the queue is empty', async () => {
        const instance = await harnessWith(stubStore({ reclaimClaim: null }));
        const response = await post(instance, '/api/reclaims/claim', { worker: 'w1' });
        expect(response.statusCode).toBe(204);
        expect(response.body).toBe('');
    });

    it('requires a worker id and a sane lease window', async () => {
        const instance = await harnessWith(stubStore());
        expect((await post(instance, '/api/reclaims/claim', {})).statusCode).toBe(400);
        expect((await post(instance, '/api/reclaims/claim', { worker: 'w1', leaseSeconds: 0 })).statusCode).toBe(400);
    });

    // The same scan the job claim walks (the registry's order is stable, so the pattern is shared):
    // one board's failure must not block the others, and the starting board must rotate.
    it('keeps polling later boards when one board fails', async () => {
        const failing = stubStore();
        failing.claimReclaim = async () => {
            throw new Error('mint failed');
        };
        const healthy = stubStore({ reclaimClaim: claim });
        const instance = await harnessOfBoards([
            ['org-a', failing],
            ['org-b', healthy],
        ]);
        const response = await postAsWorker(instance, '/api/reclaims/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(claim);
    });

    it('rotates the starting board across polls', async () => {
        const fromA: ReclaimClaim = { ...claim, repo: 'acme/a' };
        const fromB: ReclaimClaim = { ...claim, repo: 'acme/b' };
        const instance = await harnessOfBoards([
            ['org-a', stubStore({ reclaimClaim: fromA })],
            ['org-b', stubStore({ reclaimClaim: fromB })],
        ]);
        const first = await postAsWorker(instance, '/api/reclaims/claim', { worker: 'w1', leaseSeconds: 300 });
        const second = await postAsWorker(instance, '/api/reclaims/claim', { worker: 'w1', leaseSeconds: 300 });
        expect(first.json().repo).toBe('acme/a');
        expect(second.json().repo).toBe('acme/b');
    });
});

describe('POST /api/reclaims/:id/ack', () => {
    const RECLAIM_ID = '55555555-5555-4555-8555-555555555555';

    it("acks the reclaim under the acquisition's token", async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/reclaims/${RECLAIM_ID}/ack`, { token: TOKEN });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: RECLAIM_ID });
        expect(store.reclaimAcks).toEqual([{ id: RECLAIM_ID, token: TOKEN }]);
    });

    it.each([
        ['a missing token', {}],
        ['a non-uuid token', { token: 'w1' }],
        ['a worker name in place of the token', { worker: 'w1' }],
    ])('refuses %s', async (_label, payload) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, `/api/reclaims/${RECLAIM_ID}/ack`, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_TOKEN');
        expect(store.reclaimAcks).toEqual([]);
    });

    it.each([
        ['lost', 409, 'LEASE_LOST'],
        ['missing', 404, 'NOT_FOUND'],
    ] as const)('answers %s as %i', async (verdict, status, code) => {
        const instance = await harnessWith(stubStore({ ackReclaim: verdict }));
        const response = await post(instance, `/api/reclaims/${RECLAIM_ID}/ack`, { token: TOKEN });
        expect(response.statusCode).toBe(status);
        expect(response.json().code).toBe(code);
    });
});

describe('POST /api/reclaims/:id/renew', () => {
    const RECLAIM_ID = '55555555-5555-4555-8555-555555555555';

    it("renews the reclaim's lease under the acquisition's token", async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/reclaims/${RECLAIM_ID}/renew`, {
            token: TOKEN,
            leaseSeconds: 600,
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ leaseExpiresAt: '2026-08-21T12:10:00.000Z' });
        expect(store.reclaimRenewals).toEqual([{ id: RECLAIM_ID, token: TOKEN, leaseSeconds: 600 }]);
    });

    it.each([
        [{ result: 'lost' }, 409, 'LEASE_LOST'],
        [{ result: 'missing' }, 404, 'NOT_FOUND'],
    ] as const)('answers %o as %i', async (verdict, status, code) => {
        const instance = await harnessWith(stubStore({ renewReclaim: verdict }));
        const response = await post(instance, `/api/reclaims/${RECLAIM_ID}/renew`, {
            token: TOKEN,
            leaseSeconds: 300,
        });
        expect(response.statusCode).toBe(status);
        expect(response.json().code).toBe(code);
    });

    it.each([
        ['a missing token', { leaseSeconds: 300 }, 'BAD_TOKEN'],
        ['a non-uuid token', { token: 'w1', leaseSeconds: 300 }, 'BAD_TOKEN'],
        ['a zero lease', { token: TOKEN, leaseSeconds: 0 }, 'BAD_LEASE'],
        ['a fractional lease', { token: TOKEN, leaseSeconds: 1.5 }, 'BAD_LEASE'],
        ['a lease past the maximum', { token: TOKEN, leaseSeconds: 1_000_000 }, 'BAD_LEASE'],
    ])('refuses %s', async (_label, payload, code) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, `/api/reclaims/${RECLAIM_ID}/renew`, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe(code);
        expect(store.reclaimRenewals).toEqual([]);
    });
});

describe('POST /api/jobs/:id/follow-up', () => {
    // The executor is NOT taken from the body, even if a stale client sends one: the adjustment
    // is bound to the executor that ran the task, copied from the parent at insert.
    it('queues a follow-up on a finished task, ignoring any executor in the body', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/follow-up`, {
            command: 'now adjust the tone',
            executor: 'some-other-executor',
        });

        expect(response.statusCode).toBe(201);
        expect(response.json()).toEqual({ id: FOLLOW_UP_ID, status: 'queued' });
        // `createdBy` comes from the caller, never the body — the same rule as create.
        expect(store.followUps).toEqual([{ parentId: ID, command: 'now adjust the tone', createdBy: null }]);
    });

    it.each([
        ['a missing command', {}],
        ['an empty command', { command: '' }],
        ['whitespace only', { command: '   ' }],
        ['a non-string command', { command: 42 }],
        ['an oversized command', { command: 'x'.repeat(16_385) }],
    ])('refuses %s', async (_label, payload) => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/follow-up`, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_COMMAND');
    });

    it.each([
        ['an empty executor', ''],
        ['an executor with a path separator', 'a/b'],
        ['a non-string executor', 7],
    ])('ignores a stale %s in the body', async (_label, executor) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, `/api/jobs/${ID}/follow-up`, { command: 'again', executor });
        expect(response.statusCode).toBe(201);
        expect(store.followUps).toEqual([{ parentId: ID, command: 'again', createdBy: null }]);
    });

    // The agent never changes in a thread: a follow-up may pick a model, never an agent or a profile.
    it('hands a chosen model to the store and ignores an agent or executor beside it', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, `/api/jobs/${ID}/follow-up`, {
            command: 'again',
            model: 'm-next',
            agentType: 'opencode',
            executor: 'other',
        });
        expect(response.statusCode).toBe(201);
        expect(store.followUps).toEqual([{ parentId: ID, command: 'again', createdBy: null, model: 'm-next' }]);
    });

    it.each([
        ['an empty model', ''],
        ['a model over 200 characters', 'm'.repeat(201)],
        ['a non-string model', 7],
    ])('refuses %s on a follow-up with 400', async (_label, model) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, `/api/jobs/${ID}/follow-up`, { command: 'again', model });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_BODY');
        expect(store.followUps).toEqual([]);
    });

    // Create checks the tracked list; a follow-up inherits the root's repo and is not re-checked.
    it('queues a follow-up on a thread whose repo has left the tracked list (201)', async () => {
        const store = stubStore();
        const instance = await harnessWith(store, undefined, stubTelemetryClient(), staticRepoSource([]));

        const response = await post(instance, `/api/jobs/${ID}/follow-up`, { command: 'again' });

        expect(response.statusCode).toBe(201);
        expect(store.followUps).toHaveLength(1);
    });

    it.each([
        ['a parent that is still moving', 'not_finished', 'NOT_FINISHED'],
        ['a task the user has marked done', 'task_done', 'TASK_DONE'],
    ])('answers 409 for %s', async (_label, verdict, code) => {
        const instance = await harnessWith(stubStore({ followUp: verdict as FollowUpRefusal }));
        const response = await post(instance, `/api/jobs/${ID}/follow-up`, { command: 'again' });
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe(code);
    });
});

describe('POST /api/jobs/:id/retry', () => {
    // Retry takes NOTHING from the body: the command is the thread head's, copied at insert, and
    // everything else about the run comes from the thread. A stale body is ignored, never read.
    it('queues a retry taking nothing from the body', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await post(instance, `/api/jobs/${ID}/retry`, { command: 'ignored', executor: 'ignored' });

        expect(response.statusCode).toBe(201);
        expect(response.json()).toEqual({ id: RETRY_ID, status: 'queued' });
        expect(store.retries).toEqual([{ id: ID, createdBy: null }]);
    });

    it('queues a retry on a thread whose repo has left the tracked list (201)', async () => {
        const store = stubStore();
        const instance = await harnessWith(store, undefined, stubTelemetryClient(), staticRepoSource([]));

        const response = await post(instance, `/api/jobs/${ID}/retry`, {});

        expect(response.statusCode).toBe(201);
        expect(store.retries).toHaveLength(1);
    });

    it.each([
        ['a task that is still moving', 'not_finished', 'NOT_FINISHED'],
        ['a task the user has marked done', 'task_done', 'TASK_DONE'],
    ])('answers 409 for %s', async (_label, verdict, code) => {
        const instance = await harnessWith(stubStore({ retry: verdict as RetryRefusal }));
        const response = await post(instance, `/api/jobs/${ID}/retry`, {});
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe(code);
    });
});

describe('PATCH /api/jobs/:id', () => {
    // The queued task's command is editable in place: same id, same thread, no
    // stop-and-recreate. The store decides every refusal atomically with the write.
    it('edits a queued task\u2019s command', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await patch(instance, `/api/jobs/${ID}`, { command: 'now run the fast tests' });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ id: ID, status: 'queued', command: 'now run the fast tests' });
        expect(store.edited).toEqual([{ id: ID, command: 'now run the fast tests', caller: null }]);
    });

    it.each([
        ['a missing command', {}],
        ['an empty command', { command: '' }],
        ['whitespace only', { command: '   ' }],
        ['a non-string command', { command: 42 }],
        ['an oversized command', { command: 'x'.repeat(16_385) }],
    ])('refuses %s', async (_label, payload) => {
        const instance = await harnessWith(stubStore());
        const response = await patch(instance, `/api/jobs/${ID}`, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_COMMAND');
    });

    // Once claimed the command is the run's input — a moving task is not editable, and the
    // refusal names the status the store answered with.
    it('answers 409 NOT_QUEUED once claimed, naming its status', async () => {
        const instance = await harnessWith(stubStore({ edit: { result: 'not_queued', status: 'running' } }));
        const response = await patch(instance, `/api/jobs/${ID}`, { command: 'again' });
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe('NOT_QUEUED');
        expect(response.json().status).toBe('running');
    });

    // A workflow row's command is the interpolated entry prompt — the raw chat line was never
    // stored, so there is nothing to edit from. Refused, not re-interpolated.
    it('answers 409 for a workflow row whose command a prompt built', async () => {
        const instance = await harnessWith(stubStore({ edit: 'workflow' }));
        const response = await patch(instance, `/api/jobs/${ID}`, { command: 'again' });
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe('WORKFLOW_COMMAND_FROZEN');
    });
});

describe('POST /api/jobs/:id/done', () => {
    it('marks a finished task done and is idempotent about it', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const first = await post(instance, `/api/jobs/${ID}/done`, {});
        const second = await post(instance, `/api/jobs/${ID}/done`, {});

        expect(first.statusCode).toBe(200);
        expect(first.json()).toEqual({ id: ID, status: 'succeeded', doneAt: '2026-08-21T12:10:00.000Z' });
        expect(second.statusCode).toBe(200);
        expect(store.markedDone).toEqual([
            { id: ID, doneBy: null },
            { id: ID, doneBy: null },
        ]);
    });

    it('answers 409 for a task that is still moving', async () => {
        const instance = await harnessWith(stubStore({ done: 'conflict' }));
        const response = await post(instance, `/api/jobs/${ID}/done`, {});
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe('NOT_FINISHED');
    });
});

describe('POST /api/jobs/:id/complete', () => {
    const done = { leaseToken: TOKEN, status: 'succeeded', exitCode: 0, output: 'hello' };

    it('records the outcome', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const response = await post(instance, `/api/jobs/${ID}/complete`, done);
        expect(response.statusCode).toBe(200);
        expect(store.completed).toEqual([
            {
                id: ID,
                output: 'hello',
                contextTokens: null,
                contextCostUsd: null,
                modelUsage: null,
                agentTurns: null,
                setupMs: null,
                summary: null,
                answer: null,
                failureKind: null,
                failureCause: null,
                evidence: null,
            },
        ]);
    });

    // The verdict-moment done-ness of the job's whole thread — every member terminal AND the
    // user's done — computed in the store's complete transaction and relayed verbatim: the
    // driver's worktree reclaim decides on this instead of reading the thread back.
    // The reclaim row a threadDone verdict queued rides beside it.
    it('answers the 200 body with the thread done-ness and its reclaim, true and false', async () => {
        const reclaimId = '00000000-0000-4000-8000-0000000000aa';
        const finished = await harnessWith(stubStore({ verdict: 'ok', threadDone: true, reclaimId }));
        const yes = await post(finished, `/api/jobs/${ID}/complete`, done);
        expect(yes.statusCode).toBe(200);
        expect(yes.json()).toEqual({ id: ID, status: 'succeeded', threadDone: true, reclaimId });

        const ongoing = await harnessWith(stubStore({ verdict: 'ok', threadDone: false }));
        const no = await post(ongoing, `/api/jobs/${ID}/complete`, done);
        expect(no.statusCode).toBe(200);
        expect(no.json()).toEqual({ id: ID, status: 'succeeded', threadDone: false, reclaimId: null });
    });

    // What rides the verdict into the store: the close-time summary (truncated, blank → null), the
    // context the run reached, the agent-turn count, the structured failure kind (a dead
    // `.bellows.yaml` service is its own kind).
    // Absent stores null — unmeasured, never zero or an empty string.
    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
        ['the run summary, bounded', { summary: 'x'.repeat(600) }, { summary: 'x'.repeat(512) }],
        ['null for an empty summary', { summary: '   ' }, { summary: null }],
        ['the full answer, line breaks kept', { answer: 'One.\n\nTwo.' }, { answer: 'One.\n\nTwo.' }],
        ['the full answer, bounded', { answer: 'x'.repeat(16_100) }, { answer: 'x'.repeat(16_000) }],
        ['null for an empty answer', { answer: '  ' }, { answer: null }],
        ['the answer without NUL characters', { answer: 'a\u0000b' }, { answer: 'ab' }],
        [
            'the context stats',
            { contextTokens: 90433, contextCostUsd: 0.31 },
            { contextTokens: 90433, contextCostUsd: 0.31 },
        ],
        [
            'the per-model usage, an unreported figure null and a measured zero zero',
            { modelUsage: [{ model: 'model-a', input: 5, output: 0, costUsd: 0.5, extra: 'dropped' }] },
            {
                modelUsage: [
                    { model: 'model-a', input: 5, output: 0, cacheRead: null, cacheCreation: null, costUsd: 0.5 },
                ],
            },
        ],
        ['null for an empty usage list', { modelUsage: [] }, { modelUsage: null }],
        ['null when the report carries no usage', {}, { modelUsage: null }],
        ['the agent-turn count when the driver measured one', { agentTurns: 11 }, { agentTurns: 11 }],
        ['null when the report carries no agent-turn count', {}, { agentTurns: null }],
        ['the environment.setup time when the driver ran setup', { setupMs: 4200 }, { setupMs: 4200 }],
        ['null when the report carries no setup time', {}, { setupMs: null }],
        ['the timeout failure kind', { status: 'failed', failureKind: 'timeout' }, { failureKind: 'timeout' }],
        ['the services failure kind', { status: 'failed', failureKind: 'services' }, { failureKind: 'services' }],
        ['the blocked failure kind', { status: 'failed', failureKind: 'blocked' }, { failureKind: 'blocked' }],
        ['the policy failure kind', { status: 'failed', failureKind: 'policy' }, { failureKind: 'policy' }],
        ['null when the report carries no failure kind', {}, { failureKind: null }],
    ])('hands the store %s', async (_label, fields, stored) => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const response = await post(instance, `/api/jobs/${ID}/complete`, { ...done, ...fields });
        expect(response.statusCode).toBe(200);
        expect(store.completed[0]).toMatchObject(stored);
    });

    // A verdict carries no tree-change read any more; like any key the route does not know, it is ignored.
    it.each([true, 'yes'])('ignores a treeChanged of %s and hands the store none', async (treeChanged) => {
        const store = stubStore({ verdict: 'ok' });
        const handed: object[] = [];
        const complete = store.complete.bind(store);
        store.complete = async (id, token, fields) => {
            handed.push(fields);
            return complete(id, token, fields);
        };
        const instance = await harnessWith(store);
        const response = await post(instance, `/api/jobs/${ID}/complete`, { ...done, treeChanged });
        expect(response.statusCode).toBe(200);
        expect(handed).toHaveLength(1);
        expect(handed[0]).not.toHaveProperty('treeChanged');
    });

    it('hands the store the verdict’s evidence record, rebuilt field by field', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const evidence = { treeBefore: 'h:1', treeAfter: null, gates: 'passed' };
        const response = await post(instance, `/api/jobs/${ID}/complete`, {
            ...done,
            evidence: { ...evidence, extra: 'dropped' },
        });
        expect(response.statusCode).toBe(200);
        expect(store.completed[0]).toMatchObject({ evidence });
        expect(store.completed[0]?.evidence).not.toHaveProperty('extra');
    });

    // Issue #581: the cause under a gate, publish or helper failure lands beside the kind; the
    // board recovers by it, so a cause that cannot be one of those kinds' is refused, never stored.
    it('records the failure cause beside a publish kind, and null when absent', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);
        const failed = { ...done, status: 'failed', failureKind: 'publish' };
        const caused = await post(instance, `/api/jobs/${ID}/complete`, { ...failed, failureCause: 'conflict' });
        expect(caused.statusCode).toBe(200);
        expect((await post(instance, `/api/jobs/${ID}/complete`, failed)).statusCode).toBe(200);
        expect(store.completed.map((row) => row.failureCause)).toEqual(['conflict', null]);
    });

    // Every malformed field is refused before the store can be told anything.
    it.each<[string, string, Record<string, unknown>]>([
        ['a non-string summary', 'BAD_SUMMARY', { summary: 42 }],
        ['a non-string answer', 'BAD_ANSWER', { answer: 42 }],
        ['a negative count', 'BAD_AGENT_TURNS', { agentTurns: -1 }],
        ['a fractional count', 'BAD_AGENT_TURNS', { agentTurns: 2.5 }],
        ['a string count', 'BAD_AGENT_TURNS', { agentTurns: 'eleven' }],
        // int4 is the column's type: an over-range value would fail the verdict's transaction
        // and leave a finished run unsettled, so the route is the boundary.
        ['a count above the int4 maximum', 'BAD_AGENT_TURNS', { agentTurns: 2_147_483_648 }],
        ['a negative setup time', 'BAD_SETUP_MS', { setupMs: -1 }],
        ['a fractional setup time', 'BAD_SETUP_MS', { setupMs: 1.5 }],
        ['a string setup time', 'BAD_SETUP_MS', { setupMs: '4s' }],
        ['a setup time past the safe integer range', 'BAD_SETUP_MS', { setupMs: 2 ** 53 }],
        ['a negative token count', 'BAD_CONTEXT', { contextTokens: -1 }],
        ['an absurd token count', 'BAD_CONTEXT', { contextTokens: 100_000_001 }],
        ['a string cost', 'BAD_CONTEXT', { contextCostUsd: 'free' }],
        ['usage that is not a list', 'BAD_CONTEXT', { modelUsage: 'lots' }],
        ['a usage entry with no model', 'BAD_CONTEXT', { modelUsage: [{ input: 1 }] }],
        ['a fractional usage count', 'BAD_CONTEXT', { modelUsage: [{ model: 'm', input: 1.5 }] }],
        ['a negative usage count', 'BAD_CONTEXT', { modelUsage: [{ model: 'm', output: -1 }] }],
        ['a string usage cost', 'BAD_CONTEXT', { modelUsage: [{ model: 'm', costUsd: 'free' }] }],
        ['a negative cost', 'BAD_CONTEXT', { contextCostUsd: -0.01 }],
        ['evidence as a string', 'BAD_EVIDENCE', { evidence: 'h:1' }],
        [
            'evidence as an unknown gate outcome',
            'BAD_EVIDENCE',
            { evidence: { treeBefore: null, treeAfter: null, gates: 'maybe' } },
        ],
        [
            'evidence as an empty fingerprint',
            'BAD_EVIDENCE',
            { evidence: { treeBefore: '', treeAfter: null, gates: 'none' } },
        ],
        [
            'evidence as an oversized fingerprint',
            'BAD_EVIDENCE',
            { evidence: { treeBefore: 'x'.repeat(257), treeAfter: null, gates: 'none' } },
        ],
        ['evidence as a missing fingerprint', 'BAD_EVIDENCE', { evidence: { treeAfter: null, gates: 'none' } }],
        ['an unknown failure kind', 'BAD_FAILURE_KIND', { failureKind: 'nope' }],
        ['a non-string failure kind', 'BAD_FAILURE_KIND', { failureKind: 3 }],
        ['an unknown cause', 'BAD_FAILURE_KIND', { status: 'failed', failureKind: 'gate', failureCause: 'nope' }],
        ['a non-string cause', 'BAD_FAILURE_KIND', { status: 'failed', failureKind: 'gate', failureCause: 3 }],
        ['a cause with no kind', 'BAD_FAILURE_KIND', { status: 'failed', failureCause: 'conflict' }],
        [
            'a cause under a kind that carries none',
            'BAD_FAILURE_KIND',
            { status: 'failed', failureKind: 'timeout', failureCause: 'transport' },
        ],
        ['a cause on a succeeded run', 'BAD_FAILURE_KIND', { status: 'succeeded', failureCause: 'verification' }],
        [
            'status succeeded with failureKind blocked',
            'BAD_FAILURE_KIND',
            { status: 'succeeded', failureKind: 'blocked' },
        ],
        ['status succeeded with failureKind gate', 'BAD_FAILURE_KIND', { status: 'succeeded', failureKind: 'gate' }],
        [
            'status succeeded with failureKind services',
            'BAD_FAILURE_KIND',
            { status: 'succeeded', failureKind: 'services' },
        ],
        ['an unknown status', 'BAD_STATUS', { status: 'dead' }],
        ['a fractional exit code', 'BAD_EXIT_CODE', { exitCode: 1.5 }],
        ['a non-string output', 'BAD_OUTPUT', { output: { tail: 'x' } }],
    ])('refuses %s with %s', async (_label, code, fields) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, `/api/jobs/${ID}/complete`, { ...done, ...fields });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe(code);
        expect(store.completed).toEqual([]);
    });

    // A body limit is not a length check: 128 KiB of output gets through it and would be stored.
    it('truncates output before it reaches the store', async () => {
        const store = stubStore({ verdict: 'ok' });
        const instance = await harnessWith(store);

        await post(instance, `/api/jobs/${ID}/complete`, { ...done, output: 'x'.repeat(100_000) });

        expect(store.completed[0]?.output).toHaveLength(64 * 1024);
    });
});

describe('GET /api/jobs', () => {
    const job: Job = {
        id: ID,
        baseBranch: null,
        title: null,
        titleOrigin: null,
        titleRevision: 0,
        command: 'echo hi',
        status: 'succeeded',
        attempts: 1,
        maxAttempts: 3,
        claimedBy: 'w1',
        createdBy: null,
        author: null,
        stoppedBy: null,
        doneBy: null,
        archivedAt: null,
        archivedBy: null,
        sessionId: '33333333-3333-4333-8333-333333333333',
        exitCode: 0,
        output: 'hello',
        failureKind: null,
        summary: null,
        repo: 'acme/web',
        executor: 'main',
        followUpTo: null,
        rootJobId: ID,
        workflowName: 'fix-issue',
        mode: WORKFLOW_MODE,
        doneAt: null,
        cancelRequestedAt: null,
        workspacePath: null,
        createdAt: '2026-08-21T12:00:00.000Z',
        startedAt: '2026-08-21T12:00:01.000Z',
        finishedAt: '2026-08-21T12:00:09.000Z',
        wallClockMs: null,
        agentTurns: null,
        taskWallClockMs: null,
        failureCause: null,
        gates: null,
        runtime: null,
        executorScope: USER_SCOPE,
        agentModel: null,
        resolvedModel: null,
        workflowNode: null,
        setupMs: null,
        interruptions: [],
        waitReason: null,
        waitingSince: null,
        waitTerminalReason: null,
        providerHold: null,
        publication: null,
        questions: [],
        waitingFor: [],
        hasTasksBelow: false,
        requestId: null,
        attachments: [],
        connections: [],
        bindingRevision: 0,
        integrationRequirements: [],
        executionUser: null,
        actingFor: null,
        agent: null,
        orchestratorRootJobId: null,
        subagent: null,
    };

    const author = {
        id: '3f1c1111-1111-4111-8111-111111111111',
        login: 'octocat',
        name: 'The Octocat',
        avatarUrl: null,
    };
    const stopper = { id: '3f1c2222-2222-4222-8222-222222222222', login: 'stopper', name: null, avatarUrl: null };

    it('carries the resolved author and lifecycle actors through verbatim', async () => {
        // The routes add nothing and drop nothing: authorship is the store's read-time join, and
        // the payload is exactly what it computed.
        const attributed = { ...job, createdBy: author.id, author, stoppedBy: stopper, doneBy: author };
        const instance = await harnessWith(stubStore({ job: attributed, thread: [attributed] }));

        const one = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}` });
        expect(one.json().author).toEqual(author);
        expect(one.json().stoppedBy).toEqual(stopper);
        expect(one.json().doneBy).toEqual(author);
        expect(one.json().createdBy).toBe(author.id);

        const thread = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}/thread` });
        expect(thread.json().jobs[0].author).toEqual(author);

        const list = await instance.inject({ method: 'GET', url: '/api/jobs' });
        expect(list.json().jobs[0].author).toEqual(author);
    });

    it('renders a pre-accounts row as author null, never a synthetic author', async () => {
        const instance = await harnessWith(stubStore({ job }));
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}` });
        expect(response.json().author).toBeNull();
        expect(response.json().createdBy).toBeNull();
    });

    it('reads one job', async () => {
        const instance = await harnessWith(stubStore({ job }));
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}` });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(job);
    });

    it("serves the row's stored mode on the detail read and the thread read", async () => {
        const objective: Job = { ...job, workflowName: null, mode: OBJECTIVE_MODE };
        const instance = await harnessWith(stubStore({ job: objective, thread: [objective] }));
        const one = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}` });
        expect(one.json().mode).toBe(OBJECTIVE_MODE);
        const thread = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}/thread` });
        expect(thread.json().jobs[0].mode).toBe(OBJECTIVE_MODE);
        const named = await harnessWith(stubStore({ job }));
        const detail = await named.inject({ method: 'GET', url: `/api/jobs/${ID}` });
        expect(detail.json().mode).toBe(WORKFLOW_MODE);
    });

    it('exposes the frozen workflow name on the detail, thread and list payloads — and null without one', async () => {
        const instance = await harnessWith(stubStore({ job, thread: [job] }));

        const one = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}` });
        expect(one.json().workflowName).toBe('fix-issue');
        const thread = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}/thread` });
        expect(thread.json().jobs[0].workflowName).toBe('fix-issue');
        const list = await instance.inject({ method: 'GET', url: '/api/jobs' });
        expect(list.json().jobs[0].workflowName).toBe('fix-issue');

        const workflowLess = { ...job, workflowName: null };
        const plain = await harnessWith(stubStore({ job: workflowLess }));
        expect((await plain.inject({ method: 'GET', url: `/api/jobs/${ID}` })).json().workflowName).toBeNull();
    });

    // The whole follow-up chain, and ANY member's id resolves to it — the UI keeps one task per
    // conversation, so the URL may name the root or any adjustment.
    it('reads the whole thread from any member of it', async () => {
        const child = { ...job, id: FOLLOW_UP_ID, command: 'now adjust the tone', followUpTo: ID, rootJobId: ID };
        const instance = await harnessWith(stubStore({ thread: [job, child] }));

        for (const member of [ID, FOLLOW_UP_ID]) {
            const response = await instance.inject({ method: 'GET', url: `/api/jobs/${member}/thread` });
            expect(response.statusCode).toBe(200);
            expect(response.json().jobs).toHaveLength(2);
        }
    });

    it('reads the budget of the tree a task belongs to, and 404s a task that does not exist', async () => {
        const budget = {
            rootTaskId: ID,
            descendants: { used: 3, max: 100, branch: { taskId: FOLLOW_UP_ID, used: 2 } },
            tokens: { used: 900, max: null, branch: { taskId: FOLLOW_UP_ID, used: 800 } },
        };
        const instance = await harnessWith(stubStore({ treeBudget: budget }));
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${FOLLOW_UP_ID}/tree-budget` });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(budget);
        const missing = await (await harnessWith(stubStore({}))).inject({
            method: 'GET',
            url: `/api/jobs/${ID}/tree-budget`,
        });
        expect(missing.statusCode).toBe(404);
    });

    it('answers the tree; 404 for no such task; 503 for a failed read, never an empty tree', async () => {
        const tree = {
            taskId: ID,
            above: [],
            total: 0,
            counts: { open: 0, questions: 0, failed: 0, finished: 0 },
            tasks: [],
            tokens: { used: 0, reported: 0 },
            questions: { total: 0, items: [] },
        } satisfies TaskTree;
        const store = stubStore({ tree });
        const response = await (await harnessWith(store)).inject({
            method: 'GET',
            url: `/api/jobs/${FOLLOW_UP_ID}/tree`,
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(tree);
        expect(store.treesRead).toEqual([{ id: FOLLOW_UP_ID, callerRootId: null }]);
        const missing = await (await harnessWith(stubStore({}))).inject({ method: 'GET', url: `/api/jobs/${ID}/tree` });
        expect(missing.statusCode).toBe(404);
        const down = await (await harnessWith(stubStore({ fail: true, tree }))).inject({
            method: 'GET',
            url: `/api/jobs/${ID}/tree`,
        });
        expect(down.statusCode).toBe(503);
        expect(down.json().tasks).toBeUndefined();
    });

    it('lists jobs', async () => {
        const instance = await harnessWith(stubStore({ job }));
        const response = await instance.inject({ method: 'GET', url: '/api/jobs?status=succeeded' });
        expect(response.statusCode).toBe(200);
        expect(response.json().jobs).toHaveLength(1);
    });

    it("passes the 'terminal' pseudo-status to the store — every settled verdict at once", async () => {
        const store = stubStore({ job });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: '/api/jobs?status=terminal&limit=30' });
        expect(response.statusCode).toBe(200);
        expect(store.listed).toEqual([{ status: 'terminal', repo: undefined, limit: 30 }]);
    });

    it('passes a repository filter to the store', async () => {
        const store = stubStore({ job });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: '/api/jobs?repo=acme/web' });
        expect(response.statusCode).toBe(200);
        expect(store.listed).toEqual([{ status: undefined, repo: 'acme/web', limit: 50 }]);
    });

    it.each([
        ['a repo without an owner', '/api/jobs?repo=web'],
        ['a repeated repo filter', '/api/jobs?repo=acme/web&repo=acme/api'],
    ])('refuses %s', async (_label, url) => {
        const instance = await harnessWith(stubStore({ job }));
        const response = await instance.inject({ method: 'GET', url });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_REPO');
    });

    it.each([
        ['an unknown status', '/api/jobs?status=pending', 'BAD_STATUS'],
        ['an over-cap limit', '/api/jobs?limit=1000', 'BAD_LIMIT'],
        ['a non-numeric limit', '/api/jobs?limit=lots', 'BAD_LIMIT'],
    ])('refuses %s', async (_label, url, code) => {
        const instance = await harnessWith(stubStore({ job }));
        const response = await instance.inject({ method: 'GET', url });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe(code);
    });
});

describe('GET /api/jobs/:id?waitFor=terminal — the settle long-poll (issue #323)', () => {
    // A moving run: the shape the long-poll is asked to watch.
    const job: Job = {
        id: ID,
        baseBranch: null,
        title: null,
        titleOrigin: null,
        titleRevision: 0,
        command: 'echo hi',
        status: 'running',
        attempts: 1,
        maxAttempts: 3,
        claimedBy: 'w1',
        createdBy: null,
        author: null,
        stoppedBy: null,
        doneBy: null,
        archivedAt: null,
        archivedBy: null,
        sessionId: null,
        exitCode: null,
        output: null,
        failureKind: null,
        summary: null,
        gates: null,
        runtime: null,
        repo: null,
        executor: null,
        followUpTo: null,
        rootJobId: ID,
        workflowName: null,
        mode: OBJECTIVE_MODE,
        workflowNode: null,
        waitReason: null,
        waitingSince: null,
        waitTerminalReason: null,
        providerHold: null,
        doneAt: null,
        cancelRequestedAt: null,
        workspacePath: null,
        createdAt: '2026-08-21T12:00:00.000Z',
        startedAt: '2026-08-21T12:00:01.000Z',
        finishedAt: null,
        wallClockMs: null,
        agentTurns: null,
        taskWallClockMs: null,
        failureCause: null,
        executorScope: USER_SCOPE,
        agentModel: null,
        resolvedModel: null,
        setupMs: null,
        interruptions: [],
        publication: null,
        questions: [],
        waitingFor: [],
        hasTasksBelow: false,
        requestId: null,
        attachments: [],
        connections: [],
        bindingRevision: 0,
        integrationRequirements: [],
        executionUser: null,
        actingFor: null,
        agent: null,
        orchestratorRootJobId: null,
        subagent: null,
    };

    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    it('refuses a waitFor value other than terminal', async () => {
        const store = stubStore({ job });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}?waitFor=finished` });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_WAIT_FOR');
        expect(store.waits).toEqual([]);
    });

    it.each([
        ['a non-numeric timeout', 'timeout=soon'],
        ['a zero timeout', 'timeout=0'],
        ['a negative timeout', 'timeout=-1'],
        ['a fractional timeout', 'timeout=1.5'],
        ['an empty timeout', 'timeout='],
        ['a space-prefixed timeout', 'timeout=%205'],
        ['a repeated timeout', 'timeout=1&timeout=2'],
    ])('refuses %s', async (_label, query) => {
        const store = stubStore({ job });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}?waitFor=terminal&${query}` });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_TIMEOUT');
        expect(store.waits).toEqual([]);
    });

    it('refuses a timeout without waitFor', async () => {
        const store = stubStore({ job });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}?timeout=5` });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_TIMEOUT');
        expect(store.waits).toEqual([]);
    });

    it('defaults the timeout and clamps it to the server-side cap', () => {
        expect(validateWaitQuery({})).toEqual({ ok: true, value: null });
        expect(validateWaitQuery({ waitFor: 'terminal' })).toEqual({ ok: true, value: { timeoutMs: 30_000 } });
        expect(validateWaitQuery({ waitFor: 'terminal', timeout: '5' })).toEqual({
            ok: true,
            value: { timeoutMs: 5_000 },
        });
        // Over the cap is clamped, not refused — the client asked for "as long as you allow";
        // a digit string past Number.MAX_SAFE_INTEGER clamps the same way rather than NaN-ing.
        expect(validateWaitQuery({ waitFor: 'terminal', timeout: '120' })).toEqual({
            ok: true,
            value: { timeoutMs: 60_000 },
        });
        expect(validateWaitQuery({ waitFor: 'terminal', timeout: '99999999999999999999' })).toEqual({
            ok: true,
            value: { timeoutMs: 60_000 },
        });
    });

    it('answers the job when the thread is already settled', async () => {
        const store = stubStore({ job });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}?waitFor=terminal` });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ...outcomeOf('terminal'), job });
        expect(store.waits).toEqual([{ id: ID, timeoutMs: 30_000 }]);
    });

    // The explicit wait result: every way a hold ends names itself, with the thread identity it
    // was judged on — including a requested id that is not the chain head.
    it.each<[string, SettleOutcome]>([
        ['terminal', outcomeOf('terminal')],
        ['timeout', outcomeOf('timeout')],
        ['parked on a workflow wait', outcomeOf('parked', { waitReason: 'pr_review' })],
        [
            'a non-head id whose head is terminal',
            outcomeOf('terminal', { headJobId: '22222222-2222-4222-8222-222222222222', headStatus: 'failed' }),
        ],
    ])('answers the %s result beside the job', async (_label, outcome) => {
        const store = stubStore({ job, waitFor: async () => outcome });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}?waitFor=terminal&timeout=5` });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ...outcome, job });
    });

    it('answers the plain job shape, with no wait result, when no wait was asked for', async () => {
        const store = stubStore({ job });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}` });
        expect(response.json()).toEqual(job);
        expect(store.waits).toEqual([]);
    });

    it('holds until the store settles', async () => {
        // A deferred, not a wall-clock sleep: a timer may fire a millisecond early by Date.now().
        let settle = (): void => undefined;
        const store = stubStore({
            job,
            waitFor: () =>
                new Promise((resolve) => {
                    settle = () => resolve(outcomeOf('terminal'));
                }),
        });
        const instance = await harnessWith(store);
        let answered = false;
        const pending = instance
            .inject({ method: 'GET', url: `/api/jobs/${ID}?waitFor=terminal&timeout=5` })
            .finally(() => {
                answered = true;
            });
        await vi.waitFor(() => expect(store.waits).toEqual([{ id: ID, timeoutMs: 5_000 }]));
        await sleep(50);
        expect(answered).toBe(false);
        settle();
        const response = await pending;
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ...outcomeOf('terminal'), job });
    });

    it('answers a timeout result with the current job when the hold elapses unsettled', async () => {
        const store = stubStore({
            job,
            waitFor: async (_id, timeoutMs) => {
                await sleep(timeoutMs);
                return outcomeOf('timeout');
            },
        });
        const instance = await harnessWith(store);
        const started = Date.now();
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}?waitFor=terminal&timeout=1` });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ...outcomeOf('timeout'), job });
        expect(Date.now() - started).toBeGreaterThanOrEqual(950);
        expect(store.waits).toEqual([{ id: ID, timeoutMs: 1_000 }]);
    });

    it('answers 404 for an unknown job without holding', async () => {
        const store = stubStore({ job: null });
        const instance = await harnessWith(store);
        const started = Date.now();
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}?waitFor=terminal&timeout=30` });
        expect(response.statusCode).toBe(404);
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    // The hold's null is its own answer — the wait ran and the org holds no such job — mapped to
    // the same 404 an unknown id on the plain read gets, after the hold, not instead of it.
    it('maps a null from the wait itself to 404, after holding', async () => {
        const store = stubStore({ job, waitFor: async () => null });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}?waitFor=terminal` });
        expect(response.statusCode).toBe(404);
        expect(store.waits).toEqual([{ id: ID, timeoutMs: 30_000 }]);
    });

    it('answers 503 when the wait itself fails, so the caller retries', async () => {
        const store = stubStore({ fail: true, job });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}?waitFor=terminal&timeout=5` });
        expect(response.statusCode).toBe(503);
        expect(response.json().code).toBe('UNAVAILABLE');
    });

    it('without wait parameters the read is unchanged', async () => {
        const store = stubStore({ job });
        const instance = await harnessWith(store);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}` });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(job);
        expect(store.waits).toEqual([]);
    });
});

describe('GET /api/jobs/:id/activity — the run-activity read (issue #339)', () => {
    // A started, session-bearing run — the shape the chart can draw is in. The fields the route
    // reads are the started/finished stamps and the session id; the rest rides along for type.
    const runJob: Job = {
        id: ID,
        baseBranch: null,
        title: null,
        titleOrigin: null,
        titleRevision: 0,
        command: 'echo hi',
        status: 'failed',
        attempts: 1,
        maxAttempts: 3,
        claimedBy: 'w1',
        createdBy: null,
        author: null,
        stoppedBy: null,
        doneBy: null,
        archivedAt: null,
        archivedBy: null,
        sessionId: '33333333-3333-4333-8333-333333333333',
        exitCode: null,
        output: 'killed after 7200000ms',
        summary: null,
        failureKind: 'timeout',
        repo: 'acme/web',
        executor: 'main',
        followUpTo: null,
        rootJobId: ID,
        workflowNode: null,
        workflowName: null,
        mode: OBJECTIVE_MODE,
        gates: null,
        runtime: null,
        doneAt: null,
        cancelRequestedAt: null,
        workspacePath: null,
        createdAt: '2026-09-22T20:46:16.000Z',
        startedAt: '2026-09-22T20:46:16.000Z',
        finishedAt: '2026-09-22T22:46:16.000Z',
        wallClockMs: null,
        agentTurns: null,
        taskWallClockMs: null,
        failureCause: null,
        executorScope: USER_SCOPE,
        agentModel: null,
        resolvedModel: null,
        setupMs: null,
        interruptions: [],
        waitReason: null,
        waitingSince: null,
        waitTerminalReason: null,
        providerHold: null,
        publication: null,
        questions: [],
        waitingFor: [],
        hasTasksBelow: false,
        requestId: null,
        attachments: [],
        connections: [],
        bindingRevision: 0,
        integrationRequirements: [],
        executionUser: null,
        actingFor: null,
        agent: null,
        orchestratorRootJobId: null,
        subagent: null,
    };

    const jobOf = (id: string, rootJobId: string, over: Partial<Job> = {}): Job => ({
        ...runJob,
        id,
        rootJobId,
        followUpTo: id === rootJobId ? null : rootJobId,
        ...over,
    });
    const activityOf = async (jobId: string, rootJobId: string, telemetry = stubTelemetryClient()) => {
        const instance = await harnessWith(stubStore({ job: jobOf(jobId, rootJobId) }), undefined, telemetry);
        return instance.inject({ method: 'GET', url: `/api/jobs/${jobId}/activity` });
    };
    const recordsOf = (jobId: string): ActivityRecords => ({
        gateRuns: [
            {
                jobId,
                executionId: '00000000-0000-4000-8000-000000000001',
                gate: 'test',
                source: 'adhoc',
                filtered: false,
                outcome: 'passed',
                startedAt: '2026-09-22T20:50:00.000Z',
                finishedAt: '2026-09-22T20:51:00.000Z',
            },
        ],
        reusedGates: [],
        prOperations: [
            {
                jobId,
                operationId: '00000000-0000-4000-8000-0000000000a1',
                operation: 'created',
                repo: 'acme/web',
                prNumber: 7,
                prUrl: 'https://github.com/acme/web/pull/7',
            },
        ],
        toolEvents: [],
    });

    const sum = (values: (number | null)[]): number | null =>
        values.every((v) => v === null) ? null : values.reduce<number>((a, v) => a + (v ?? 0), 0);

    it('answers the run usage, its buckets and the canonical task with the review included', async () => {
        const { ids, facts } = activityWorld();
        const telemetry = stubTelemetryClient({ taskFacts: () => facts });

        const response = await activityOf(ids.task, ids.task, telemetry);

        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body).toMatchObject({ jobId: ids.task, from: minute(0), to: minute(10), bucketMs: 60_000 });
        expect(body.usage.tokens).toEqual({ input: 7, output: 100, cacheRead: null, cacheCreation: null });
        expect(body.task.runs.map((r: { jobId: string; kind: string }) => [r.jobId, r.kind])).toEqual([
            [ids.task, 'run'],
            [ids.followUp, 'follow-up'],
            [ids.review, 'review'],
        ]);
        expect(body.task.usage.tokens).toEqual({ input: 7, output: 225, cacheRead: null, cacheCreation: null });
        expect(telemetry.activityCalls).toEqual([{ jobId: ids.task, rootJobId: ids.task, edits: true }]);
    });

    it('buckets sum to the run usage per type, and an unmeasured type stays null in every bucket', async () => {
        const { ids, facts } = activityWorld();
        const telemetry = stubTelemetryClient({ taskFacts: () => facts });
        const body = (await activityOf(ids.task, ids.task, telemetry)).json();

        for (const type of ['input', 'output', 'cacheRead', 'cacheCreation'] as const) {
            expect(sum(body.buckets.map((b: { tokens: Record<string, number | null> }) => b.tokens[type]))).toBe(
                body.usage.tokens[type]
            );
        }
        expect(body.buckets.every((b: { tokens: { cacheRead: null } }) => b.tokens.cacheRead === null)).toBe(true);
        // An empty bucket of a measured type is a measured zero, not a gap.
        expect(body.buckets[0].tokens.output).toBe(0);
        expect(sum(body.buckets.map((b: { edits: number | null }) => b.edits))).toBe(3);
    });

    it('does not read a run that measured no input as zero input (shared-session follow-up splits correctly)', async () => {
        const { ids, facts } = activityWorld();
        const body = (await activityOf(ids.followUp, ids.task, stubTelemetryClient({ taskFacts: () => facts }))).json();

        // Only the minute-15 output belongs to the follow-up; the gap amount is task-owned, the input was the first run's.
        expect(body.usage.tokens).toEqual({ input: null, output: 60, cacheRead: null, cacheCreation: null });
        expect(body.buckets.every((b: { tokens: { input: null } }) => b.tokens.input === null)).toBe(true);
        expect(body.buckets.every((b: { edits: null }) => b.edits === null)).toBe(true);
    });

    it('answers the same task from the root, the follow-up and the review id', async () => {
        const { ids, facts } = activityWorld();
        const telemetry = stubTelemetryClient({ taskFacts: () => facts });
        const [root, followUp, review] = await Promise.all([
            activityOf(ids.task, ids.task, telemetry),
            activityOf(ids.followUp, ids.task, telemetry),
            activityOf(ids.review, ids.review, telemetry),
        ]);

        expect(followUp.json().task).toEqual(root.json().task);
        expect(review.json().task).toEqual(root.json().task);
        expect(review.json().usage.tokens.output).toBe(25);
    });

    it('lists a review in task usage though the operational thread does not hold it', async () => {
        const { ids, facts } = activityWorld();
        const root = jobOf(ids.task, ids.task);
        const followUp = jobOf(ids.followUp, ids.task);
        const instance = await harnessWith(
            stubStore({ job: root, thread: [root, followUp] }),
            undefined,
            stubTelemetryClient({ taskFacts: () => facts })
        );

        const thread = (await instance.inject({ method: 'GET', url: `/api/jobs/${ids.task}/thread` })).json();
        const activity = (await instance.inject({ method: 'GET', url: `/api/jobs/${ids.task}/activity` })).json();

        expect(thread.jobs.map((j: { id: string }) => j.id)).not.toContain(ids.review);
        expect(activity.task.runs.map((r: { jobId: string }) => r.jobId)).toContain(ids.review);
    });

    it('still answers usage when the job no longer names a session', async () => {
        const { ids, facts } = activityWorld();
        const instance = await harnessWith(
            stubStore({ job: jobOf(ids.task, ids.task, { sessionId: null }) }),
            undefined,
            stubTelemetryClient({ taskFacts: () => facts })
        );
        const body = (await instance.inject({ method: 'GET', url: `/api/jobs/${ids.task}/activity` })).json();
        expect(body.sessionId).toBeNull();
        expect(body.usage.tokens.output).toBe(100);
    });

    it('answers 200 with the gate and PR records and unavailable token figures when telemetry is off (TELEMETRY_SOURCE=off)', async () => {
        const off = Object.assign(stubTelemetryClient(), {
            fetchTaskFacts: async () => {
                throw new TelemetryError('Telemetry is disabled (TELEMETRY_SOURCE=off)', 'UNREACHABLE');
            },
        });
        const instance = await harnessWith(stubStore({ job: jobOf(ID, ID), records: recordsOf(ID) }), undefined, off);
        const response = await instance.inject({ method: 'GET', url: `/api/jobs/${ID}/activity` });

        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.usage.state).toBe('unavailable');
        expect(body.buckets).toEqual([]);
        expect(body.task).toBeNull();
        expect(body.gates).toMatchObject({ executions: 1, byOutcome: { passed: 1 } });
        expect(body.prs.counts).toEqual({ operations: 1, distinct: 1 });
    });

    it('answers the run gates and PRs, and the same figures over every run of the task', async () => {
        const { ids, facts } = activityWorld();
        const records = recordsOf(ids.followUp);
        const store = stubStore({
            job: jobOf(ids.task, ids.task),
            records,
            taskJobs: [ids.task, ids.followUp, ids.review],
        });
        const instance = await harnessWith(store, undefined, stubTelemetryClient({ taskFacts: () => facts }));
        const body = (await instance.inject({ method: 'GET', url: `/api/jobs/${ids.task}/activity` })).json();

        // The records belong to the follow-up: the root run has none, the task has them.
        expect(body.gates).toMatchObject({ coverage: null, executions: null });
        expect(body.taskActivity.gates).toMatchObject({ coverage: 'complete', executions: 1 });
        expect(body.taskActivity.prs.distinct).toEqual([
            { repo: 'acme/web', number: 7, url: 'https://github.com/acme/web/pull/7' },
        ]);
        expect(store.recordsRead).toEqual([[ids.task, ids.followUp, ids.review]]);
    });

    describe('task membership comes from board records, whatever telemetry does', () => {
        const failing = Object.assign(stubTelemetryClient(), {
            fetchTaskFacts: async () => {
                throw new TelemetryError('Telemetry is unreachable', 'UNREACHABLE');
            },
        });
        const totalsVia = async (
            telemetry: ReturnType<typeof stubTelemetryClient>,
            via: 'task' | 'review',
            world = activityWorld()
        ) => {
            const { ids, facts } = world;
            const members = [ids.task, ids.followUp, ids.review];
            const store = stubStore({
                job: jobOf(ids[via], via === 'task' ? ids.task : ids.review),
                records: recordsOf(ids.review),
                taskJobs: members,
            });
            const instance = await harnessWith(store, undefined, telemetry);
            const body = (await instance.inject({ method: 'GET', url: `/api/jobs/${ids[via]}/activity` })).json();
            return { body, store, members, facts };
        };

        it.each([
            ['telemetry off', () => Object.assign(stubTelemetryClient(), { fetchTaskFacts: failing.fetchTaskFacts })],
            ['telemetry failing', () => failing],
        ])('includes a named review run in the task totals with %s', async (_name, make) => {
            const { body, store, members } = await totalsVia(make(), 'task');
            expect(store.recordsRead).toEqual([members]);
            expect(body.taskActivity.gates).toMatchObject({ coverage: 'complete', executions: 1 });
            expect(body.taskActivity.prs.counts).toEqual({ operations: 1, distinct: 1 });
        });

        it('answers the same task totals requested through the review, telemetry on, off or failing', async () => {
            const world = activityWorld();
            const on = stubTelemetryClient({ taskFacts: () => world.facts });
            const answers = await Promise.all(
                [on, failing].flatMap((t) => (['task', 'review'] as const).map((via) => totalsVia(t, via, world)))
            );
            const [first, ...rest] = answers.map((a) => a.body.taskActivity);
            for (const other of rest) expect(other).toEqual(first);
            for (const a of answers) expect(new Set(a.store.recordsRead[0])).toEqual(new Set(a.members));
        });
    });

    it('answers unmeasured usage and no task, never a zero, when nothing names the job', async () => {
        const body = (await activityOf(ID, ID)).json();
        expect(body).toMatchObject({ jobId: ID, from: null, to: null, bucketMs: null, buckets: [], task: null });
        expect(body.usage.state).toBe('unmeasured');
        expect(body.usage.tokens).toEqual({ input: null, output: null, cacheRead: null, cacheCreation: null });
    });
});

// The board is registered for every caller; without a job store BEHIND the registry, the route
// answers unavailable rather than pretending the command was queued.
it('answers 503 when the org runtime has no job store', async () => {
    const instance = await harnessWith();
    const response = await post(instance, '/api/jobs', { repo: 'acme/web', command: 'echo hi' });
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe('JOBS_UNAVAILABLE');
});

const ASK = {
    leaseToken: TOKEN,
    questionId: 'toolu_01AbC-9_z',
    questions: [
        {
            question: 'Which database?',
            header: 'Database',
            multiSelect: false,
            options: [{ label: 'Postgres', description: 'The default' }, { label: 'SQLite' }],
        },
    ],
};
const QUESTION_URL = `/api/jobs/${ID}/question`;
const ANSWER_URL = `/api/jobs/${ID}/questions/${ASK.questionId}/answer`;

describe('heartbeat answeredQuestions (050)', () => {
    it('is always present, empty when nothing is answered', async () => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, `/api/jobs/${ID}/heartbeat`, { leaseToken: TOKEN });
        expect(response.json().answeredQuestions).toEqual([]);
    });

    it('carries the answered questions the store lists', async () => {
        const answered = [{ questionId: 'toolu_01', answers: { 'Which database?': 'Postgres' } }];
        const instance = await harnessWith(stubStore({ answeredQuestions: answered }));
        const response = await post(instance, `/api/jobs/${ID}/heartbeat`, { leaseToken: TOKEN });
        expect(response.json().answeredQuestions).toEqual(answered);
    });
});

describe('POST /api/jobs/:id/question', () => {
    it('stores a new question with 201 and an existing one with 200', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const created = await post(instance, QUESTION_URL, ASK);
        expect(created.statusCode).toBe(201);
        expect(created.json().id).toBe(QUESTION.id);

        const again = await harnessWith(stubStore({ ask: { result: 'existing', question: QUESTION } }));
        const existing = await post(again, QUESTION_URL, ASK);
        expect(existing.statusCode).toBe(200);
    });

    it('drops unknown keys before the store sees them', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const noisy = {
            ...ASK,
            extra: 1,
            questions: [{ ...ASK.questions[0], extra: 'x', options: [{ label: 'A', extra: 1 }, { label: 'B' }] }],
        };
        await post(instance, QUESTION_URL, noisy);
        expect(store.asked[0]!.questions[0]).toEqual({
            question: 'Which database?',
            header: 'Database',
            multiSelect: false,
            options: [{ label: 'A' }, { label: 'B' }],
        });
    });

    const q = (patch: Record<string, unknown>) => ({ ...ASK.questions[0], ...patch });
    it.each([
        ['an empty questionId', { questionId: '' }],
        ['a questionId with a bad character', { questionId: 'a b' }],
        ['a questionId over 128 characters', { questionId: 'a'.repeat(129) }],
        ['no questions', { questions: [] }],
        ['five questions', { questions: [1, 2, 3, 4, 5].map((n) => q({ question: `Q${n}` })) }],
        ['a blank question', { questions: [q({ question: '  ' })] }],
        ['a question over 1000 characters', { questions: [q({ question: 'x'.repeat(1001) })] }],
        ['a blank header', { questions: [q({ header: '' })] }],
        ['a header over 100 characters', { questions: [q({ header: 'h'.repeat(101) })] }],
        ['a non-boolean multiSelect', { questions: [q({ multiSelect: 'no' })] }],
        ['one option', { questions: [q({ options: [{ label: 'A' }] })] }],
        ['five options', { questions: [q({ options: [1, 2, 3, 4, 5].map((n) => ({ label: `L${n}` })) })] }],
        ['a blank label', { questions: [q({ options: [{ label: '' }, { label: 'B' }] })] }],
        ['a label over 200 characters', { questions: [q({ options: [{ label: 'l'.repeat(201) }, { label: 'B' }] })] }],
        [
            'a description over 1000 characters',
            { questions: [q({ options: [{ label: 'A', description: 'd'.repeat(1001) }, { label: 'B' }] })] },
        ],
        ['repeated question texts', { questions: [q({}), q({})] }],
    ])('refuses %s with 400 INVALID_QUESTION', async (_label, patch) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, QUESTION_URL, { ...ASK, ...patch });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('INVALID_QUESTION');
        expect(store.asked).toEqual([]);
    });

    it('refuses a body over 64 KiB', async () => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, QUESTION_URL, {
            ...ASK,
            questions: [q({ question: 'x'.repeat(70_000) })],
        });
        expect(response.statusCode).toBe(413);
    });

    it.each([
        ['lost', 409, 'LEASE_LOST'],
        ['missing', 404, 'NOT_FOUND'],
        ['limit', 429, 'QUESTION_LIMIT'],
    ] as const)('maps the store verdict %s to %i', async (result, status, code) => {
        const instance = await harnessWith(stubStore({ ask: { result } }));
        const response = await post(instance, QUESTION_URL, ASK);
        expect(response.statusCode).toBe(status);
        expect(response.json().code).toBe(code);
    });
});

const REVIEW_REQUEST = {
    leaseToken: TOKEN,
    key: 'security-1',
    profile: 'security',
    revision: 'abc:def',
    ref: `refs/factory/review/${ID}/security-1`,
};
const REVIEW_URL = `/api/jobs/${ID}/review`;
const REVIEW_READ_URL = `/api/jobs/${ID}/review-read`;

describe('POST /api/jobs/:id/review (issue #549)', () => {
    it('creates a review with 201, answers the stored one with 200, and passes only the named fields', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const created = await post(instance, REVIEW_URL, { ...REVIEW_REQUEST, extra: 'dropped' });
        expect(created.statusCode).toBe(201);
        expect(created.json().key).toBe('security-1');
        const { leaseToken: _lease, ...request } = REVIEW_REQUEST;
        expect(store.reviewRequests).toEqual([{ id: ID, request }]);

        const again = await harnessWith(stubStore({ reviewRequest: { result: 'existing', review: REVIEW } }));
        expect((await post(again, REVIEW_URL, REVIEW_REQUEST)).statusCode).toBe(200);
    });

    it('answers a live review with its claim next to the view, and a second key while one runs with 409 REVIEW_RUNNING', async () => {
        const claim = { id: REVIEW.id, leaseToken: 'lease-of-the-review' } as Claim;
        const live = await harnessWith(stubStore({ reviewRequest: { result: 'created', review: REVIEW, claim } }));
        const created = await post(live, REVIEW_URL, REVIEW_REQUEST);
        expect(created.statusCode).toBe(201);
        expect(created.json()).toMatchObject({ key: 'security-1', claim: { id: REVIEW.id } });

        const busy = await harnessWith(
            stubStore({ reviewRequest: { result: 'running', review: { ...REVIEW, key: 'first' } } })
        );
        const refused = await post(busy, REVIEW_URL, REVIEW_REQUEST);
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({
            code: 'REVIEW_RUNNING',
            error: 'review first is running; read it first',
        });
    });

    it('hands a Claude Code review claim no model credential or endpoint', async () => {
        const claim = {
            id: REVIEW.id,
            leaseToken: 'lease-of-the-review',
            executorType: 'claude-code',
            gatewayToken: 'gwt_x',
            env: { ANTHROPIC_API_KEY: 'sk-conn', ANTHROPIC_BASE_URL: 'https://proxy.example', KEEP: '1' },
        } as unknown as Claim;
        const instance = await harnessWith(stubStore({ reviewRequest: { result: 'created', review: REVIEW, claim } }));
        const response = await post(instance, REVIEW_URL, REVIEW_REQUEST);
        expect(response.json().claim.env).toEqual({ KEEP: '1' });
    });

    it('leaves an OpenCode review claim as the store built it', async () => {
        const claim = {
            id: REVIEW.id,
            leaseToken: 'lease-of-the-review',
            executorType: 'opencode',
            gatewayToken: 'gwt_x',
            env: { ANTHROPIC_API_KEY: 'sk-x' },
        } as unknown as Claim;
        const instance = await harnessWith(stubStore({ reviewRequest: { result: 'created', review: REVIEW, claim } }));
        const response = await post(instance, REVIEW_URL, REVIEW_REQUEST);
        expect(response.json().claim.env).toEqual({ ANTHROPIC_API_KEY: 'sk-x' });
    });

    it.each([
        ['an empty key', { key: '' }],
        ['a key with a bad character', { key: 'a b' }],
        ['a key over 64 characters', { key: 'k'.repeat(65) }],
        ['an upper-case profile', { profile: 'Security' }],
        ['a missing profile', { profile: undefined }],
        ['an empty revision', { revision: '' }],
        ['a revision over 256 characters', { revision: 'r'.repeat(257) }],
        ['an empty ref', { ref: '' }],
    ])('refuses %s with 400 INVALID_REVIEW', async (_label, patch) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, REVIEW_URL, { ...REVIEW_REQUEST, ...patch });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('INVALID_REVIEW');
        expect(store.reviewRequests).toEqual([]);
    });

    it.each([
        ['missing', 404, 'NOT_FOUND'],
        ['lost', 409, 'LEASE_LOST'],
        ['unsupported', 409, 'REVIEW_UNSUPPORTED'],
        ['unknown_profile', 409, 'UNKNOWN_REVIEWER'],
        ['invalid_ref', 400, 'INVALID_REVIEW'],
    ] as const)('maps the store verdict %s to %i %s', async (result, status, code) => {
        const instance = await harnessWith(stubStore({ reviewRequest: { result } }));
        const response = await post(instance, REVIEW_URL, REVIEW_REQUEST);
        expect(response.statusCode).toBe(status);
        expect(response.json().code).toBe(code);
    });
});

describe('POST /api/jobs/:id/review-read (issue #549)', () => {
    it('answers the review with the thread’s review evidence', async () => {
        const store = stubStore({
            reviewRead: { result: 'ok', review: { ...REVIEW, evidence: { state: 'missing' } } },
        });
        const instance = await harnessWith(store);
        const response = await post(instance, REVIEW_READ_URL, { leaseToken: TOKEN, key: 'security-1' });
        expect(response.statusCode).toBe(200);
        expect(response.json().evidence).toEqual({ state: 'missing' });
        expect(store.reviewReads).toEqual([{ id: ID, key: 'security-1' }]);
    });

    it('answers a running review with its re-leased claim next to the view', async () => {
        const claim = { id: REVIEW.id, leaseToken: 'lease-of-the-review' } as Claim;
        const instance = await harnessWith(stubStore({ reviewRead: { result: 'ok', review: REVIEW, claim } }));
        const response = await post(instance, REVIEW_READ_URL, { leaseToken: TOKEN, key: 'security-1' });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ key: 'security-1', claim: { id: REVIEW.id } });
    });

    it('hands a re-leased Claude Code review claim no model credential or endpoint', async () => {
        const claim = {
            id: REVIEW.id,
            leaseToken: 'lease-of-the-review',
            executorType: 'claude-code',
            gatewayToken: 'gwt_x',
            env: { ANTHROPIC_API_KEY: 'sk-conn', ANTHROPIC_BASE_URL: 'https://proxy.example', KEEP: '1' },
        } as unknown as Claim;
        const instance = await harnessWith(stubStore({ reviewRead: { result: 'ok', review: REVIEW, claim } }));
        const response = await post(instance, REVIEW_READ_URL, { leaseToken: TOKEN, key: 'security-1' });
        expect(response.json().claim.env).toEqual({ KEEP: '1' });
    });

    it.each([
        ['unknown', 404, 'REVIEW_NOT_FOUND'],
        ['missing', 404, 'NOT_FOUND'],
        ['lost', 409, 'LEASE_LOST'],
    ] as const)('maps the store verdict %s to %i %s', async (result, status, code) => {
        const instance = await harnessWith(stubStore({ reviewRead: { result } }));
        const response = await post(instance, REVIEW_READ_URL, { leaseToken: TOKEN, key: 'security-1' });
        expect(response.statusCode).toBe(status);
        expect(response.json().code).toBe(code);
    });

    it('refuses a bad key', async () => {
        const instance = await harnessWith(stubStore());
        const response = await post(instance, REVIEW_READ_URL, { leaseToken: TOKEN, key: 'a b' });
        expect(response.statusCode).toBe(400);
    });
});

describe('POST /api/jobs/:id/questions/:questionId/answer', () => {
    const answers = { 'Which database?': '  Postgres  ' };

    it('lands the answer trimmed and answers the question', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, ANSWER_URL, { answers });
        expect(response.statusCode).toBe(200);
        expect(response.json().id).toBe(QUESTION.id);
        expect(store.answered).toEqual([
            { id: ID, questionId: ASK.questionId, answers: { 'Which database?': 'Postgres' }, answeredBy: null },
        ]);
    });

    it.each([
        ['no answers', {}],
        ['an array', { answers: ['Postgres'] }],
        ['a non-string value', { answers: { 'Which database?': 3 } }],
        ['a blank value', { answers: { 'Which database?': '   ' } }],
        ['a value over 2000 characters', { answers: { 'Which database?': 'a'.repeat(2001) } }],
    ])('refuses %s with 400 INVALID_ANSWER', async (_label, payload) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await post(instance, ANSWER_URL, payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('INVALID_ANSWER');
        expect(store.answered).toEqual([]);
    });

    it('refuses a key set the store rejects with 400 INVALID_ANSWER', async () => {
        const instance = await harnessWith(stubStore({ answer: { result: 'invalid', message: 'wrong keys' } }));
        const response = await post(instance, ANSWER_URL, { answers });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: 'INVALID_ANSWER', error: 'wrong keys' });
    });

    it('answers 409 QUESTION_ANSWERED carrying the stored answer and answerer', async () => {
        const answeredBy = { id: 'u1', login: 'ada', name: null, avatarUrl: null };
        const stored = {
            ...QUESTION,
            status: 'answered' as const,
            answers: { 'Which database?': 'SQLite' },
            answeredBy,
        };
        const instance = await harnessWith(
            stubStore({ answer: { result: 'refused', reason: 'answered', question: stored } })
        );
        const response = await post(instance, ANSWER_URL, { answers });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({
            code: 'QUESTION_ANSWERED',
            answers: { 'Which database?': 'SQLite' },
            answeredBy,
        });
    });

    it.each([
        ['expired', 'QUESTION_EXPIRED'],
        ['closed', 'QUESTION_CLOSED'],
    ] as const)('answers 409 for a %s question', async (reason, code) => {
        const instance = await harnessWith(stubStore({ answer: { result: 'refused', reason } }));
        const response = await post(instance, ANSWER_URL, { answers });
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe(code);
    });

    it('answers 404 for an unknown question and for a malformed id', async () => {
        const instance = await harnessWith(stubStore({ answer: { result: 'unknown' } }));
        expect((await post(instance, ANSWER_URL, { answers })).statusCode).toBe(404);
        expect((await post(instance, `/api/jobs/${ID}/questions/a%20b/answer`, { answers })).statusCode).toBe(404);
    });
});

describe('a task answers a question of the task below it', () => {
    const answers = { 'Which database?': 'Postgres' };
    const caller = (kind: 'coordinator' | 'task', delegation = true): Caller => ({
        ...memoryAuthStore().seedMember('org-a', 'octocat', 'member'),
        scopes: ['factory:read', 'factory:write'],
        task: { jobId: ID, rootJobId: ID, claimSeq: 7, kind, delegation },
    });
    async function answer(who: Caller, options: Parameters<typeof stubStore>[0]) {
        const store = stubStore(options);
        const config = testConfig({ auth: githubAuth() });
        const instance = track(
            await buildJobsApp({ config, auth: memoryAuthStore(), orgs: staticRegistry({ config, jobs: store }) })
        );
        const response = await instance.inject({
            Request: bridgedRequestClass(who as never),
            method: 'POST',
            url: ANSWER_URL,
            payload: { answers },
        });
        return { response, store };
    }

    it('answers for a task of its subtree with its claim and no person', async () => {
        const { response, store } = await answer(caller('task'), {
            relation: { relation: 'subtree', hasSource: false },
        });
        expect(response.statusCode).toBe(200);
        expect(store.answered).toEqual([
            { id: ID, questionId: ASK.questionId, answers, answeredBy: null, claim: { jobId: ID, claimSeq: 7 } },
        ]);
    });

    it.each(['own', 'other'] as const)(
        'refuses a question of %s thread with 403 and tells nothing',
        async (relation) => {
            const { response, store } = await answer(caller('coordinator'), {
                relation: { relation, hasSource: false },
            });
            expect(response.statusCode).toBe(403);
            expect(response.json().error).toContain('answer');
            expect(store.answered).toEqual([]);
        }
    );

    it('reads the tree for a task caller inside its subtree, with its own thread as the end of the path, and refuses outside it', async () => {
        const read = async (relation: 'subtree' | 'own' | 'other') => {
            const store = stubStore({ relation: { relation, hasSource: false } });
            const config = testConfig({ auth: githubAuth() });
            const instance = track(
                await buildJobsApp({ config, auth: memoryAuthStore(), orgs: staticRegistry({ config, jobs: store }) })
            );
            const response = await instance.inject({
                Request: bridgedRequestClass(caller('coordinator') as never),
                method: 'GET',
                url: `/api/jobs/${FOLLOW_UP_ID}/tree`,
            });
            return { response, store };
        };
        const inside = await read('subtree');
        expect(inside.response.statusCode).toBe(404);
        expect(inside.store.treesRead).toEqual([{ id: FOLLOW_UP_ID, callerRootId: ID }]);
        const outside = await read('other');
        expect(outside.response.statusCode).toBe(403);
        expect(outside.store.treesRead).toEqual([]);
    });

    it('is told 404 for a task of no organization and 503 when the relation cannot be read', async () => {
        expect((await answer(caller('task'), { relation: null })).response.statusCode).toBe(404);
        const failed = await answer(caller('task'), { relation: 'fail' });
        expect(failed.response.statusCode).toBe(503);
        expect(failed.store.answered).toEqual([]);
    });

    it('refuses a coordinator a task’s question while delegation is off, and allows a subtask’s', async () => {
        const off = caller('coordinator', false);
        const refused = await answer(off, { relation: { relation: 'subtree', hasSource: false } });
        expect(refused.response.statusCode).toBe(403);
        expect(refused.response.json().code).toBe('DELEGATION_DISABLED');
        expect(refused.store.answered).toEqual([]);
        const allowed = await answer(off, { relation: { relation: 'subtree', hasSource: true } });
        expect(allowed.response.statusCode).toBe(200);
        expect(allowed.store.answered).toHaveLength(1);
    });

    it('tells the task that answered first on the 409, as it tells a person', async () => {
        const stored = {
            ...QUESTION,
            status: 'answered' as const,
            answers,
            answeredByTask: { taskId: '22222222-2222-4222-8222-222222222222' },
        };
        const { response } = await answer(caller('task'), {
            relation: { relation: 'subtree', hasSource: false },
            answer: { result: 'refused', reason: 'answered', question: stored },
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({
            code: 'QUESTION_ANSWERED',
            answeredBy: null,
            answeredByTask: { taskId: '22222222-2222-4222-8222-222222222222' },
        });
    });
});

describe('Idempotency-Key on create, follow-up and retry (#589)', () => {
    const KEY = 'attempt-0001-abcd';
    const keyed = (instance: FastifyInstance, url: string, payload: unknown, key: string | string[] = KEY) =>
        instance.inject({ method: 'POST', url, payload: payload as object, headers: { 'idempotency-key': key } });

    const CASES = [
        ['create', '/api/jobs', { command: 'echo hi', repo: 'acme/web' }],
        ['follow-up', `/api/jobs/${ID}/follow-up`, { command: 'again' }],
        ['retry', `/api/jobs/${ID}/retry`, {}],
    ] as const;

    it.each(CASES)('%s hands the store its key and a fingerprint of the request', async (operation, url, payload) => {
        const store = stubStore();
        const instance = await harnessWith(store);

        const response = await keyed(instance, url, payload);

        expect(response.statusCode).toBe(201);
        expect(response.headers['idempotency-replayed']).toBeUndefined();
        expect(store.idempotencies).toEqual([
            { operation, key: KEY, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) },
        ]);
    });

    it.each(CASES)('%s without a key is not replayable', async (_operation, url, payload) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        expect((await post(instance, url, payload)).statusCode).toBe(201);
        expect(store.idempotencies).toEqual([undefined]);
    });

    it.each(CASES)('%s answers a replay with the same 201 body, marked', async (_operation, url, payload) => {
        const first = await (await harnessWith(stubStore())).inject({
            method: 'POST',
            url,
            payload: payload as object,
        });
        const replay = await keyed(await harnessWith(stubStore({ replayed: true })), url, payload);

        expect(replay.statusCode).toBe(201);
        expect(replay.json()).toEqual(first.json());
        expect(replay.headers['idempotency-replayed']).toBe('true');
    });

    it.each(CASES)('%s refuses a key reused for a different request with 409', async (_operation, url, payload) => {
        const instance = await harnessWith(stubStore({ keyReused: true }));
        const response = await keyed(instance, url, payload);
        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it.each([
        ['too short', 'short'],
        ['too long', 'k'.repeat(129)],
        ['outside the alphabet', 'has spaces in it'],
        ['repeated', ['attempt-0001-abcd', 'attempt-0002-abcd']],
    ])('refuses a key that is %s before touching the store', async (_label, key) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await keyed(instance, '/api/jobs', { command: 'echo hi', repo: 'acme/web' }, key);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_IDEMPOTENCY_KEY');
        expect(store.created).toEqual([]);
    });

    // A task's key is stored as `task/<its thread>/<key>`: a caller who could send that would land in the task's scope.
    it('a key shaped like a task’s is refused', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const key = `task/${randomUUID()}/attempt-0001`;
        const response = await keyed(instance, '/api/jobs', { command: 'echo hi', repo: 'acme/web' }, key);
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_IDEMPOTENCY_KEY');
        expect(store.created).toEqual([]);
    });

    it('fingerprints the request, not the order its fields were written in', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        await keyed(instance, '/api/jobs', { command: 'echo hi', repo: 'owner/name' });
        await keyed(instance, '/api/jobs', { repo: 'owner/name', command: 'echo hi' });
        await keyed(instance, '/api/jobs', { command: 'echo bye', repo: 'owner/name' });

        const [a, b, c] = store.idempotencies.map((idem) => idem?.fingerprint);
        expect(a).toBe(b);
        expect(a).not.toBe(c);
    });

    it('fingerprints the target of a follow-up and a retry', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const other = '99999999-9999-4999-8999-999999999999';
        await keyed(instance, `/api/jobs/${ID}/retry`, {});
        await keyed(instance, `/api/jobs/${other}/retry`, {});
        const [a, b] = store.idempotencies.map((idem) => idem?.fingerprint);
        expect(a).not.toBe(b);
    });

    // The same key with a different model is a different request: the store refuses it rather than replaying.
    it('fingerprints the model a create and a follow-up choose', async () => {
        const store = stubStore();
        const instance = await harnessWith(store);
        await keyed(instance, '/api/jobs', { command: 'echo hi', repo: 'owner/name', model: 'a' });
        await keyed(instance, '/api/jobs', { command: 'echo hi', repo: 'owner/name', model: 'b' });
        await keyed(instance, `/api/jobs/${ID}/follow-up`, { command: 'again', model: 'a' });
        await keyed(instance, `/api/jobs/${ID}/follow-up`, { command: 'again', model: 'b' });
        const [a, b, c, d] = store.idempotencies.map((idem) => idem?.fingerprint);
        expect(a).not.toBe(b);
        expect(c).not.toBe(d);
    });
});

/**
 * The error-path mapping the routes share: a store verdict, a down store or a malformed path or
 * token maps to one status and code. The route-specific refusals (NOT_STOPPABLE, TASK_RUNNING,
 * NO_OPEN_WAIT, …) stay with their routes above. A null code is a row whose status alone is pinned.
 */
describe('error-path mapping', () => {
    type Method = 'GET' | 'POST' | 'PATCH';
    type StoreOptions = Parameters<typeof stubStore>[0];
    const JOB = `/api/jobs/${ID}`;
    const ACK = '/api/reclaims/55555555-5555-4555-8555-555555555555/ack';
    const RENEW = '/api/reclaims/55555555-5555-4555-8555-555555555555/renew';
    const SESSION = '33333333-3333-4333-8333-333333333333';
    const COMPLETE = { leaseToken: TOKEN, status: 'succeeded', exitCode: 0, output: 'hello' };
    const POST = (url: string, payload: unknown) => ({ method: 'POST' as Method, url, payload });
    const PATCH = (url: string, payload: unknown) => ({ method: 'PATCH' as Method, url, payload });
    const GET = (url: string) => ({ method: 'GET' as Method, url, payload: undefined as unknown });
    type Request = ReturnType<typeof GET>;
    const send = (instance: FastifyInstance, { method, url, payload }: Request) =>
        instance.inject({ method, url, payload: payload as object });

    // Superseded workers (`lost`) get 409 — the only signal one gets; the driver kills the
    // container on it and never relabels the run that replaced it. Only the claim's holder may
    // ack a reclaim, so a slow worker's row survives and finishes on its next try. Follow-up,
    // retry, edit and the wait controls are author-scoped: they resume in the author's checkout.
    it.each<[string, Request, StoreOptions, [number, string | null]]>([
        [
            'a heartbeat on a lost lease',
            POST(`${JOB}/heartbeat`, { leaseToken: TOKEN }),
            { verdict: 'lost' },
            [409, 'LEASE_LOST'],
        ],
        [
            'a heartbeat for a missing job',
            POST(`${JOB}/heartbeat`, { leaseToken: TOKEN }),
            { verdict: 'missing' },
            [404, null],
        ],
        [
            'a session report on a lost lease',
            POST(`${JOB}/session`, { leaseToken: TOKEN, sessionId: SESSION }),
            { verdict: 'lost' },
            [409, null],
        ],
        [
            'an output tail on a lost lease',
            POST(`${JOB}/output`, { leaseToken: TOKEN, output: 'late' }),
            { verdict: 'lost' },
            [409, 'LEASE_LOST'],
        ],
        [
            'an output tail for a missing job',
            POST(`${JOB}/output`, { leaseToken: TOKEN, output: 'late' }),
            { verdict: 'missing' },
            [404, null],
        ],
        [
            'a gate report on a lost lease',
            POST(`${JOB}/gates`, { leaseToken: TOKEN, gates: GATE_RESULTS }),
            { verdict: 'lost' },
            [409, 'LEASE_LOST'],
        ],
        [
            'a gate report for a missing job',
            POST(`${JOB}/gates`, { leaseToken: TOKEN, gates: GATE_RESULTS }),
            { verdict: 'missing' },
            [404, null],
        ],
        ['a park on a lost lease', POST(`${JOB}/suspend`, { leaseToken: TOKEN }), { verdict: 'lost' }, [409, null]],
        [
            'an interruption on a lost lease',
            POST(`${JOB}/interrupt`, { leaseToken: TOKEN, reason: 'evicted', release: true }),
            { verdict: 'lost' },
            [409, null],
        ],
        [
            'an interruption for a missing job',
            POST(`${JOB}/interrupt`, { leaseToken: TOKEN, reason: 'evicted', release: true }),
            { verdict: 'missing' },
            [404, null],
        ],
        ['a completion on a lost lease', POST(`${JOB}/complete`, COMPLETE), { verdict: 'lost' }, [409, null]],
        [
            'a reclaim ack under a superseded token',
            POST(ACK, { token: TOKEN }),
            { ackReclaim: 'lost' },
            [409, 'LEASE_LOST'],
        ],
        [
            'a reclaim ack for a reclaim that never existed',
            POST(ACK, { token: TOKEN }),
            { ackReclaim: 'missing' },
            [404, null],
        ],
        [
            'a reclaim renew under a superseded token',
            POST(RENEW, { token: TOKEN }),
            { renewReclaim: { result: 'lost' } },
            [409, 'LEASE_LOST'],
        ],
        [
            'a reclaim renew for a reclaim that is gone',
            POST(RENEW, { token: TOKEN }),
            { renewReclaim: { result: 'missing' } },
            [404, null],
        ],
        ['a stop of a missing task', POST(`${JOB}/stop`, {}), { stop: 'missing' }, [404, null]],
        ['an archive of a missing task', POST(`${JOB}/archive`, {}), { archive: 'missing' }, [404, null]],
        ['an unarchive of a missing task', POST(`${JOB}/unarchive`, {}), { unarchive: 'missing' }, [404, null]],
        ['a reopen of a missing task', POST(`${JOB}/reopen`, {}), { reopen: 'missing' }, [404, null]],
        ['a wait cancel on a missing task', POST(`${JOB}/wait/cancel`, {}), { cancelWait: 'missing' }, [404, null]],
        [
            'a wait cancel by a non-author',
            POST(`${JOB}/wait/cancel`, {}),
            { cancelWait: 'forbidden' },
            [403, 'FORBIDDEN'],
        ],
        ['a wait poke on a missing task', POST(`${JOB}/wait/poke`, {}), { pokeWait: 'missing' }, [404, null]],
        ['a wait poke by a non-author', POST(`${JOB}/wait/poke`, {}), { pokeWait: 'forbidden' }, [403, 'FORBIDDEN']],
        [
            'a follow-up on a missing parent',
            POST(`${JOB}/follow-up`, { command: 'again' }),
            { followUp: 'missing' },
            [404, null],
        ],
        [
            'a follow-up on another account’s task',
            POST(`${JOB}/follow-up`, { command: 'again' }),
            { followUp: 'forbidden' },
            [403, 'FORBIDDEN'],
        ],
        ['a retry of a missing task', POST(`${JOB}/retry`, {}), { retry: 'missing' }, [404, null]],
        ['a retry of another account’s task', POST(`${JOB}/retry`, {}), { retry: 'forbidden' }, [403, 'FORBIDDEN']],
        ['an edit of a missing task', PATCH(JOB, { command: 'again' }), { edit: 'missing' }, [404, null]],
        [
            'an edit of another account’s task',
            PATCH(JOB, { command: 'again' }),
            { edit: 'forbidden' },
            [403, 'FORBIDDEN'],
        ],
        ['a done mark on a missing task', POST(`${JOB}/done`, {}), { done: 'missing' }, [404, null]],
        ['a read of an unknown job', GET(JOB), { job: null }, [404, null]],
        ['a thread read of a missing job', GET(`${JOB}/thread`), { thread: null }, [404, null]],
        ['a tree budget read of a missing job', GET(`${JOB}/tree-budget`), { treeBudget: null }, [404, null]],
        ['an activity read of an unknown job', GET(`${JOB}/activity`), { job: null }, [404, null]],
    ])('maps %s', async (_label, request, options, [status, code]) => {
        const instance = await harnessWith(stubStore(options));
        const response = await send(instance, request);
        expect(response.statusCode).toBe(status);
        if (code !== null) expect(response.json().code).toBe(code);
    });

    // A down store answers 503, so the caller retries.
    it.each<[string, Request, string | null]>([
        ['a create', POST('/api/jobs', { command: 'echo hi', repo: 'acme/web' }), 'UNAVAILABLE'],
        ['a stop', POST(`${JOB}/stop`, {}), 'UNAVAILABLE'],
        ['an archive', POST(`${JOB}/archive`, {}), 'UNAVAILABLE'],
        ['an unarchive', POST(`${JOB}/unarchive`, {}), 'UNAVAILABLE'],
        ['a reopen', POST(`${JOB}/reopen`, {}), 'UNAVAILABLE'],
        ['a wait cancel', POST(`${JOB}/wait/cancel`, {}), 'UNAVAILABLE'],
        ['a wait poke', POST(`${JOB}/wait/poke`, {}), 'UNAVAILABLE'],
        ['a reclaim claim', POST('/api/reclaims/claim', { worker: 'w1' }), null],
        ['a reclaim ack', POST(ACK, { token: TOKEN }), null],
        ['a reclaim renew', POST(RENEW, { token: TOKEN }), null],
        ['a follow-up', POST(`${JOB}/follow-up`, { command: 'again' }), 'UNAVAILABLE'],
        ['a retry', POST(`${JOB}/retry`, {}), 'UNAVAILABLE'],
        ['an edit', PATCH(JOB, { command: 'again' }), 'UNAVAILABLE'],
        ['a done mark', POST(`${JOB}/done`, {}), 'UNAVAILABLE'],
    ])('answers 503 to %s when the store is down', async (_label, request, code) => {
        const instance = await harnessWith(stubStore({ fail: true }));
        const response = await send(instance, request);
        expect(response.statusCode).toBe(503);
        if (code !== null) expect(response.json().code).toBe(code);
    });

    // An id reaches the store as a uuid or not at all: postgres rejects a malformed one with a
    // 500-shaped error, and a bad path is a 400. The lease token is checked the same way.
    it.each<[string, Request, string | null, keyof StoreStub | null]>([
        ['id on heartbeat', POST('/api/jobs/not-a-uuid/heartbeat', { leaseToken: TOKEN }), 'BAD_ID', null],
        ['id on suspend', POST('/api/jobs/nope/suspend', { leaseToken: TOKEN }), null, null],
        ['id on stop', POST('/api/jobs/nope/stop', {}), null, null],
        ['id on archive', POST('/api/jobs/nope/archive', {}), null, null],
        ['id on unarchive', POST('/api/jobs/nope/unarchive', {}), null, null],
        ['id on reopen', POST('/api/jobs/nope/reopen', {}), null, null],
        ['id on wait cancel', POST('/api/jobs/nope/wait/cancel', {}), null, null],
        ['id on wait poke', POST('/api/jobs/nope/wait/poke', {}), null, null],
        ['id on reclaim ack', POST('/api/reclaims/nope/ack', { worker: 'w1' }), null, null],
        ['id on follow-up', POST('/api/jobs/nope/follow-up', { command: 'again' }), 'BAD_ID', null],
        ['id on retry', POST('/api/jobs/nope/retry', {}), 'BAD_ID', null],
        ['id on edit', PATCH('/api/jobs/nope', { command: 'again' }), 'BAD_ID', 'edited'],
        ['id on done', POST('/api/jobs/nope/done', {}), 'BAD_ID', null],
        ['id on thread', GET('/api/jobs/nope/thread'), 'BAD_ID', null],
        ['id on activity', GET('/api/jobs/nope/activity'), 'BAD_ID', null],
        ['lease token on heartbeat', POST(`${JOB}/heartbeat`, { leaseToken: 'nope' }), 'BAD_TOKEN', null],
        [
            'lease token on interrupt',
            POST(`${JOB}/interrupt`, { leaseToken: 'nope', reason: 'evicted', release: true }),
            'BAD_TOKEN',
            'interrupted',
        ],
        ['lease token on question', POST(`${JOB}/question`, { ...ASK, leaseToken: 'nope' }), 'BAD_TOKEN', null],
        [
            'lease token on review',
            POST(`${JOB}/review`, { ...REVIEW_REQUEST, leaseToken: 'nope' }),
            null,
            'reviewRequests',
        ],
    ])('refuses a malformed %s before touching the store', async (_label, request, code, untouched) => {
        const store = stubStore();
        const instance = await harnessWith(store);
        const response = await send(instance, request);
        expect(response.statusCode).toBe(400);
        if (code !== null) expect(response.json().code).toBe(code);
        if (untouched !== null) expect(store[untouched]).toEqual([]);
    });

    // Follow-up and retry are a person's action on a finished run: there is no lease token to
    // present and none would mean anything.
    it.each([
        ['follow-up', `${JOB}/follow-up`, { command: 'again' }],
        ['retry', `${JOB}/retry`, {}],
    ])('takes no lease token on %s', async (_label, url, payload) => {
        const instance = await harnessWith(stubStore());
        expect((await post(instance, url, payload)).statusCode).toBe(201);
    });
});

describe('POST /api/jobs naming no executor', () => {
    async function boot(executors: UserExecutorStore) {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const created: string[] = [];
        const jobs = jobStoreSlice<JobStore>({
            async create(command: string) {
                created.push(command);
                return { id: '11111111-1111-4111-8111-111111111111' };
            },
        });
        const config = testConfig({ auth: githubAuth() });
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({
                config,
                jobs,
                userExecutors: executors,
                repos: staticRepoSource([TRACKED]),
                telemetry: stubTelemetryClient(),
            }),
            auth,
        });
        track(instance);
        const cookie = await signedIn(auth, member);
        const create = () =>
            instance.inject({
                method: 'POST',
                url: '/api/jobs',
                headers: { cookie },
                payload: { command: 'echo hi', repo: `${TRACKED.owner}/${TRACKED.name}` },
            });
        return { member, created, create };
    }

    it('no configured default, one active personal profile -> 409 NO_EXECUTOR, nothing queued', async () => {
        const executors = memoryUserExecutorStore();
        const b = await boot(executors);
        await executors.replace(b.member.user.id, [
            { name: 'mine', type: 'claude-code', config: { model: 'm' }, providerConnectionId: CONNECTION_ID },
        ]);

        const response = await b.create();

        expect(response.statusCode).toBe(409);
        expect(response.json().code).toBe('NO_EXECUTOR');
        expect(b.created).toEqual([]);
    });

    it('the default read throws -> 503, never NO_EXECUTOR', async () => {
        const executors = memoryUserExecutorStore();
        const b = await boot({
            ...executors,
            resolvedDefault: async () => {
                throw storeOutage();
            },
        });

        const response = await b.create();

        expect(response.statusCode).toBe(503);
        expect(response.json().code).not.toBe('NO_EXECUTOR');
        expect(b.created).toEqual([]);
    });
});

describe('POST /api/jobs in cloud: a task needs a model credential (NO_MODEL)', () => {
    type Profile = { type: string; config: Record<string, unknown> };
    async function bootCloud(
        overrides: Parameters<typeof testConfig>[0] = {},
        profile: Profile = { type: 'claude-code', config: {} }
    ) {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const executors = memoryUserExecutorStore();
        const envVars = memoryEnvVarStore();
        const created: string[] = [];
        const jobs = jobStoreSlice<JobStore>({
            async create(command: string) {
                created.push(command);
                return { id: '11111111-1111-4111-8111-111111111111' };
            },
        });
        const config = testConfig({ auth: githubAuth(), deploymentMode: 'cloud', ...overrides });
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({
                config,
                jobs,
                envVars,
                userExecutors: executors,
                // The profile's connection is readable and supplies its own key, as the board judges it.
                providerConnections: {
                    forUser: async () => ({ id: CONNECTION_ID, provider: 'anthropic', scope: 'org' }),
                } as never,
                repos: staticRepoSource([TRACKED]),
                telemetry: stubTelemetryClient(),
            }),
            auth,
        });
        track(instance);
        const userId = member.user.id;
        // A task naming no executor runs on the configured default: the member's one profile.
        await executors.replace(userId, [{ name: 'mine', ...profile, providerConnectionId: CONNECTION_ID }]);
        await executors.selectDefault(userId, (await executors.list(userId))[0]!.id);
        const cookie = await signedIn(auth, member);
        const create = (over: Record<string, unknown> = {}) =>
            instance.inject({
                method: 'POST',
                url: '/api/jobs',
                headers: { cookie },
                payload: { command: 'echo hi', repo: `${TRACKED.owner}/${TRACKED.name}`, ...over },
            });
        return { instance, executors, envVars, userId, created, create };
    }

    it('creates when the profile clears its connection key: the key is generated over the clearing env', async () => {
        const b = await bootCloud({}, { type: 'claude-code', config: { env: { ANTHROPIC_API_KEY: '' } } });
        await b.envVars.replaceOrg('admin', [{ name: 'ANTHROPIC_BASE_URL', value: 'https://x.test', isSecret: false }]);
        expect((await b.create()).statusCode).toBe(201);
        expect(b.created).toEqual(['echo hi']);
    });

    it('creates on the profile connection alone, with no key in any env scope', async () => {
        const b = await bootCloud();
        expect((await b.create()).statusCode).toBe(201);
        expect(b.created).toEqual(['echo hi']);
    });

    it('names a malformed selection before it reads anything', async () => {
        const b = await bootCloud();
        const response = await b.create({ executor: 'ghost', baseBranch: 7 });
        expect([response.statusCode, response.json().code]).toEqual([400, 'BAD_BASE_BRANCH']);
    });

    it('creates once a key is in the org, workspace or repo scope', async () => {
        for (const put of [
            (b: Awaited<ReturnType<typeof bootCloud>>) =>
                b.envVars.replaceOrg('admin', [{ name: 'ANTHROPIC_API_KEY', value: 'k', isSecret: true }]),
            (b: Awaited<ReturnType<typeof bootCloud>>) =>
                b.envVars.replaceWorkspace(b.userId, [{ name: 'ANTHROPIC_API_KEY', value: 'k', isSecret: true }]),
            (b: Awaited<ReturnType<typeof bootCloud>>) =>
                b.envVars.replaceRepo('admin', TRACKED.owner, TRACKED.name, [
                    { name: 'ANTHROPIC_API_KEY', value: 'k', isSecret: true },
                ]),
        ]) {
            const b = await bootCloud();
            await put(b);
            expect((await b.create()).statusCode).toBe(201);
        }
    });

    it('creates for Claude Code on an OpenRouter key alone', async () => {
        const b = await bootCloud();
        await b.envVars.replaceWorkspace(b.userId, [{ name: 'OPENROUTER_API_KEY', value: 'k', isSecret: true }]);
        expect((await b.create()).statusCode).toBe(201);
    });

    it('creates when the executor profile itself holds the key', async () => {
        const claude = await bootCloud({}, { type: 'claude-code', config: { env: { ANTHROPIC_API_KEY: 'k' } } });
        expect((await claude.create()).statusCode).toBe(201);

        const opencode = await bootCloud(
            {},
            { type: 'opencode', config: { provider: { openai: { options: { apiKey: 'k' } } } } }
        );
        expect((await opencode.create()).statusCode).toBe(201);
    });

    it('creates whatever the profile holds, the connection supplying the key', async () => {
        const opencode = (options: Record<string, unknown>) => ({ provider: { custom: { options } } });
        // The selected connection supplies the key for both agents, so no profile can leave the run with none.
        const cases: [string, Record<string, unknown>, number][] = [
            ['claude-code', { env: { ANTHROPIC_API_KEY: '' } }, 201],
            ['opencode', opencode({ password: 'p' }), 201],
            ['opencode', opencode({ apiKey: '{env:GATEWAY_KEY}' }), 201],
            ['opencode', opencode({ apiKey: 'sk-literal' }), 201],
        ];
        for (const [type, config, status] of cases) {
            const b = await bootCloud({}, { type, config });
            // Claude Code's profile clears the org key; OpenCode gets only a name its substitution can read.
            const name = type === 'opencode' ? 'GATEWAY_KEY' : 'ANTHROPIC_API_KEY';
            await b.envVars.replaceOrg('admin', [{ name, value: 'k', isSecret: true }]);
            expect((await b.create()).statusCode, JSON.stringify(config)).toBe(status);
        }
    });

    it('a self-hosted board creates with no key', async () => {
        expect((await (await bootCloud({ deploymentMode: 'self-hosted' })).create()).statusCode).toBe(201);
    });

    it('answers 503, never NO_MODEL, when the env cannot be read', async () => {
        const b = await bootCloud();
        b.envVars.broken = true;
        const response = await b.create();
        expect(response.statusCode).toBe(503);
        expect(response.json().code).not.toBe('NO_MODEL');
        expect(b.created).toEqual([]);
    });
});
