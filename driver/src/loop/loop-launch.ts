import type { BoardJob } from '../board/board.js';
import { describeError } from '../log.js';
import type { JobState } from './loop-attempt.js';
import type { LoopRuntime } from './loop-types.js';

/** The launch-observed report: once the agent container is proven started, the board learns it with the run environment. */

/** The claim's own resolved gates and services as text: what the run was held to, reported as run environment. */
function gateConfigOf(job: BoardJob): string {
    return JSON.stringify({ gates: job.gates ?? null, services: job.services ?? [] });
}

/**
 * The report that this claim's launch is observed, made the first time something proves the runner
 * started (`Runner.agentStarted`) so a runner lost mid-run still has its claim counted. Once;
 * a failed report only logs.
 */
export function launchConfirmer(
    rt: LoopRuntime,
    job: BoardJob,
    sessionId: string | null
): (imageId: string | null) => Promise<boolean> {
    let sent: Promise<boolean> | null = null;
    return (imageId) =>
        (sent ??= rt.board
            .session(job, sessionId, true, { imageId, gateConfig: gateConfigOf(job) })
            .then(() => true)
            .catch((e: Error) => {
                rt.log(`job ${job.id}: could not report the launch, continuing: ${describeError(e)}`);
                // Cleared, so the next round or the tail retries: a failed report must not stand for the run.
                sent = null;
                return false;
            }));
}

/**
 * Reports the launch once the runner proves the AGENT container started (`Runner.agentStarted`);
 * output and vitals prove nothing of the kind. A report that failed stays pending, so the next
 * round (or the tail) retries it; a runner that cannot answer just proves nothing yet.
 */
export function confirmOnProof(rt: LoopRuntime, job: BoardJob, state: JobState): Promise<void> {
    const confirm = state.confirmLaunch;
    if (!confirm || state.probingLaunch) return Promise.resolve();
    // One probe at a time: a slow inspect must not overlap the next sample round's.
    state.probingLaunch = true;
    const probe = (async () => {
        try {
            const proven = await rt.runner.agentStarted(job).catch(() => false);
            if (!proven) return;
            const imageId = await imageOf(rt, job);
            if (await confirm(imageId)) state.confirmLaunch = null;
        } finally {
            state.probingLaunch = false;
            state.launchProbe = null;
        }
    })();
    state.launchProbe = probe;
    return probe;
}

/** The longest the run's end waits on the launch report's reads: they are informational, so a stalled one yields to the end. */
const LAUNCH_READ_MS = 5000;

/** `pending`'s answer, or `fallback` when it does not settle within the bound. The pending work keeps running. */
async function within<T>(pending: Promise<T>, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unanswered = new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), LAUNCH_READ_MS);
    });
    try {
        return await Promise.race([pending, unanswered]);
    } finally {
        clearTimeout(timer);
    }
}

/** The agent image, or null when the runner cannot read it within the bound: null means "not reported", never a guess. */
const imageOf = (rt: LoopRuntime, job: BoardJob): Promise<string | null> =>
    within(
        rt.runner.agentImage(job).catch(() => null),
        null
    );

/**
 * The tail's confirmation: waits for a sample round's probe still in flight (its report may not have landed
 * yet, and the lease closes with the completion), then probes again if the launch is still unreported.
 */
export async function confirmOnProofAtTail(rt: LoopRuntime, job: BoardJob, state: JobState): Promise<void> {
    // Bounded: a stalled launch-proof read must not hold the run's end; the probe still reports if the lease holds.
    if (state.launchProbe) await within(state.launchProbe, undefined);
    await confirmOnProof(rt, job, state);
}
