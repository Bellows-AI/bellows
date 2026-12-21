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

/** The longest the run's end waits on the image read: it is informational, so a stalled read reports null. */
const AGENT_IMAGE_READ_MS = 5000;

/** The agent image, or null when the runner cannot read it within the bound: null means "not reported", never a guess. */
async function imageOf(rt: LoopRuntime, job: BoardJob): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unanswered = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), AGENT_IMAGE_READ_MS);
    });
    try {
        return await Promise.race([rt.runner.agentImage(job).catch(() => null), unanswered]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The tail's confirmation: waits for a sample round's probe still in flight (its report may not have landed
 * yet, and the lease closes with the completion), then probes again if the launch is still unreported.
 */
export async function confirmOnProofAtTail(rt: LoopRuntime, job: BoardJob, state: JobState): Promise<void> {
    await state.launchProbe;
    await confirmOnProof(rt, job, state);
}
