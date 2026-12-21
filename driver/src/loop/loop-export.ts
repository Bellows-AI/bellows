import { randomUUID } from 'node:crypto';
import type { ArtifactStreamRef, BoardJob, ReviewClaim } from '../board/board.js';
import { ARTIFACT_STREAM, NO_EXECUTOR, NO_SESSION, leaseBound, uploadRunArtifacts } from '../artifact-upload.js';
import { mergeOpencodeOutcome, parseOpencodeRunOutcome } from '../close-read.js';
import { CLAUDE_CODE } from '../executors.js';
import type { CheckpointRelay, ExportRelay } from '../export-control.js';
import type { VolumeExportAttempt } from '../reaper.js';
import type { RunOutcome } from '../runner.js';
import { controlTokenOf, type ReviewExporter } from '../supervisor/supervised-steps.js';
import type { KillRecord } from '../termination.js';
import { killAgent } from './loop-attempt.js';
import { SPOOL_FULL_CAUSE } from '../cause-names.js';
import { attachTaskInputs } from './loop-inputs.js';
import type { AttemptCtx, GateStack, LoopRuntime } from './loop-types.js';
import { EXPORT_PRODUCER, EXPORT_SCHEMA_VERSION, VOLUME_EXPORT_CAUSE } from '../transcript/transcript-export.js';
import { describeError } from '../log.js';

/**
 * The loop's half of the continuous transcript export: the relay the exporter's calls reach (they
 * go on to the board's chunk and manifest routes under the attempt's claim sequence), the vitals it
 * reports (oldest unacknowledged age and bytes, which ride the run's runtime report) and the
 * spool-cap failure. The exporter itself is a container of the run's pod under the task supervisor
 * (`k8s-podspec.ts`, `docker-group.ts`), which orders its drain once the agent is gone and ends the
 * pod only after it closed its manifests — the loop has nothing left to drain or to end. Nothing
 * here can change a verdict except the spool cap.
 */

/** One attempt's export state, held on its `JobState`. */
export interface ExportRun {
    vitals: ExportVitals | null;
    /** The spool cap was reached: the attempt is being failed with `artifact_spool_full`. */
    spoolFull: boolean;
    /** The exporter reported `done`: every session drained and closed. */
    done: boolean;
    drained: boolean;
}

/** What the exporter last said about itself. */
export interface ExportVitals {
    pendingBytes: number;
    oldestUnackedMs: number;
}

export function newExportRun(): ExportRun {
    return { vitals: null, spoolFull: false, done: false, drained: false };
}

const refOf = (job: BoardJob, session: string): ArtifactStreamRef => ({
    executor: job.executorType ?? '',
    session,
    stream: ARTIFACT_STREAM.transcript,
});

/** What the supervisor names itself as in the checkpoint's manifest, and the shape of the stream it writes. */
const CHECKPOINT_PRODUCER = 'supervisor';
const CHECKPOINT_SCHEMA_VERSION = 1;

const checkpointRef = (job: BoardJob): ArtifactStreamRef => ({
    executor: job.executorType ?? '',
    session: NO_SESSION,
    stream: ARTIFACT_STREAM.checkpoint,
});

const replayDiffRef = (job: BoardJob): ArtifactStreamRef => ({
    executor: job.executorType ?? NO_EXECUTOR,
    session: NO_SESSION,
    stream: ARTIFACT_STREAM.replayDiff,
});

const resultBundleRef = (job: BoardJob): ArtifactStreamRef => ({
    executor: job.executorType ?? NO_EXECUTOR,
    session: NO_SESSION,
    stream: ARTIFACT_STREAM.resultBundle,
});

/**
 * The relay behind the control token's checkpoint routes: the supervisor's finalize
 * stage puts the checkpoint's bytes and its closing record here and they go on to the board's
 * `checkpoint` stream. The claim sequence that authorizes them is the job's own, read here — the
 * supervisor names none — so a superseded attempt's checkpoint is the board's to refuse.
 */
export function createCheckpointRelay(rt: LoopRuntime, job: BoardJob): CheckpointRelay {
    return {
        putChunk: (offset, bytes) => rt.board.putArtifactChunk(job, checkpointRef(job), offset, bytes),
        finalize: (manifest) =>
            rt.board.finalizeArtifact(job, checkpointRef(job), {
                producer: CHECKPOINT_PRODUCER,
                schemaVersion: CHECKPOINT_SCHEMA_VERSION,
                ...manifest,
            }),
        putReplayDiffChunk: (offset, bytes) => rt.board.putArtifactChunk(job, replayDiffRef(job), offset, bytes),
        finalizeReplayDiff: (manifest) =>
            rt.board.finalizeArtifact(job, replayDiffRef(job), {
                producer: CHECKPOINT_PRODUCER,
                schemaVersion: CHECKPOINT_SCHEMA_VERSION,
                ...manifest,
            }),
        putResultBundleChunk: (offset, bytes) => rt.board.putArtifactChunk(job, resultBundleRef(job), offset, bytes),
        finalizeResultBundle: (manifest) =>
            rt.board.finalizeArtifact(job, resultBundleRef(job), {
                producer: CHECKPOINT_PRODUCER,
                schemaVersion: CHECKPOINT_SCHEMA_VERSION,
                ...manifest,
            }),
        readChunk: (offset) => rt.board.checkpointChunk(job, offset),
        listTranscripts: () => rt.board.transcripts(job),
        readTranscript: (ref, offset) => rt.board.transcriptChunk(job, ref, offset),
    };
}

/**
 * Every attempt with a control endpoint checkpoints at finalize, whichever executor ran: no transcript stream is needed.
 * The same endpoint serves the task's input files to the supervisor's `inputs` step (`attachTaskInputs`).
 */
export function attachCheckpoint(ctx: Pick<AttemptCtx, 'rt' | 'job'>, token: string): void {
    const { rt, job } = ctx;
    rt.gates?.server.attachCheckpoint(token, createCheckpointRelay(rt, job));
    attachTaskInputs({ rt, job }, token);
}

/**
 * The relay behind the control token's export routes: board calls plus the run's bookkeeping. `stopAgent`
 * ends the run when the spool fills; a review's relay (and a volume export's) has no agent to stop.
 */
export function createExportRelay(
    rt: Pick<LoopRuntime, 'board' | 'log'>,
    job: BoardJob,
    run: ExportRun,
    stopAgent: ((kill: KillRecord) => Promise<void>) | null
): ExportRelay {
    return {
        putChunk: (session, offset, bytes) => rt.board.putArtifactChunk(job, refOf(job, session), offset, bytes),
        finalize: (manifest) =>
            rt.board.finalizeArtifact(job, refOf(job, manifest.session), {
                producer: EXPORT_PRODUCER,
                schemaVersion: EXPORT_SCHEMA_VERSION,
                startedAt: manifest.startedAt,
                finishedAt: manifest.finishedAt,
                state: manifest.state,
                terminalCause: manifest.terminalCause,
            }),
        report(report) {
            run.vitals = { pendingBytes: report.pendingBytes, oldestUnackedMs: report.oldestUnackedMs };
            if (report.spoolFull && !run.spoolFull) {
                // The board stayed out of reach until the volume budget ran out. Nothing was dropped —
                // every byte is still in the transcript files — so the attempt fails here, loudly.
                // The supervisor ends the agent itself on the same signal; the kill order says it twice.
                run.spoolFull = true;
                rt.log(
                    `job ${job.id}: ${SPOOL_FULL_CAUSE}: ${report.pendingBytes} bytes unacknowledged, stopping the run`
                );
                // Without an agent to stop, the bytes stay on the volume.
                void stopAgent?.({ reason: SPOOL_FULL_CAUSE, detail: `${report.pendingBytes} bytes` }).catch(
                    () => undefined
                );
            }
            if (report.done) run.done = true;
        },
    };
}

/**
 * A claude-code run, a reviewer's included, streams its transcript out while it runs: the pod's
 * exporter container carries its chunks through the open control token's `/export` routes to the
 * board. Any other executor keeps its close-time read and gets no relay.
 */
export function attachTranscriptExport(ctx: Pick<AttemptCtx, 'rt' | 'job' | 'state'>, token: string): void {
    const { rt, job, state } = ctx;
    if (job.executorType !== CLAUDE_CODE || !rt.gates) return;
    const run = newExportRun();
    rt.gates.server.attachExporter(
        token,
        createExportRelay(rt, job, run, (kill) => killAgent(rt, job, token, kill))
    );
    state.transcriptExport = run;
}

/**
 * After the run: stamps a spool-cap stop on the outcome so the verdict fails with the cause, and
 * says so when the exporter never reported `done`. The pod ended only after the supervisor had the
 * exporter drain, so there is nothing to wait for — an exporter that gave up leaves its streams
 * without a `complete` manifest, the bytes still on the volume. Never throws.
 */
export function drainTranscriptExport(ctx: AttemptCtx, outcome: RunOutcome): void {
    const { rt, job, state } = ctx;
    const run = state.transcriptExport;
    if (!run || run.drained) return;
    run.drained = true;
    if (run.spoolFull) outcome.artifactSpoolFull = `${run.vitals?.pendingBytes ?? 0} bytes`;
    if (!run.done) rt.log(`job ${job.id}: the transcript exporter did not report done; its bytes remain on the volume`);
}

/** A finished run's log and driver-side transcripts, uploaded for as long as the attempt's lease holds. */
export function uploadRunTail(ctx: AttemptCtx, executorType: string | null, outcome: RunOutcome): Promise<void> {
    const { rt, job, state } = ctx;
    return uploadRunArtifacts(
        { board: rt.board, job, executorType, outcome },
        rt,
        leaseBound(rt.config.leaseSeconds, state.leaseExpiry.signal)
    );
}

/**
 * The close-time export of one in-band review (amendment B5): an exporter token on the
 * CALLER's control channel, bound to a relay that sends under the REVIEW row's identity (its id and
 * claim sequence), so the reviewer's transcript and totals belong to the review row and never to the
 * caller's attempt. A claude-code review streams through the token; an opencode review's readout is
 * parsed and uploaded here. Null where the caller has no control channel to ride. `close` revokes the token.
 */
export function openReviewExport(
    rt: LoopRuntime,
    caller: BoardJob,
    review: ReviewClaim,
    stop: AbortSignal
): { exporter: ReviewExporter; close: () => void } | null {
    if (!rt.gates || !caller.supervisorEnv) return null;
    const owner = controlTokenOf(caller);
    const token = randomUUID();
    rt.gates.server.grantExporter(owner, token, createExportRelay(rt, review, newExportRun(), null));
    const exporter: ReviewExporter = {
        token,
        async readout(stdout) {
            const outcome = {} as RunOutcome;
            mergeOpencodeOutcome(outcome, parseOpencodeRunOutcome(stdout, true), null);
            // opencode mints its own session id: the readout is where a fresh review's is discovered,
            // and recording it on the review row is what lets a re-leased review resume it.
            if (outcome.sessionId) {
                await rt.board.session(review, outcome.sessionId, true).catch((e: Error) => {
                    rt.log(`review ${review.id}: the session was not recorded: ${describeError(e)}`);
                });
            }
            await uploadRunArtifacts(
                { board: rt.board, job: review, executorType: review.executorType, outcome },
                rt,
                leaseBound(rt.config.leaseSeconds, stop)
            );
        },
    };
    return { exporter, close: () => rt.gates?.server.revokeExporter(token) };
}

/** Whether a re-export over a task volume uploaded everything its volume held, or why that is not proven. */
export type VolumeExportProof = { drained: true } | { drained: false; why: string };

/**
 * One re-export's door to the board: the control endpoint's URL and the exporter token the
 * one-shot exporter is handed (`BELLOWS_CONTROL_URL`, `BELLOWS_CONTROL_TOKEN`), what the relay saw, and
 * the single revoke. The exporter's exit code proves nothing (a drain it gave up on exits 0).
 */
export interface VolumeExportChannel {
    url: string;
    token: string;
    /** After the exporter ended. */
    proof(): VolumeExportProof;
    /** Revokes both tokens; idempotent. Always called, on every exit path. */
    close(): void;
}

/** Opens the channel for one thread's newest attempt; null when the driver has no control endpoint to receive the exporter. */
export type OpenVolumeExport = (attempt: VolumeExportAttempt) => Promise<VolumeExportChannel | null>;

/**
 * Drained is the exporter's `done` report with no permanent chunk refusal on the way (a 409, a 413 or any
 * other 4xx the board will not change) and every manifest it closed carrying the order's cause: a stream a
 * refusal stopped closes with that refusal's cause, and its bytes are then only on the volume.
 */
export function createVolumeExportOpener(
    rt: Pick<LoopRuntime, 'board' | 'log'> & { gates?: GateStack }
): OpenVolumeExport {
    return async (attempt) => {
        const { gates } = rt;
        if (!gates) return null;
        const job = { id: attempt.jobId, claimSeq: attempt.claimSeq, executorType: CLAUDE_CODE } as BoardJob;
        const run = newExportRun();
        const refusals: string[] = [];
        const undrained: string[] = [];
        const inner = createExportRelay(rt, job, run, null);
        const relay: ExportRelay = {
            ...inner,
            async putChunk(session, offset, bytes) {
                const answer = await inner.putChunk(session, offset, bytes);
                // A 409 naming the recorded chunk is the exporter's to resolve (a prefix of what it holds is
                // acked and continued); one that stops the stream closes it with another cause: `undrained`.
                const resolvable = answer.result === 'conflict' && answer.recorded !== undefined;
                if (answer.result !== 'stored' && answer.result !== 'duplicate' && !resolvable) {
                    refusals.push(
                        `${session}@${offset}: ${answer.result === 'refused' ? answer.cause : answer.result}`
                    );
                }
                return answer;
            },
            async finalize(manifest) {
                if (manifest.terminalCause !== VOLUME_EXPORT_CAUSE || manifest.state === 'truncated') {
                    undrained.push(
                        `${manifest.session} closed ${manifest.state}: ${manifest.terminalCause ?? 'no cause'}`
                    );
                }
                const answer = await inner.finalize(manifest);
                if (answer !== 'stored' && answer !== 'duplicate') {
                    undrained.push(`${manifest.session} manifest ${answer}`);
                }
                return answer;
            },
        };
        const owner = randomUUID();
        const token = randomUUID();
        let closed = false;
        const close = () => {
            if (closed) return;
            closed = true;
            gates.server.revokeExporter(token);
            gates.server.closeControl(owner);
        };
        try {
            const port = await gates.server.listen();
            gates.server.openControl(owner);
            gates.server.grantExporter(owner, token, relay);
            return {
                url: gates.advertiseUrl(port),
                token,
                close,
                proof() {
                    if (refusals.length > 0) {
                        return {
                            drained: false,
                            why: `the board refused ${refusals.length} chunk(s): ${refusals.join('; ')}`,
                        };
                    }
                    if (undrained.length > 0)
                        return { drained: false, why: `a stream was left stopped: ${undrained.join('; ')}` };
                    if (!run.done) return { drained: false, why: 'the exporter did not report done' };
                    return { drained: true };
                },
            };
        } catch (e) {
            close();
            throw e;
        }
    };
}
