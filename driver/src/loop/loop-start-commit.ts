import type { SyncResult } from '../publish/publish.js';
import { isReadOnly, startPin } from '../start-pin.js';
import { raceStep } from './loop-attempt.js';
import { faultHalt } from './loop-fence.js';
import { type AttemptCtx, type SetupConclusion, STOOD_DOWN } from './loop-types.js';

/** The bound on the whole wait for a read-only start commit, every request and pause in it; never past half the lease. */
const START_COMMIT_DEADLINE_MS = 60_000;
/** Half of each second the lease lasts. */
const HALF_LEASE_MS = 500;
const REQUEST_TIMEOUT_MS = 10_000;
const FIRST_PAUSE_MS = 500;
const MAX_PAUSE_MS = 5_000;
const FULL_SHA = /^[0-9a-f]{40}$/;

const deadlineOf = ({ rt }: AttemptCtx): number =>
    Math.min(START_COMMIT_DEADLINE_MS, rt.config.leaseSeconds * HALF_LEASE_MS);

/**
 * Settles the commit the sync reported: `null` to go on, else how the attempt ends here. An ordinary task's write is
 * best effort and never stops the run. A read-only run with no recorded commit stops until the board confirms the one
 * its whole thread will use, so "none recorded" always means that no agent of the thread started.
 */
export async function settleStartCommit(
    ctx: AttemptCtx,
    synced: SyncResult,
    deadlineMs = deadlineOf(ctx)
): Promise<SetupConclusion | null> {
    const { rt, job, state } = ctx;
    const { head, base } = synced;
    const reported = typeof head === 'string' && typeof base === 'string' ? { head, base } : null;
    if (isReadOnly(job) && startPin(job) === undefined) {
        if (reported && FULL_SHA.test(reported.head)) return confirm(ctx, reported, deadlineMs);
        return ended(
            'The checkout reported no start commit, and a read-only task must stay on the one it starts from.'
        );
    }
    if (reported) await rt.board.startRevision(job, reported, state.signal);
    return null;
}

const ended = (reason: string): SetupConclusion =>
    faultHalt('its start commit is not settled, failing', reason, 'runner_error');

/** Asks until the board says which commit the thread holds, or the one deadline over it all has passed. */
async function confirm(
    { rt, job, state }: AttemptCtx,
    revisions: { head: string; base: string },
    deadlineMs: number
): Promise<SetupConclusion | null> {
    const deadline = performance.now() + deadlineMs;
    const left = () => deadline - performance.now();
    let why = 'the board was not reached';
    for (let pause = FIRST_PAUSE_MS; left() > 0; pause = Math.min(pause * 2, MAX_PAUSE_MS)) {
        const bound = AbortSignal.timeout(Math.ceil(Math.min(left(), REQUEST_TIMEOUT_MS)));
        const asked = rt.board.confirmStartRevision(job, revisions, AbortSignal.any([state.signal, bound]));
        const answered = await raceStep(state.signal, asked);
        if (answered === null) return STOOD_DOWN;
        const answer = answered.value;
        if (answer.state === 'stored') {
            if (answer.revision === revisions.head) return null;
            return ended(
                `This task is pinned to commit ${answer.revision}, but its checkout stands on ${revisions.head}. Nothing ran.`
            );
        }
        if (answer.state === 'lost')
            return { halt: 'leave', log: 'the lease was lost before its start commit was recorded' };
        if (answer.state === 'refused')
            return ended(`The board refused the start commit of this task: ${answer.reason}`);
        why = answer.reason;
        const pausing = Math.min(pause, left());
        if (pausing > 0 && (await raceStep(state.signal, rt.sleep(pausing))) === null) return STOOD_DOWN;
    }
    // Nothing launched, and the write may have landed: the next claim reads what the board holds.
    return {
        halt: 'interrupt',
        reason: `the start commit could not be confirmed with the board: ${why}`,
        refused: true,
        blocked: true,
    };
}
