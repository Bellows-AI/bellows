import type { ArtifactInput, ResultInput } from '../board/board-artifact.js';
import type { BoardJob } from '../board/board.js';
import { withBoardRetry } from '../board/board-retry.js';
import type { ArtifactRelay } from '../artifact-control.js';
import { applyHeartbeatVerdict, down, type JobState } from './loop-attempt.js';
import type { LoopRuntime } from './loop-types.js';

/**
 * How long a relayed publish retries a board that does not answer. Inside the helper's request timeout
 * (`factory-artifact`), which asks again itself with the same key: the board's silence is never a verdict.
 */
export const ARTIFACT_PUBLISH_BUDGET_MS = 8_000;

/**
 * The relay one attempt's agent token publishes an artifact through. A lost lease or a removed thread is the attempt's end, as
 * everywhere (`applyHeartbeatVerdict`); the helper reads it as gone. An attempt on its way out for a stop or a hand-back
 * publishes nothing, and says `stopping`: the publish is refused, never taken for a lost lease, so the stop still settles.
 */
export function createArtifactRelay(rt: LoopRuntime, job: BoardJob, state: JobState): ArtifactRelay {
    /** An attempt that is over asks nothing: gone for a lost lease or a removed thread, else this call alone is refused. */
    const over = (): 'gone' | { kind: 'stopping' } | null => {
        if (state.phase !== 'ended' && !down(state)) return null;
        return state.ending?.kind === 'lost' || state.ending?.kind === 'removed' ? 'gone' : { kind: 'stopping' };
    };
    return {
        async publish(input: ArtifactInput) {
            const finished = over();
            if (finished) return finished;
            const verdict = await withBoardRetry(
                rt,
                `job ${job.id}: the artifact publish was not accepted`,
                () => rt.board.publishArtifact(job, input),
                { budgetMs: ARTIFACT_PUBLISH_BUDGET_MS }
            );
            if (verdict.kind === 'lost' || verdict.kind === 'removed') {
                await applyHeartbeatVerdict(rt, job, state, verdict.kind);
                return 'gone';
            }
            return verdict;
        },

        /** The typed result of the request the run answers: asked under the lease, replaced by a repeat, never decided on silence. */
        async submitResult(input: ResultInput) {
            const finished = over();
            if (finished) return finished;
            const verdict = await withBoardRetry(
                rt,
                `job ${job.id}: the result submission was not accepted`,
                () => rt.board.submitResult(job, input),
                { budgetMs: ARTIFACT_PUBLISH_BUDGET_MS }
            );
            if (verdict.kind === 'lost' || verdict.kind === 'removed') {
                await applyHeartbeatVerdict(rt, job, state, verdict.kind);
                return 'gone';
            }
            return verdict;
        },
    };
}

/** Opens the artifact route on an attempt's control token: every attempt with an endpoint has it. */
export function attachArtifact(ctx: { rt: LoopRuntime; job: BoardJob; state: JobState }, token: string): void {
    const { rt, job, state } = ctx;
    rt.gates?.server.attachArtifact(token, createArtifactRelay(rt, job, state));
}
