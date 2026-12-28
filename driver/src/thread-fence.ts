import type { BoardJob } from './board/board.js';
import { pollFor, type Sleep } from './poll.js';
import { LeftoverTerminating } from './runner.js';

/** How long a run waits for the thread's earlier runners to end, and how often it looks. */
const THREAD_WAIT_MS = 300_000;
const THREAD_POLL_MS = 2_000;

/** How an executor lists, by `deadline`, the thread's OTHER jobs' runners not confirmed over; null when it could not. */
export type ThreadRunners = (deadline: number) => Promise<string[] | null>;

/**
 * Waits until no other job of the thread has a runner on the task volume. The re-claim fence covers one
 * job's attempts; the volume is the thread's, and a job the board retired can leave its runner alive.
 *
 * It only waits, never removes: this attempt cannot tell an older job's leftover from the live runner of a
 * newer one that took over while it stalled. The leftover's own takeover bound and the reaper end it.
 *
 * Each executor asks twice, before its group exists and again once it exists but has not started: of two
 * jobs racing, both listed before either starts, at least one sees the other.
 *
 * A runner still there at the bound is a blocked interruption, outside the board's budget; a listing never
 * confirmed is a plain error, left to the lease.
 */
export async function awaitThreadClear(
    job: BoardJob,
    wait: { sleep: Sleep; signal?: AbortSignal; ms?: number },
    runners: ThreadRunners
): Promise<void> {
    let held: string[] | null = null;
    const { ms = THREAD_WAIT_MS, ...how } = wait;
    const clear = await pollFor<true>(
        { ...how, ms: Math.min(ms, THREAD_WAIT_MS), everyMs: THREAD_POLL_MS },
        async (by) => {
            held = await runners(by);
            return held?.length === 0 ? true : undefined;
        }
    );
    if (clear) return;
    if (held === null) throw new Error(`the fence of job ${job.id} could not confirm its thread has no other runner`);
    throw new LeftoverTerminating(
        `another job of the thread still holds the task volume: ${(held as string[]).join(', ')}`
    );
}
