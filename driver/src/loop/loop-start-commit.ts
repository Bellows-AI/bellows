import type { SyncFailureKind, SyncResult } from '../publish/publish.js';
import { isReadOnly, startPin } from '../start-pin.js';
import { raceStep } from './loop-attempt.js';
import { LeftoverTerminating } from '../runner.js';
import { StartupRefused } from '../startup-cause.js';
import { faultHalt, syncFailureHalt, syncThrewHalt } from './loop-fence.js';
import { type AttemptCtx, type SetupConclusion, type SetupHalt, STOOD_DOWN } from './loop-types.js';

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
 * best effort and never stops the run. A read-only run on a repository with no recorded commit stops until the board confirms the one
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
    // A run with no repository has no checkout to name a commit of: there is nothing to pin.
    if (isReadOnly(job) && job.repo && startPin(job) === undefined) {
        if (reported && FULL_SHA.test(reported.head)) return confirm(ctx, reported, deadlineMs);
        return startFaultHalt(job, { record: 'unanswered', reason: 'the checkout reported no start commit' });
    }
    if (reported) await rt.board.startRevision(job, reported, state.signal);
    return null;
}

/**
 * Hands the attempt back, `deferred`: nothing launched, the checkout and any recorded commit stay for the next claim,
 * which the board holds back a minute, so an outage does not burn the tries. Its interruption budget and attempts
 * bound them; the reason is the task's once they end.
 */
const handedBack = (reason: string): SetupHalt => ({ halt: 'interrupt', reason, refused: true, deferred: true });

/**
 * The refusals that end a read-only run before its agent starts, whole: each a typed answer no retry changes. What the
 * driver does not know is not on it, so an unknown `kind` is no answer.
 */
const FINAL_KINDS: Readonly<Record<SyncFailureKind, true>> = {
    branch_unrestorable: true,
    missing_base_branch: true,
    missing_start_revision: true,
    empty_repository: true,
    checkpoint_unrestorable: true,
    attachment_unavailable: true,
    skill_unavailable: true,
};
/** The kind is what a script printed, whatever its type says. */
const isFinalKind = (kind: unknown): boolean => typeof kind === 'string' && Object.hasOwn(FINAL_KINDS, kind);

/** What went wrong between the claim and the agent's start: a checkout that threw or did not succeed, or its commit's record. */
export type StartFault =
    | { threw: unknown }
    | { synced: SyncResult }
    /** `refused`: the board's typed answer, or a commit it holds that is not the tree's. */
    | { record: 'refused' | 'unanswered'; reason: string };

/**
 * The ONE decision on such a fault. A read-only run ends on it only when it is a known typed refusal: one of
 * `FINAL_KINDS`, the board's refusal of the commit, or a start the platform refused for a proven cause
 * (`syncThrewHalt`, which also hands back a transient one and waits for a leftover). Anything else is no answer about
 * its commit, so the attempt is handed back. An ordinary run ends as ever: on a verdict, or by its lease on a throw.
 */
export function startFaultHalt(job: AttemptCtx['job'], fault: StartFault): SetupHalt {
    if ('record' in fault) {
        if (fault.record === 'unanswered') return handedBack(fault.reason);
        return faultHalt('its start commit is not settled, failing', fault.reason, 'runner_error');
    }
    if ('threw' in fault) {
        const typed = fault.threw instanceof StartupRefused || fault.threw instanceof LeftoverTerminating;
        if (typed || !isReadOnly(job)) return syncThrewHalt(fault.threw);
        return handedBack(`the checkout of the task's commit got no answer: ${messageOf(fault.threw)}`);
    }
    const { kind, reason } = fault.synced;
    if (isFinalKind(kind) || !isReadOnly(job)) return syncFailureHalt(fault.synced);
    return handedBack(`the checkout of the task's commit failed: ${reason ?? 'no reason was given'}`);
}
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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
            const reason = `This task is pinned to commit ${answer.revision}, but its checkout stands on ${revisions.head}. Nothing ran.`;
            return startFaultHalt(job, { record: 'refused', reason });
        }
        if (answer.state === 'lost')
            return { halt: 'leave', log: 'the lease was lost before its start commit was recorded' };
        if (answer.state === 'refused') {
            const reason = `The board refused the start commit of this task: ${answer.reason}`;
            return startFaultHalt(job, { record: 'refused', reason });
        }
        why = answer.reason;
        const pausing = Math.min(pause, left());
        if (pausing > 0 && (await raceStep(state.signal, rt.sleep(pausing))) === null) return STOOD_DOWN;
    }
    // Nothing launched, and the write may have landed: the next claim reads what the board holds.
    const reason = `the start commit could not be confirmed with the board: ${why}`;
    return startFaultHalt(job, { record: 'unanswered', reason });
}
