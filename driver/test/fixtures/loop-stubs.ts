/**
 * The claim loop's stub board, runner and gate stack, shared by `loop/` and the phase-boundary
 * fault harness (`loop-phase-faults.test.ts`): every call is recorded, every answer scripted.
 */
import type { SourceFingerprintAnswer, SourceRecord } from '../../src/board/board-source.js';
import type { StartConfirmation } from '../../src/board/board-start-revision.js';
import type {
    ArtifactManifest,
    Board,
    BoardJob,
    HeartbeatVerdict,
    Interruption,
    LeaseState,
    QuestionVerdict,
    Reclaim,
    ReclaimRenewal,
    RequirementVerdict,
    ReviewClaim,
    RuntimeReport,
} from '../../src/board/board.js';
import type { FinishPassWrite, GateRunRecord, GateRunWrite, RecordedPass } from '../../src/board/board-gate-runs.js';
import type { PrOperationWrite } from '../../src/board/board-pr-operations.js';
import type { CheckpointPhase, PhaseCheckpoint } from '../../src/board/board-phase-checkpoints.js';
import { type DriverConfig, loadDriverConfig } from '../../src/config.js';
import type { ArtifactRelay } from '../../src/artifact-control.js';
import type { ArtifactInput, ArtifactVerdict, ResultInput, ResultVerdict } from '../../src/board/board-artifact.js';
import type { ConnectionRelay } from '../../src/connection-control.js';
import type { CheckpointRelay, ExportRelay } from '../../src/export-control.js';
import type { ReviewControl } from '../../src/supervisor/supervised-steps.js';
import type { GateManager, GateRun, GateRunOptions } from '../../src/gates/gate-manager.js';
import type { GateResult } from '../../src/gates/gate-result.js';
import type { GateClaim, GateServer } from '../../src/gates/gates.js';
import type { FinishRelay } from '../../src/control-channel.js';
import { measuredRun } from '../../src/gates/gate-record.js';
import type { HelperResult } from '../../src/supervisor/helpers.js';
import { createLoop, type Loop } from '../../src/loop/loop.js';
import type { GateStack, LoopRuntime } from '../../src/loop/loop-types.js';
import type { PublishOptions, PublishResult, ReclaimResult, SyncResult, TreeProbe } from '../../src/publish/publish.js';
import type { PublishRelay } from '../../src/publish/publish-control.js';
import type { ControlEntry, QuestionRelay, QuestionResolution } from '../../src/question-control.js';
import { cancelPendingQuestions, hasPendingQuestion, newControl, resolveQuestion } from '../../src/question-control.js';
import type { ReviewRelay } from '../../src/review/review-control.js';
import type { SnapshotResult } from '../../src/review/review-snapshot.js';
import type {
    AdoptedRun,
    GroupTakenAway,
    LiveRun,
    DeadService,
    Read,
    GateSizing,
    ReviewerSizing,
    RunOutcome,
    RunSession,
    Runner,
    RuntimeSample,
} from '../../src/runner.js';
import { failureExcerpt } from '../../src/gates/gate-excerpt.js';
import { ARTIFACT_LIMIT, REPORT_BYTE_LIMIT, tailKept } from '../../src/runner.js';
import type { SourceWatch } from '../../src/runner.js';
import type { KillRecord } from '../../src/termination.js';
import type { StepResult, SupervisorBinding } from '../../src/supervisor-contract.js';

export const USER = '44444444-4444-4444-8444-444444444444';

/** A fixed, valid Factory execution context — the shape master-prompt.test.ts pins; only its
 *  presence matters to this file's own tests, none of which assert its exact text. */
const MASTER_PROMPT =
    'Factory execution contract (factory-master-prompt/v1)\n\nFactory execution context\n- Mode: standalone';

export const job = (n: number, resumeSessionId: string | null = null): BoardJob => ({
    id: `0000000${n}-1111-4111-8111-111111111111`,
    command: `job ${n}`,
    rootCommand: `job ${n}`,
    attempts: 1,
    maxAttempts: 3,
    lastAttempt: false,
    claimSeq: 1,
    leaseToken: `0000000${n}-2222-4222-8222-222222222222`,
    ingestToken: '33333333-3333-4333-8333-333333333333',
    leaseExpiresAt: '2026-08-29T12:05:00.000Z',
    executorType: 'claude-code',
    executorRefusal: null,
    providerKeyFromConnection: true,
    planRefusal: null,
    skillRefusal: null,
    masterPrompt: MASTER_PROMPT,
    resumeSessionId,
    followUp: false,
    ownSession: false,
    continuesInterrupted: false,
    userId: USER,
    workspacePath: `bellows/${USER}`,
});

export interface BoardStub extends Board {
    completed: ({ id: string } & Parameters<Board['complete']>[1])[];
    /** Every phase checkpoint the loop wrote, in write order. */
    phaseCheckpointsWritten: {
        id: string;
        leaseToken: string;
        runClaimSeq: number;
        phase: CheckpointPhase;
        tree: string | null;
        result: unknown;
    }[];
    /** The run claim sequence of every phase checkpoint read the loop made, with the job's lease token. */
    phaseCheckpointReads: { id: string; leaseToken: string; runClaimSeq: number }[];
    /** The asker ids of every subtask poll a full driver made, in call order. */
    subtaskPolls: string[][];
    /** Every source identity the loop reported, and every source digest it stored, in call order. */
    sourceIdentities: { id: string; identity: string }[];
    sourceFingerprints: { id: string; fingerprint: string }[];
    /** Every start commit the loop wrote, in write order. */
    startRevisionsWritten: { id: string; leaseToken: string; head: string; base: string }[];
    /** Every gate-run row the loop wrote, in write order. */
    gateRunsWritten: GateRunWrite[];
    /** The run claim sequence of every gate-run read the loop made. */
    gateRunReads: { id: string; leaseToken: string }[];
    /** Every finish-pass round the loop wrote, in write order — the board took it or not. */
    finishPassesWritten: FinishPassWrite[];
    /** How many times the loop read the failed finish rounds. */
    finishRoundReads: number;
    /** The pass id each round read asked about, in order. */
    finishRoundReadIds: string[];
    /** Every PR operation the loop recorded, with the lease token it wrote under. */
    prOperationsWritten: { id: string; leaseToken: string; write: PrOperationWrite }[];
    /** The final envelopes the loop staged before each verdict. */
    staged: ({ id: string } & Parameters<Board['complete']>[1])[];
    sessions: { id: string; sessionId: string | null }[];
    /** Whether each session report claimed post-launch evidence, in report order. */
    sessionEvidence: boolean[];
    /** The run environment each session report carried, in report order (undefined when it carried none). */
    environments: ({ imageId: string | null; gateConfig: string | null } | undefined)[];
    progressed: { id: string; output: string; runtime: RuntimeReport | null }[];
    suspended: string[];
    /** The interrupted attempts the loop reported. */
    interrupted: ({ id: string } & Interruption)[];
    /** Every runtime connection ask the loop relayed to the board, in order. */
    connectionAsks: { id: string; provider: string; target?: string }[];
    /** Every artifact publish the loop relayed to the board, in order. */
    artifactPublishes: ({ id: string } & ArtifactInput)[];
    /** Every result submission the loop relayed to the board, in order. */
    resultSubmissions: ({ id: string } & ResultInput)[];
    beats: number;
    gatesReported: { id: string; results: Parameters<Board['gates']>[1] }[];
    reclaimGrants: Reclaim[];
    reclaimAcks: string[];
    /** The token every ack rode under, in ack order. */
    reclaimAckTokens: string[];
    /** Every reclaim renew the loop sent, with the token it rode under. */
    reclaimRenewals: { id: string; token: string }[];
    /** Every question report the loop sent — ids only, never text. */
    questionsReported: string[];
    /** Every artifact chunk and manifest the loop sent, with the claim sequence each rode under. */
    artifactChunks: { id: string; claimSeq: number; stream: string; offset: number; text: string }[];
    artifactManifests: { id: string; claimSeq: number; stream: string; state: ArtifactManifest['state'] }[];
    /** The terminal cause each finalized stream's manifest carried, by stream name. */
    artifactCauses: Record<string, string | null>;
}

/** The board's durable gate-run and finish-round records, outliving one claim: what a takeover reads back. */
export interface BoardLedger {
    gateRuns: GateRunRecord[];
    finishPasses: FinishPassWrite[];
}

export const boardLedger = (): BoardLedger => ({ gateRuns: [], finishPasses: [] });

/**
 * Hands out the given jobs, then answers empty. After `idleBeforeStop` empty answers it stops the
 * loop — the loop is an infinite poll, so something has to end it, and counting idle polls is the
 * one signal that means "it has claimed everything it is going to".
 */
export function stubBoard(
    jobs: BoardJob[],
    options: {
        lease?: LeaseState;
        /** A lease that goes while the attempt runs: the first heartbeat after this answers true loses it. */
        leaseGone?: () => boolean;
        progressLease?: LeaseState;
        failProgress?: boolean;
        idleBeforeStop?: number;
        /** What the subtask route hands out, one per poll; an Error entry throws (a board without the route). */
        subtasks?: (BoardJob | Error)[];
        /** Runs inside every subtask poll, before it answers: a slow board. */
        onSubtaskPoll?: () => void;
        failClaims?: number;
        failSession?: boolean;
        reclaimId?: string | null;
        completeLease?: LeaseState;
        completeFor?: (claimed: BoardJob) => { state: LeaseState; reclaimId: string | null };
        cancelRequested?: boolean;
        removedOnBeat?: boolean;
        reclaims?: Reclaim[];
        ackReclaimLease?: 'ok' | 'lost' | 'missing';
        failAckReclaim?: boolean;
        /** Acks that throw before one lands — a response lost on the way back. */
        failAckReclaimTimes?: number;
        /** The board's answer to a reclaim renew; held when absent. */
        renewReclaim?: (id: string, token: string, signal?: AbortSignal) => Promise<ReclaimRenewal>;
        /** The board's answer to a question report; held when absent. */
        questionVerdict?: QuestionVerdict;
        /** Every artifact call throws, as a board that is down does; a number: only the first N calls do. */
        artifactsDown?: boolean | number;
        /** The board's answer to an interruption report; held when absent. */
        interruptVerdict?: LeaseState | 'exhausted';
        /** The board's answer to a runtime connection ask; `waiting` when absent. */
        connectionVerdict?: RequirementVerdict | (() => Promise<RequirementVerdict>);
        /** The board's answer to an artifact publish; a published version when absent. */
        artifactVerdict?: ArtifactVerdict | (() => Promise<ArtifactVerdict>);
        /** The board's answer to a result submission; submitted when absent. */
        resultVerdict?: ResultVerdict | (() => Promise<ResultVerdict>);
        /** Every heartbeat answers `requirementWait: true`: an adopter of an attempt that asked. */
        requirementWait?: boolean;
        /** The board's answer to a phase checkpoint read; null (unreadable) when absent. */
        phaseCheckpoints?: PhaseCheckpoint[] | null | ((signal?: AbortSignal) => Promise<PhaseCheckpoint[] | null>);
        /** The board's answer to a phase checkpoint write; `throw` models a board that throws. */
        phaseCheckpointWrite?: 'ok' | 'lost' | 'rejected' | 'throw';
        /** The board's answer to a start-commit write; `ok` when absent. */
        startRevisionWrite?: 'ok' | 'lost' | 'rejected';
        /** The board's answer to each confirmation of a read-only start commit; the asked commit stored when absent. */
        /** The board's answer to a source identity report; `recorded` when absent. */
        sourceRecord?: SourceRecord | ((call: number) => SourceRecord);
        /** The board's answer to a source digest; the first one stored for the job when absent. */
        sourceFingerprint?: SourceFingerprintAnswer;
        startConfirmation?: (call: number, signal?: AbortSignal) => StartConfirmation | Promise<StartConfirmation>;
        /** The board's answer to a gate-run read; null (unreadable) when absent. */
        gateRuns?: GateRunRecord[] | null | ((signal?: AbortSignal) => Promise<GateRunRecord[] | null>);
        /** The board's answer to a gate-run write. */
        gateRunWrite?: 'ok' | 'lost' | 'rejected' | 'throw';
        /** The board's answer to a PR-operation write. */
        prOperation?: 'ok' | 'lost' | 'rejected' | 'throw';
        /**
         * The board's durable records, shared by every board handed the same object — a second claim (a takeover)
         * reads what the first wrote: gate-run reads answer the rows written, the round read counts the failed rounds.
         */
        ledger?: BoardLedger;
        /** The board's answer to a finish-round write; `ok` (and recorded in `ledger`) when absent. */
        finishPassWrite?: 'ok' | 'lost' | 'rejected';
        /** The failed-round read: `unreadable` answers null (unconfirmed); absent counts the ledger's failed rounds. */
        finishRounds?: 'unreadable';
        /** The board's answer to a staged conclusion; held when absent. */
        stageAnswer?: Awaited<ReturnType<Board['stageConclusion']>>;
    } = {}
): { board: BoardStub; attach: (loop: Loop) => void } {
    let loop: Loop | null = null;
    let idle = 0;
    let failures = options.failClaims ?? 0;
    const queue = [...jobs];
    const reclaimQueue = options.reclaims ? [...options.reclaims] : [];
    const subtasks = options.subtasks ? [...options.subtasks] : [];
    let ackFailures = options.failAckReclaimTimes ?? 0;

    let artifactCalls = 0;
    const artifactsAreDown = (): boolean =>
        options.artifactsDown === true ||
        (typeof options.artifactsDown === 'number' && artifactCalls++ < options.artifactsDown);
    const board: BoardStub = {
        completed: [],
        staged: [],
        phaseCheckpointsWritten: [],
        phaseCheckpointReads: [],
        startRevisionsWritten: [],
        sourceIdentities: [],
        sourceFingerprints: [],
        gateRunsWritten: [],
        gateRunReads: [],
        finishPassesWritten: [],
        finishRoundReads: 0,
        finishRoundReadIds: [],
        prOperationsWritten: [],
        sessions: [],
        sessionEvidence: [],
        environments: [],
        progressed: [],
        suspended: [],
        interrupted: [],
        connectionAsks: [],
        artifactPublishes: [],
        resultSubmissions: [],
        beats: 0,
        gatesReported: [],
        subtaskPolls: [],
        reclaimGrants: [],
        reclaimAcks: [],
        reclaimAckTokens: [],
        reclaimRenewals: [],
        questionsReported: [],
        artifactChunks: [],
        artifactManifests: [],
        artifactCauses: {},
        async checkpoint() {
            return { state: 'none' };
        },
        async checkpointChunk() {
            return null;
        },
        async attachmentContent() {
            return null;
        },
        async skillContent() {
            return null;
        },
        async transcripts() {
            return [];
        },
        async transcriptChunk() {
            return null;
        },
        async putArtifactChunk(claimed, ref, offset, bytes) {
            if (artifactsAreDown()) throw new Error('board unreachable');
            const text = Buffer.from(bytes).toString('utf8');
            board.artifactChunks.push({ id: claimed.id, claimSeq: claimed.claimSeq, stream: ref.stream, offset, text });
            return { result: 'stored' };
        },
        async finalizeArtifact(claimed, ref, manifest) {
            if (artifactsAreDown()) throw new Error('board unreachable');
            board.artifactCauses[ref.stream] = manifest.terminalCause;
            board.artifactManifests.push({
                id: claimed.id,
                claimSeq: claimed.claimSeq,
                stream: ref.stream,
                state: manifest.state,
            });
            return 'stored';
        },
        async question(_claimed, questionId) {
            board.questionsReported.push(questionId);
            return options.questionVerdict ?? 'held';
        },
        async leases() {
            return [];
        },
        async suspend(claimed) {
            board.suspended.push(claimed.id);
            return 'held';
        },
        async requireConnection(claimed, provider, target) {
            board.connectionAsks.push({ id: claimed.id, provider, ...(target === undefined ? {} : { target }) });
            const verdict = options.connectionVerdict ?? 'waiting';
            return typeof verdict === 'function' ? verdict() : verdict;
        },
        async publishArtifact(claimed, input) {
            board.artifactPublishes.push({ id: claimed.id, ...input });
            const verdict = options.artifactVerdict ?? {
                kind: 'published',
                version: { id: 'v-1', name: input.name, version: 1 },
            };
            return typeof verdict === 'function' ? verdict() : verdict;
        },
        async submitResult(claimed, input) {
            board.resultSubmissions.push({ id: claimed.id, ...input });
            const verdict = options.resultVerdict ?? { kind: 'submitted' };
            return typeof verdict === 'function' ? verdict() : verdict;
        },
        async interrupt(claimed, interruption) {
            board.interrupted.push({ id: claimed.id, ...interruption });
            return options.interruptVerdict ?? 'held';
        },
        async session(claimed, sessionId, observed = false, environment) {
            if (options.failSession) throw new Error('board unreachable');
            board.sessions.push({ id: claimed.id, sessionId });
            board.sessionEvidence.push(observed);
            board.environments.push(environment);
            return 'held';
        },
        async progress(claimed, output, runtime) {
            if (options.failProgress) throw new Error('board unreachable');
            board.progressed.push({ id: claimed.id, output, runtime: runtime ?? null });
            return options.progressLease ?? 'held';
        },
        async claim() {
            if (failures > 0) {
                failures -= 1;
                throw new Error('board unreachable');
            }
            const next = queue.shift();
            if (next) return next;
            idle += 1;
            if (idle >= (options.idleBeforeStop ?? 1)) loop?.stop();
            return null;
        },
        async heartbeat() {
            board.beats += 1;
            if (options.lease === 'lost' || options.leaseGone?.()) return 'lost';
            if (options.removedOnBeat) return 'removed';
            const verdict: HeartbeatVerdict = {
                result: 'held',
                cancelRequested: options.cancelRequested ?? false,
                ...(options.requirementWait ? { requirementWait: true } : {}),
            };
            return verdict;
        },
        async claimSubtask(_worker, askers) {
            board.subtaskPolls.push([...askers]);
            options.onSubtaskPoll?.();
            const next = subtasks.shift();
            if (next instanceof Error) throw next;
            return next ?? null;
        },
        async claimReclaim(_worker) {
            const next = reclaimQueue.shift();
            if (next) board.reclaimGrants.push(next);
            return next ?? null;
        },
        async ackReclaim(id, token) {
            if (options.failAckReclaim) throw new Error('board unreachable');
            if (ackFailures > 0) {
                ackFailures -= 1;
                throw new Error('socket hang up');
            }
            board.reclaimAcks.push(id);
            board.reclaimAckTokens.push(token);
            return options.ackReclaimLease ?? 'ok';
        },
        async renewReclaim(id, token, signal) {
            board.reclaimRenewals.push({ id, token });
            return options.renewReclaim ? options.renewReclaim(id, token, signal) : 'held';
        },
        async phaseCheckpoint(claimed, checkpoint) {
            board.phaseCheckpointsWritten.push({
                id: claimed.id,
                leaseToken: claimed.leaseToken,
                ...checkpoint,
                result: structuredClone(checkpoint.result),
            });
            if (options.phaseCheckpointWrite === 'throw') throw new Error('the board is down');
            return options.phaseCheckpointWrite ?? 'ok';
        },
        async phaseCheckpoints(claimed, runClaimSeq, signal) {
            board.phaseCheckpointReads.push({ id: claimed.id, leaseToken: claimed.leaseToken, runClaimSeq });
            const answer = options.phaseCheckpoints ?? null;
            return typeof answer === 'function' ? answer(signal) : answer;
        },
        async startRevision(claimed, revisions) {
            board.startRevisionsWritten.push({ id: claimed.id, leaseToken: claimed.leaseToken, ...revisions });
            return options.startRevisionWrite ?? 'ok';
        },
        async recordSourceVolume(claimed, identity) {
            board.sourceIdentities.push({ id: claimed.id, identity });
            const answer = options.sourceRecord ?? { state: 'recorded' };
            return typeof answer === 'function' ? answer(board.sourceIdentities.length) : answer;
        },
        async sourceFingerprint(claimed, fingerprint) {
            const first = board.sourceFingerprints.find((held) => held.id === claimed.id);
            board.sourceFingerprints.push({ id: claimed.id, fingerprint });
            return options.sourceFingerprint ?? { state: 'stored', fingerprint: first?.fingerprint ?? fingerprint };
        },
        async confirmStartRevision(claimed, revisions, signal) {
            board.startRevisionsWritten.push({ id: claimed.id, leaseToken: claimed.leaseToken, ...revisions });
            const call = board.startRevisionsWritten.length;
            return options.startConfirmation?.(call, signal) ?? { state: 'stored', revision: revisions.head };
        },
        async gateRun(claimed, write) {
            board.gateRunsWritten.push(structuredClone(write));
            if (options.gateRunWrite === 'throw') throw new Error('the board is down');
            const answer = options.gateRunWrite ?? 'ok';
            if (answer === 'ok')
                options.ledger?.gateRuns.push({ ...structuredClone(write), claimSeq: claimed.claimSeq });
            return answer;
        },
        async prOperation(claimed, write) {
            board.prOperationsWritten.push({
                id: claimed.id,
                leaseToken: claimed.leaseToken,
                write: structuredClone(write),
            });
            if (options.prOperation === 'throw') throw new Error('the board is down');
            return options.prOperation ?? 'ok';
        },
        async gateRuns(claimed, signal) {
            board.gateRunReads.push({ id: claimed.id, leaseToken: claimed.leaseToken });
            if (options.ledger && options.gateRuns === undefined) return structuredClone(options.ledger.gateRuns);
            const answer = options.gateRuns ?? null;
            return typeof answer === 'function' ? answer(signal) : answer;
        },
        async gateLog(_claimed, executionId) {
            const chunks = board.artifactChunks
                .filter((chunk) => chunk.stream.startsWith('gate-') && chunk.stream.endsWith(`-${executionId}`))
                .sort((a, b) => a.offset - b.offset);
            if (chunks.length === 0) return null;
            // As the board's read: a stream finalized short of `complete` is a cut log, and says why.
            const stream = chunks[0]!.stream;
            const state = board.artifactManifests.find((manifest) => manifest.stream === stream)?.state;
            return {
                text: chunks.map((chunk) => chunk.text).join(''),
                truncated: state !== 'complete',
                cause: board.artifactCauses[stream] ?? null,
            };
        },
        async finishPass(_claimed, write) {
            board.finishPassesWritten.push(structuredClone(write));
            const answer = options.finishPassWrite ?? 'ok';
            // Idempotent on the pass id, as the board's write is: a replay stores nothing.
            const ledger = options.ledger?.finishPasses;
            if (answer === 'ok' && ledger && !ledger.some((round) => round.passId === write.passId)) {
                ledger.push(structuredClone(write));
            }
            return answer;
        },
        async finishRounds(_claimed, passId) {
            board.finishRoundReads += 1;
            board.finishRoundReadIds.push(passId);
            if (options.finishRounds === 'unreadable') return null;
            const rounds = (options.ledger?.finishPasses ?? board.finishPassesWritten).filter(
                (round, index, all) => all.findIndex((other) => other.passId === round.passId) === index
            );
            const failed = rounds.filter((round) => round.verdict === 'failed');
            const held = rounds.find((round) => round.passId === passId);
            let pass: RecordedPass | null = null;
            if (held?.verdict === 'passed') pass = { verdict: 'passed' };
            if (held?.verdict === 'failed') pass = { verdict: 'failed', round: failed.indexOf(held) + 1 };
            return { failedRounds: failed.length, pass };
        },
        async stageConclusion(claimed, result) {
            board.staged.push({ id: claimed.id, ...result });
            return options.stageAnswer ?? 'held';
        },
        async complete(claimed, result) {
            board.completed.push({ id: claimed.id, ...result });
            if (options.completeFor) return options.completeFor(claimed);
            return { state: options.completeLease ?? 'held', reclaimId: options.reclaimId ?? null };
        },
        async gates(claimed, results) {
            board.gatesReported.push({ id: claimed.id, results });
            return options.lease ?? 'held';
        },
        async requestReview() {
            throw new Error('requestReview is not stubbed');
        },
        async readReview() {
            throw new Error('readReview is not stubbed');
        },
    };

    return { board, attach: (l) => (loop = l) };
}

export function stubRunner(
    outcome: (job: BoardJob, session: RunSession | null, onOutput?: (tail: string) => void) => Promise<RunOutcome>,
    options: {
        sample?: Omit<RuntimeSample, 'sampledAt'> | null;
        /** What the runner proves of the agent container's start; a normal run's default is proven. */
        agentStarted?: boolean;
        /** What the runner reads of the agent container's image; an Error rejects. */
        agentImage?: string | null | Error;
        publish?: PublishResult | null;
        /** Results shifted per `publishGit`, falling back to `publish`. */
        publishSequence?: PublishResult[];
        sync?: SyncResult | null;
        syncError?: Error;
        reclaim?: { ok: boolean; removed: boolean; reason: string | null } | null | undefined;
        /** Answers popped per reclaimWorktree call, falling back to `reclaim`. */
        reclaimSequence?: ReclaimResult[];
        /** The post-gate tree probe's answer, recorded in `probed`; absent probes as unknown (null). */
        probeTree?: string | null | (() => string | null);
        /** The gate-run tree probes; absent probes as unknown. */
        gateTree?: (sinceMs: number | null) => TreeProbe;
        /** The pre-gate no-change read; absent reads as a changed tree, a function may throw. */
        noChange?: boolean | (() => Promise<boolean>);
        /** The dead-service probe; every call is counted in `deadServiceProbes`. */
        deadServices?: () => Promise<DeadService[]>;
        /** The pre-gate fleet restart; every call is recorded in `restartedServices`. */
        restartServices?: (signal: AbortSignal) => Promise<void>;
        /** One review step's answer; absent throws. */
        runReview?: (
            caller: BoardJob,
            review: ReviewClaim,
            session: RunSession | null,
            control: ReviewControl
        ) => Promise<StepResult>;
        /** What the runner reads of the source a subtask reads; every call is recorded in `sourceLooks`. Absent: `same`. */
        sourceMoved?: (job: BoardJob, signal: AbortSignal) => Promise<SourceWatch>;
        /** The digest of a subtask's source, scan by scan; every call is recorded in `scans`. Absent: a failed scan (null). */
        scanSource?: (job: BoardJob, signal?: AbortSignal) => Promise<string | null>;
        /** The durable record of why the driver ends a run: absent writes it; a function may throw, a write that fails. */
        recordKill?: (job: BoardJob, kill: KillRecord) => Promise<void>;
        /** A finished runner of an earlier claim to adopt; absent finds none. */
        adopt?: (job: BoardJob, signal?: AbortSignal) => Promise<AdoptedRun | LiveRun | null>;
    } = {}
): Runner & {
    killed: string[];
    finished: string[];
    samples: number;
    published: BoardJob[];
    /** The id of each job a sync ran for. */
    syncs: string[];
    publishOptions: (PublishOptions | undefined)[];
    restartedServices: string[];
    synced: BoardJob[];
    reclaimed: BoardJob[];
    servicesReleased: string[];
    probed: BoardJob[];
    deadServiceProbes: number;
    startedServices: string[];
    /** The runtime budget pause/resume requests, by job id and paused state. */
    paused: { id: string; paused: boolean }[];
    /** Every gate resize the loop asked for, in order. */
    resized: GateSizing[];
    /** Every reviewer resize, in order. */
    reviewerResized: ReviewerSizing[];
    /** Every review the loop ran in a caller's group. */
    reviewed: { caller: BoardJob; review: BoardJob; session: RunSession | null }[];
    /** Every holder binding the loop wrote to a group's supervisor, in order. */
    rebound: { group: BoardJob; binding: SupervisorBinding }[];
    /** Every attempt the loop abandoned to the next holder. */
    abandoned: BoardJob[];
    /** Every look the loop took at a subtask's source. */
    sourceLooks: BoardJob[];
    /** Every scan of a subtask's source the loop asked for. */
    scans: BoardJob[];
    /** The kill reasons the loop asked to be recorded, in order, written or not. */
    killRecords: KillRecord[];
} {
    const { sample = null, publish = null, sync = null, syncError = null, reclaim = null } = options;
    const reclaimQueue = options.reclaimSequence ? [...options.reclaimSequence] : [];
    const publishQueue = options.publishSequence ? [...options.publishSequence] : [];
    const runner = {
        servicesReleased: [] as string[],
        probed: [] as BoardJob[],
        deadServiceProbes: 0,
        async deadServices() {
            runner.deadServiceProbes += 1;
            return options.deadServices ? options.deadServices() : [];
        },
        async releaseServices(releasedJob: BoardJob) {
            runner.servicesReleased.push(releasedJob.id);
        },
        restartedServices: [] as string[],
        async restartServices(restartedJob: BoardJob, signal: AbortSignal) {
            runner.restartedServices.push(restartedJob.id);
            await options.restartServices?.(signal);
        },
        killed: [] as string[],
        finished: [] as string[],
        paused: [] as { id: string; paused: boolean }[],
        async pauseDeadline(pausedJob: BoardJob, paused: boolean) {
            runner.paused.push({ id: pausedJob.id, paused });
        },
        samples: 0,
        published: [] as BoardJob[],
        syncs: [] as string[],
        publishOptions: [] as (PublishOptions | undefined)[],
        synced: [] as BoardJob[],
        reclaimed: [] as BoardJob[],
        run: outcome,
        startedServices: [] as string[],
        async startServices(startedJob: BoardJob) {
            runner.startedServices.push(startedJob.id);
            return null;
        },
        async sampleRuntime() {
            runner.samples += 1;
            return sample;
        },
        async agentStarted() {
            return options.agentStarted ?? true;
        },
        async agentImage() {
            if (options.agentImage instanceof Error) throw options.agentImage;
            return options.agentImage ?? null;
        },
        async kill(killedJob: BoardJob) {
            runner.killed.push(killedJob.id);
        },
        async publishGit(publishedJob: BoardJob, publishOptions?: PublishOptions) {
            runner.published.push(publishedJob);
            runner.publishOptions.push(publishOptions);
            return (
                publishQueue.shift() ??
                publish ?? {
                    ok: true,
                    published: false,
                    branch: null,
                    prUrl: null,
                    reason: null,
                    cause: null,
                    repository: null,
                    baseBranch: null,
                    prNumber: null,
                }
            );
        },
        async syncCheckout(syncedJob: BoardJob, _signal?: AbortSignal, _session?: RunSession | null) {
            runner.synced.push(syncedJob);
            runner.syncs.push(syncedJob.id);
            if (syncError) throw syncError;
            return sync ?? { ok: true, reason: null };
        },
        async reclaimWorktree(reclaimedJob: BoardJob) {
            runner.reclaimed.push(reclaimedJob);
            const next = reclaimQueue.shift();
            if (next) return next;
            return reclaim ?? { ok: true, removed: true, reason: null };
        },
        async probeTree(probedJob: BoardJob) {
            if (options.probeTree === undefined) return null;
            runner.probed.push(probedJob);
            return typeof options.probeTree === 'function' ? options.probeTree() : options.probeTree;
        },
        async probeGateTree(_probed: BoardJob, sinceMs: number | null) {
            return options.gateTree
                ? options.gateTree(sinceMs)
                : { fingerprint: null, content: null, mutatedSince: null };
        },
        async probeNoChange() {
            const { noChange } = options;
            return typeof noChange === 'function' ? noChange() : (noChange ?? false);
        },
        adopt: options.adopt ?? (async () => null),
        // A runner with no supervisor to stop through: the stop is the hard kill.
        stopAgent: (stoppedJob: BoardJob) => runner.kill(stoppedJob),
        scans: [] as BoardJob[],
        async scanSource(scanned: BoardJob, signal?: AbortSignal): Promise<string | null> {
            runner.scans.push(scanned);
            return options.scanSource ? options.scanSource(scanned, signal) : null;
        },
        sourceLooks: [] as BoardJob[],
        async sourceMoved(looked: BoardJob, signal: AbortSignal): Promise<SourceWatch> {
            runner.sourceLooks.push(looked);
            return options.sourceMoved ? options.sourceMoved(looked, signal) : 'same';
        },
        killRecords: [] as KillRecord[],
        async recordKill(recorded: BoardJob, kill: KillRecord) {
            runner.killRecords.push(kill);
            await options.recordKill?.(recorded, kill);
        },
        async finish(finishedJob: BoardJob) {
            runner.finished.push(finishedJob.id);
        },
        async snapshotTree(): Promise<SnapshotResult> {
            return { ok: false, reason: 'no snapshot scripted' };
        },
        async runHelper(): Promise<HelperResult> {
            throw new Error('no helper scripted');
        },
        // The gate stack is stubbed whole in this suite; the runner's own gate step never runs here.
        async runGate(): Promise<StepResult> {
            throw new Error('no gate step scripted');
        },
        resized: [] as GateSizing[],
        async resizeGate(_job: BoardJob, phase: GateSizing) {
            runner.resized.push(phase);
            return true;
        },
        reviewerResized: [] as ReviewerSizing[],
        async resizeReviewer(_job: BoardJob, phase: ReviewerSizing) {
            runner.reviewerResized.push(phase);
            return false;
        },
        /** Every review the loop ran in a caller's group, replaced by a test that scripts one. */
        reviewed: [] as { caller: BoardJob; review: BoardJob; session: RunSession | null }[],
        rebound: [] as { group: BoardJob; binding: SupervisorBinding }[],
        abandoned: [] as BoardJob[],
        abandon(abandonedJob: BoardJob): void {
            runner.abandoned.push(abandonedJob);
        },
        async rebind(group: BoardJob, binding: SupervisorBinding): Promise<void> {
            runner.rebound.push({ group, binding });
        },
        /** A prior group's supervisor is serving until a test scripts otherwise. */
        async supervisorServing(): Promise<Read<boolean>> {
            return { kind: 'value', value: true };
        },
        /** The group is confirmed kept until a test scripts otherwise. */
        async groupTakenAway(): Promise<GroupTakenAway> {
            return 'kept';
        },
        async runReview(
            caller: BoardJob,
            review: ReviewClaim,
            session: RunSession | null,
            control: ReviewControl = {}
        ): Promise<StepResult> {
            runner.reviewed.push({ caller, review, session });
            if (!options.runReview) throw new Error('no review scripted');
            return options.runReview(caller, review, session, control);
        },
    };
    return runner;
}

export const ok = (over: Partial<RunOutcome> = {}): RunOutcome => ({
    exitCode: 0,
    output: 'done',
    timedOut: false,
    started: true,
    ...over,
});

/**
 * The runtime `runJob` and `adoptStep` take, without a claim loop around them: a verdict lands on
 * the board's `complete`, nothing reclaims.
 */
export function stubRuntime(board: BoardStub, runner: Runner, extra: Partial<LoopRuntime> = {}): LoopRuntime {
    return {
        board,
        runner,
        config: config(),
        log: () => {},
        sleep,
        reclaims: new Map(),
        report: async (reported, result) => (await board.complete(reported, result)).state,
        ...extra,
    };
}

export const config = (env: NodeJS.ProcessEnv = {}): DriverConfig => loadDriverConfig(env);

/**
 * Near-instant, so the suite never waits on a real poll interval or heartbeat period — but a
 * macrotask, not a resolved promise. An immediate `async () => {}` keeps the heartbeat spinning
 * inside the microtask queue, which starves every timer the fake runners are waiting on and hangs
 * the suite rather than failing it.
 */
export const sleep = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export async function drive(
    deps: {
        board: BoardStub;
        attach: (loop: Loop) => void;
        runner: Runner;
        gates?: GateStack;
        log?: (message: string) => void;
    },
    env = {}
) {
    const loop = createLoop({
        board: deps.board,
        runner: deps.runner,
        config: config(env),
        sleep,
        ...(deps.gates ? { gates: deps.gates } : {}),
        ...(deps.log ? { log: deps.log } : {}),
    });
    deps.attach(loop);
    await loop.start();
    return loop;
}

/**
 * A gate stack whose manager and server record what the loop asked of them. The manager answers
 * scripted exit codes; the server's listen answers a fixed port so the advertised URL is
 * predictable.
 */
export function stubGateStack(
    /** Each gate's exit code; a sequence answers one per run, its last code for every run after. */
    outcomes: Record<string, number | number[]> = {},
    options: {
        control?: boolean;
        polled?: boolean;
        setup?: GateRun | null;
        /** Called as each declared gate executes: a gate that edits the tree moves what the probe reads. */
        onRun?: (name: string) => void;
        /** The ad-hoc server's `quiesce`: settles once no ad-hoc run is in flight; immediate when absent. */
        quiesce?: (token: string) => Promise<void>;
        /** Awaited inside each declared gate after it started: a gate that is still running while its siblings start. */
        hold?: (name: string, signal?: AbortSignal) => Promise<void>;
        /** Runs each declared gate through the real record measurement: a running row, and trees probed around it. */
        measure?: boolean;
        /** The structured result each named gate answers beside its output, on every run. */
        results?: Record<string, GateResult>;
        /** The whole output each named gate prints when it fails: the run answers its report tail beside it, as the manager does. */
        fullOutputs?: Record<string, string>;
        /** The gates whose output the supervisor cut before the driver saw it: their run says its log is a tail. */
        cutOutputs?: string[];
    } = {}
) {
    const runs = new Map<string, number>();
    const nextCode = (name: string): number => {
        const scripted = outcomes[name] ?? 0;
        if (typeof scripted === 'number') return scripted;
        const n = runs.get(name) ?? 0;
        runs.set(name, n + 1);
        return scripted[Math.min(n, scripted.length - 1)] ?? 0;
    };
    const stack = {
        controlOpened: [] as string[],
        /** Each exporter token granted, beside the supervisor token it belongs to. */
        exportersGranted: [] as [string, string][],
        /** The review-bound exporter tokens open right now, by token. */
        boundExporters: new Map<string, ExportRelay>(),
        stopsRaised: [] as string[],
        killsRaised: [] as string[],
        deadNotes: [] as [string, string | null][],
        controlClosed: [] as string[],
        controlDeparted: [] as { token: string; forMs: number }[],
        /** The real control state per open token: questions run through the real code. */
        controls: new Map<string, ControlEntry>(),
        acquired: [] as string[],
        /** The env-file body each acquire was handed. */
        envBodies: [] as string[],
        released: [] as string[],
        registered: 0,
        /** Each token the gate server registered, in order. */
        registeredTokens: [] as string[],
        /** Each claim the gate server registered, in order: what the ad-hoc endpoint reads of the run. */
        claims: [] as GateClaim[],
        unregistered: 0,
        cancelled: [] as string[],
        /** Each token the gate server closed to ad-hoc runs, in order. */
        quiesced: [] as string[],
        advertised: '',
        ran: { key: '', names: [] as string[] },
        /** Each declared gate's run, as the manager was asked: the order they started in, and whether side by side. */
        started: [] as { name: string; parallel: boolean }[],
        /** Every pre-agent `runSetup` call's options, in order. */
        setups: [] as GateRunOptions[],
        /** The finish relay attached per control token (null: the job has no gate environment). */
        finishRelays: new Map<string, FinishRelay | null>(),
        /** Each token whose ad-hoc admission was reopened, in order. */
        reopened: [] as string[],
        manager: {
            acquire: async (key: string, _image: string, envBody: string) => {
                stack.acquired.push(key);
                stack.envBodies.push(envBody);
            },
            runSetup: async (_key: string, setupOptions: GateRunOptions = {}) => {
                stack.setups.push(setupOptions);
                return options.setup ?? null;
            },
            runGate: async (key: string, name: string, _command: string, runOptions: GateRunOptions = {}) => {
                const execute = async (): Promise<GateRun> => {
                    stack.ran = { key, names: [...stack.ran.names, name] };
                    stack.started.push({ name, parallel: runOptions.parallel === true });
                    options.onRun?.(name);
                    await options.hold?.(name, runOptions.signal);
                    const code = nextCode(name);
                    const result = options.results?.[name];
                    const full = code === 0 ? undefined : options.fullOutputs?.[name];
                    return {
                        exitCode: code,
                        output:
                            full === undefined
                                ? code === 0
                                    ? `${name} ok`
                                    : `${name} failed badly`
                                : failureExcerpt(full, REPORT_BYTE_LIMIT),
                        ...(full === undefined ? {} : { fullOutput: tailKept(full, ARTIFACT_LIMIT).content }),
                        ...(full !== undefined && options.cutOutputs?.includes(name)
                            ? { fullTruncated: true as const }
                            : {}),
                        ...(result ? { result } : {}),
                    };
                };
                if (!options.measure || !runOptions.execution) return execute();
                const measured = await measuredRun(
                    runOptions.execution,
                    { signal: runOptions.signal, probeTimeoutMs: 1000 },
                    execute
                );
                return measured ?? { exitCode: null, output: 'cancelled' };
            },
            release: (key: string) => {
                stack.released.push(key);
            },
            stop: async () => {},
        } as GateManager,
        server: {
            register: (token: string, claim: GateClaim) => {
                stack.registered += 1;
                stack.registeredTokens.push(token);
                stack.claims.push(claim);
            },
            unregister: () => {
                stack.unregistered += 1;
            },
            cancel: (token: string) => {
                stack.cancelled.push(token);
            },
            quiesce: async (token: string) => {
                stack.quiesced.push(token);
                await options.quiesce?.(token);
            },
            reopen: (token: string) => {
                stack.reopened.push(token);
            },
            attachFinish: (token: string, relay: FinishRelay | null) => {
                stack.finishRelays.set(token, relay);
            },
            // The run-control channel is opt-in: a stack without it models a driver
            // whose endpoint could not open, where a Stop kills at once.
            openControl: (token: string, relay?: QuestionRelay, publisher?: PublishRelay, reviewer?: ReviewRelay) => {
                if (!options.control) throw new Error('no control endpoint in this stub');
                stack.controlOpened.push(token);
                stack.controls.set(token, newControl(relay ?? null, publisher ?? null, reviewer ?? null));
            },
            // The agent's own token opens the same entry's publish and review routes.
            grantAgent: (token: string, agentToken: string) => {
                const control = stack.controls.get(token);
                if (control) stack.controls.set(agentToken, control);
            },
            grantExporter: (token: string, exporterToken: string, exporter?: ExportRelay) => {
                if (exporter) stack.boundExporters.set(exporterToken, exporter);
                else stack.exportersGranted.push([token, exporterToken]);
            },
            revokeExporter: (exporterToken: string) => {
                stack.boundExporters.delete(exporterToken);
            },
            attachExporter: (token: string, exporter: ExportRelay) => {
                const control = stack.controls.get(token);
                if (control) control.exporting.relay = exporter;
            },
            attachCheckpoint: (token: string, checkpoint: CheckpointRelay) => {
                const control = stack.controls.get(token);
                if (control) control.checkpointing.relay = checkpoint;
            },
            attachConnection: (token: string, connection: ConnectionRelay) => {
                const control = stack.controls.get(token);
                if (control) control.connecting.relay = connection;
            },
            attachArtifact: (token: string, artifact: ArtifactRelay) => {
                const control = stack.controls.get(token);
                if (control) control.artifacting.relay = artifact;
            },
            attachGateRun: () => {},
            attachTools: () => {},
            attachInputs: () => {},
            controlPolled: () => options.polled ?? true,
            raiseKill: (token: string) => {
                stack.killsRaised.push(token);
                const control = stack.controls.get(token);
                if (control) control.kill = true;
            },
            raiseStop: (token: string) => {
                stack.stopsRaised.push(token);
                const control = stack.controls.get(token);
                if (control) control.stop = true;
            },
            closeControl: (token: string) => {
                stack.controlClosed.push(token);
                const control = stack.controls.get(token);
                for (const [key, entry] of stack.controls) if (entry === control) stack.controls.delete(key);
            },
            departControl: (token: string, forMs: number) => {
                stack.controlDeparted.push({ token, forMs });
                const control = stack.controls.get(token);
                for (const [key, entry] of stack.controls) if (entry === control) stack.controls.delete(key);
            },
            resolveQuestion: (token: string, id: string, resolution: QuestionResolution): boolean => {
                const control = stack.controls.get(token);
                return control ? resolveQuestion(control, id, resolution) : false;
            },
            hasPendingQuestion: (token: string): boolean => {
                const control = stack.controls.get(token);
                return control ? hasPendingQuestion(control) : false;
            },
            cancelQuestions: (token: string) => {
                const control = stack.controls.get(token);
                if (control) cancelPendingQuestions(control);
            },
            // No ad-hoc gate ran through this stub, so the timeout note's verdict history is empty.
            lastRuns: () => [],
            setDeadServices: (token: string, note: string | null) => {
                stack.deadNotes.push([token, note]);
            },
            listen: async () => 9099,
            close: async () => {},
        } as GateServer,
    };
    const gates: GateStack = {
        manager: stack.manager,
        server: stack.server,
        advertiseUrl: (port) => {
            stack.advertised = `http://host.docker.internal:${port}`;
            return stack.advertised;
        },
    };
    return { stack, gates };
}

export const gatedJob = (n: number): BoardJob => ({
    ...job(n),
    repo: 'Bellows-AI/bellows',
    gates: {
        image: 'node:24',
        gates: [
            { name: 'test', command: 'npm test' },
            { name: 'lint', command: 'npm run lint' },
        ],
    },
});
