import { describeError } from '../log.js';
import { GROUP_WATCH_MS, GROUP_WATCH_READ_MS } from '../group-watch.js';
import type { SourceWatch } from '../runner.js';
import { type KillRecord } from '../termination.js';
import { raceStep } from './loop-race.js';
import { down, drainableControl, killAgent, startHandBackDrain } from './loop-attempt.js';
import { recordEnding, SOURCE_MOVED_REASON } from './loop-phase.js';
import type { AttemptCtx } from './loop-types.js';

/**
 * The reason recorded before the stop is raised (`recordKill`): a driver lost during the drain leaves a run that exited
 * 0, and the claim that adopts it reads this mark to report the interruption it is, never a cut-short answer as a success.
 */
const MOVED_KILL: KillRecord = { reason: 'source_moved', detail: 'the source volume moved from under the subtask' };

/** One look at the source, bounded: a read that fails or is cut off is `unread`, never a move. */
function look(ctx: AttemptCtx, signal: AbortSignal): Promise<SourceWatch> {
    const { rt, job } = ctx;
    const bound = AbortSignal.any([signal, AbortSignal.timeout(GROUP_WATCH_READ_MS)]);
    return rt.runner.sourceMoved(job, bound).catch((e: unknown): SourceWatch => {
        if (!bound.aborted) rt.log(`job ${job.id}: the source could not be read, going on: ${describeError(e)}`);
        return 'unread';
    });
}

/**
 * Yields the subtask once: the mark first, confirmed (a write that fails raises nothing, and is tried again at the
 * watch's pace), then the stop on the drain that serves a connection wait and a suspended organization. Answers whether
 * the watch is done: a run that ended by itself before the mark keeps its verdict, and one that ended while the mark
 * was written leaves the mark standing, so the claim adopting it runs the subtask once more in its session.
 */
async function yieldSource(ctx: AttemptCtx): Promise<boolean> {
    const { rt, job, state } = ctx;
    if (down(state) || state.draining || state.sourceMoved || !state.running) return true;
    try {
        // Bounded: a write that never answers is no confirmation, and the watch asks again at its own pace.
        const bound = AbortSignal.timeout(rt.sourceMarkBoundMs ?? GROUP_WATCH_READ_MS);
        const written = await raceStep(bound, rt.runner.recordKill(job, MOVED_KILL));
        if (written === null) throw new Error('the write was not confirmed in time');
    } catch (e) {
        rt.log(`job ${job.id}: the source moved but the mark could not be written, asking again: ${describeError(e)}`);
        return false;
    }
    if (down(state) || !state.running) return true;
    state.sourceMoved = true;
    const control = drainableControl(rt, state);
    if (control !== null) {
        startHandBackDrain(rt, job, state, control);
        return true;
    }
    // Nothing to stop the agent on: stand the attempt down and end the runner, like a hand-back with no endpoint.
    recordEnding(state, 'source-moved');
    rt.log(`job ${job.id}: ${SOURCE_MOVED_REASON}, standing the attempt down`);
    state.abortNow();
    await killAgent(rt, job, state.control).catch((e: unknown) =>
        rt.log(`job ${job.id}: could not end the runner: ${describeError(e)}`)
    );
    return true;
}

/** Whether the watch was stopped: a flag, for the attempt has one signal (`state.signal`) and mints no other. */
interface Watch {
    stopped: boolean;
}

/** One round of the watch: a pause, a look, and the yield when the look confirms a move. Answers whether the watch is done. */
async function watchRound(ctx: AttemptCtx, watch: Watch): Promise<boolean> {
    const { rt, state } = ctx;
    await rt.sleep(GROUP_WATCH_MS);
    if (watch.stopped || !state.running) return true;
    if ((await look(ctx, state.signal)) !== 'moved' || watch.stopped) return watch.stopped;
    return yieldSource(ctx);
}

/**
 * Watches the source a subtask reads while its agent runs, and yields once when a confirmed read says it moved. Returns
 * the function that stops the watch: the run's end calls it, on every way out, and nothing starts after it. A run that
 * is no subtask is not watched.
 */
export function watchSource(ctx: AttemptCtx): () => void {
    const { rt, job, state } = ctx;
    if (job.sourceVolume === undefined) return () => {};
    const watch: Watch = { stopped: false };
    const going = () => !watch.stopped && state.running && !state.sourceMoved && !down(state);
    void (async () => {
        while (going()) if (await watchRound(ctx, watch)) return;
    })().catch((e: unknown) => rt.log(`job ${job.id}: the source watch ended: ${describeError(e)}`));
    return () => {
        watch.stopped = true;
    };
}
