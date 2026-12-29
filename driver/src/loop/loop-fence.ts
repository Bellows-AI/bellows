/**
 * The attempt's fences and the decisions that end it. The kubernetes checkout claim the attempt
 * holds is handed back here and nowhere else; every ending is DATA (`EndDecision`) built here and
 * landed by `end` (`loop-conclusion.ts`), so no path can forget half of its own settlement (issue
 * #472, steps 3 and 4 of #433).
 */

import { describeError } from '../log.js';
import { down, type JobState, raceStep } from './loop-attempt.js';
import { lostOf, ORG_SUSPENDED_REASON, SOURCE_MOVED_REASON } from './loop-phase.js';
import type { BoardJob } from '../board/board.js';
import {
    type GroupTakenAway,
    LeftoverTerminating,
    type ProviderAuthRefusal,
    type RunOutcome,
    SourceWaitExpired,
} from '../runner.js';
import { providerAuthRefusalOf, providerBudgetRefusalOf } from './loop-ledger.js';
import { SYNC_FAILURE_KINDS, withConflictContext, type SyncResult } from '../publish/publish.js';
import type { AttemptCtx, EndDecision, LoopRuntime, SetupHalt, VerdictBody } from './loop-types.js';
import { type StartupCause, StartupRefused, transientStartup } from '../startup-cause.js';
import { StepChannelClosed } from '../step-control.js';
import { DaemonLost } from '../dockerd-loss.js';

/**
 * The ONE decision on a group start the platform refused for a proven cause (issue #824 D11) — on
 * the sync, the run and a container that never started alike: a transient cause is an interruption
 * the board refunds within its budget, a permanent one a configuration fault a person fixes.
 */
export function startupHaltOf(refused: StartupRefused): SetupHalt {
    return startupHalt(refused.startupCause, refused.message, refused.nodeLoss);
}

/** A failed setup step's halt: the attempt ends `failed` with `output`, `log` saying why in the driver's log. */
export function faultHalt(
    log: string,
    output: string,
    failureKind: NonNullable<VerdictBody['failureKind']>,
    exitCode: number | null = null
): Extract<SetupHalt, { halt: 'fault' }> {
    return { halt: 'fault', log, verdict: { status: 'failed', exitCode, output, failureKind } };
}

function startupHalt(cause: StartupCause, detail: string, nodeLoss?: true): SetupHalt {
    if (transientStartup(cause)) {
        return {
            halt: 'interrupt',
            reason: `the runner could not start: ${detail}`,
            refused: true,
            ...(nodeLoss ? { nodeLoss } : {}),
        };
    }
    return faultHalt(`the runner could not start (${cause})`, `The runner could not start: ${detail}`, 'config');
}

/**
 * A fence that ran out its bound on a runner only time can end: handed back, before
 * anything of this claim launched, as an interruption outside the board's budget. The board defers
 * the next claim; nothing here is a failure of the attempt.
 */
export const blockedHalt = (e: LeftoverTerminating): Extract<SetupHalt, { halt: 'interrupt' }> => ({
    halt: 'interrupt',
    reason: `the claim waits for ${e instanceof SourceWaitExpired ? 'its source volume' : 'an earlier runner to end'}: ${e.message}`,
    refused: true,
    blocked: true,
});

/**
 * A checkout sync that threw: it took its own claim down inside the runner, so nothing is held here.
 * A group the platform refused to start for a proven cause is decided; anything else is left.
 */
export function syncThrewHalt(e: unknown): SetupHalt {
    if (e instanceof StartupRefused) return startupHaltOf(e);
    if (e instanceof LeftoverTerminating) return blockedHalt(e);
    return { halt: 'leave', log: `checkout sync threw, leaving it to the lease: ${describeError(e)}` };
}

/**
 * A run that threw, past its stand-down: a group the platform refused to start for a proven cause ran
 * nothing and is decided; any other throw is left to the lease — its runner may survive for the next
 * claim to adopt, and no runner ever launched would release the claim otherwise.
 */
export function thrownRunDecision(job: BoardJob, e: unknown): EndDecision {
    if (e instanceof StartupRefused) return setupDecision(startupHaltOf(e));
    if (e instanceof LeftoverTerminating) return setupDecision(blockedHalt(e));
    return leaveDecision(job, `could not run: ${(e as Error).message}`, null, `could not run: ${describeError(e)}`);
}

/**
 * Why the loop reports no verdict for this outcome, or null when it reports: a container that never
 * started. Handed back as an interruption (`interruptDecision`), like a runner the platform took away.
 */
export function neverStartedWhy(outcome: RunOutcome): string | null {
    if (outcome.started) return null;
    const said = outcome.output.trim();
    return `the runner reports the container never started${said ? `: ${said}` : ''}`;
}

/**
 * Hands the kubernetes checkout claim back — the ONE release in the loop. Only a successful sync
 * ever takes it (`ctx.fenced`) and the runner owns it from its launch onwards, so a refusal that
 * came before the sync releases nothing (the sync released its own) and nothing after the spawn
 * does either (the runner's group end, `finish`, owns that).
 */
export async function handBackFence(ctx: AttemptCtx): Promise<void> {
    if (!ctx.fenced) return;
    ctx.fenced = false;
    await ctx.rt.runner.releaseFence?.(ctx.job);
}

/**
 * A conflict the sync left in the tree reaches the agent through this attempt's turn context, which
 * the runner reads from the job at launch (master-prompt.ts); a sync with none changes nothing.
 */
export function handOverConflict(job: BoardJob, synced: SyncResult): void {
    if (synced.conflicts?.length) job.turnContext = withConflictContext(job.turnContext, synced.conflicts);
}

/** Gives an abandoned step's checkout claim back; one that stays held blocks the next attempt, so it is named. */
const releaseOwnClaim = async (rt: LoopRuntime, job: BoardJob): Promise<void> => {
    try {
        await rt.runner.releaseFence?.(job);
    } catch (e) {
        rt.log(`job ${job.id}: could not release the checkout claim of an abandoned step: ${describeError(e)}`);
    }
};

/**
 * The claim an ABANDONED sync still holds. The attempt walked away before the sync answered, so
 * `ctx.fenced` was never set and the stand-down fence has nothing to give back — yet an ok sync
 * takes the claim with no run coming to release it, and the next attempt's sync waits on it. So the
 * abandoned sync hands its own claim back the moment it lands, here where the release lives.
 */
export function releaseAbandonedSync(rt: LoopRuntime, job: BoardJob, syncing: Promise<SyncResult>): void {
    void syncing
        .then((result) => {
            if (result.ok) return releaseOwnClaim(rt, job);
        })
        // The sync's own failure is its attempt's to report.
        .catch(() => {});
}

/** `releaseAbandonedSync`'s twin for an abandoned adoption: one that lands adopted holds the claim. */
export function releaseAbandonedAdoption(rt: LoopRuntime, job: BoardJob, adopting: Promise<unknown>): void {
    void adopting
        .then((run) => {
            if (run) return releaseOwnClaim(rt, job);
        })
        // The adoption's own failure is its attempt's to report.
        .catch(() => {});
}

/**
 * The ONE stand-down read: what a Stop, a lost lease, a Remove or a handover recorded on the attempt
 * (`state.ending`) decides, or null while the attempt is up. A stopped attempt parks; one the board
 * already moved on from (lost, removed, handed over) ends with nothing to tell it. `phase` names where
 * it landed. `beforePark` runs once for a stopped attempt, before the park: the work that must land
 * while the lease still lets it (a stop after the run still reports the session and uploads the
 * artifacts, issues #152 and #325 — the park lands the row terminal, and a call refused after it is
 * lost). Pure: `end` (`loop-conclusion.ts`) acts, once, however often this is asked.
 */
export function standDown(ctx: AttemptCtx, phase: string, beforePark?: () => Promise<void>): EndDecision | null {
    const { job, state } = ctx;
    if (!down(state)) return null;
    // A drain's handover is an interruption: released to the next claim, whose runner is never finished.
    if (state.ending?.kind === 'handover') {
        // Only a SIGTERM drains a driver, and no job can send its own driver one: the platform took the node.
        return {
            kind: 'interrupt',
            reason: state.handoverReason ?? 'the driver was drained',
            exitCode: null,
            nodeLoss: true,
        };
    }
    // A requirement wait is handed back like a drain's handover, but held by the board until it closes.
    if (state.ending?.kind === 'requirement') return requirementDecision(state, beforePark);
    // A suspended organization's attempt is handed back the same way, held by the board until the reactivation.
    if (state.ending?.kind === 'org-suspended') {
        return {
            kind: 'interrupt',
            reason: ORG_SUSPENDED_REASON,
            exitCode: null,
            orgSuspended: true,
            ...(beforePark ? { beforeInterrupt: beforePark } : {}),
        };
    }
    // A subtask whose source moved is handed back to run again beside it: an infrastructure loss, never a verdict.
    if (state.ending?.kind === 'source-moved') {
        return {
            kind: 'interrupt',
            reason: SOURCE_MOVED_REASON,
            exitCode: null,
            nodeLoss: true,
            ...(beforePark ? { beforeInterrupt: beforePark } : {}),
        };
    }
    if (lostOf(state)) {
        return {
            kind: 'none',
            log: `job ${job.id}: the lease was lost during ${phase}, leaving the job to its holder`,
        };
    }
    if (state.ending?.kind === 'removed') {
        return { kind: 'none', log: `job ${job.id}: removed during ${phase}; the queue owns the tree` };
    }
    return beforePark ? { kind: 'park', phase, beforePark } : { kind: 'park', phase };
}

/** Why a requirement wait hands the attempt back: names the provider where the ask did. */
export const requirementReason = (state: Pick<JobState, 'requirement'>): string => {
    const provider = state.requirement?.provider;
    return provider ? `the task waits for a ${provider} connection` : 'the task waits for a connection';
};

/** The hand-back of an attempt the board holds for a connection: released outside the interruption budget. */
const requirementDecision = (state: JobState, beforeInterrupt?: () => Promise<void>): EndDecision => ({
    kind: 'interrupt',
    reason: requirementReason(state),
    exitCode: null,
    requirement: true,
    ...(beforeInterrupt ? { beforeInterrupt } : {}),
});

/**
 * A setup conclusion as the ending it decides: a fault or a conclusion lands its verdict, an
 * interrupt hands the attempt back as an interruption, a leave leaves it to the lease.
 */
export function setupDecision(halt: SetupHalt): EndDecision {
    switch (halt.halt) {
        case 'interrupt':
            return {
                kind: 'interrupt',
                reason: halt.reason,
                exitCode: null,
                ...(halt.refused ? { refused: true } : {}),
                ...(halt.blocked ? { blocked: true } : {}),
                ...(halt.deferred ? { deferred: true } : {}),
                ...(halt.nodeLoss ? { nodeLoss: true } : {}),
            };
        case 'fault':
        case 'concluded':
            return { kind: 'verdict', verdict: halt.verdict, log: halt.log };
        default:
            return { kind: halt.halt, log: halt.log };
    }
}

/**
 * Leaves an attempt to the lease, saying why in the log: a run that threw, whose runner may still
 * be running for the next claim to adopt, and the fallback of an interrupt that never landed or a
 * spent interruption budget. The board recovers an expired lease as an interruption while it can,
 * and retires the job `dead` with no output once it cannot, so that LAST attempt (`lastAttempt` on
 * the claim) reports a failed verdict carrying `reason` instead: the reason is what `job
 * investigate`, and the web show.
 */
export function leaveDecision(job: BoardJob, reason: string, exitCode: number | null, logReason: string): EndDecision {
    return setupDecision(leaveConclusion(job, reason, exitCode, logReason));
}

/** Why a gate or setup whose supervisor was lost interrupts its attempt. */
export const gateLossReason = (e: unknown): string =>
    `infrastructure loss: the task supervisor running the gates was lost (${(e as Error).message})`;

/**
 * Hands an attempt that ended without a verdict back to the board as an interruption (issues #792,
 * #822): refunded and claimable at once, its reason recorded inside the interruption budget, no
 * verdict. The infrastructure took its runner away, or this driver refused it while alive with no
 * runner left behind — its container never started, its services could not start — and either way
 * the reason belongs on the row, never in a lease period the next claim records as a silent driver.
 * A run that threw is not handed back: its runner may have survived (`thrownRunDecision`). Only an
 * interrupt that does not land or a spent budget leaves it to the lease (`end`).
 */
export const interruptDecision = (
    reason: string,
    exitCode: number | null,
    refused = false,
    {
        nodeLoss = false,
        blocked = false,
        daemonLoss = false,
    }: { nodeLoss?: boolean; blocked?: boolean; daemonLoss?: boolean } = {}
): EndDecision => ({
    kind: 'interrupt',
    reason,
    exitCode,
    ...(refused ? { refused: true as const } : {}),
    ...(nodeLoss ? { nodeLoss: true as const } : {}),
    ...(blocked ? { blocked: true as const } : {}),
    ...(daemonLoss ? { daemonLoss: true as const } : {}),
});

/** The bound on the read that asks the executor whether a lost supervisor's group was taken away. */
export const GROUP_TAKEN_AWAY_READ_MS = 15_000;

/**
 * What a lost supervisor is: only a closed channel can be a node loss — a step answered too late
 * or a token ask left unanswered is a hang, never node evidence. The executor's answer decides: `taken` is a node
 * loss, `kept` (the group is confirmed still there) leaves the interruption counting against the poison budget,
 * and `unknown` — an error, a timeout, a runner that cannot tell — is `blocked`: an unconfirmed read never
 * licenses a negative verdict, so the hand-back spends no budget. A stand-down mid-read flags nothing.
 * A docker daemon lost under a failed gate (`DaemonLost`) carries its own: node loss on a restart, else blocked.
 */
export async function supervisorLossFlag(
    ctx: AttemptCtx,
    e: unknown
): Promise<{ nodeLoss?: true; blocked?: true; daemonLoss?: true }> {
    if (e instanceof DaemonLost) return e.flags;
    if (!(e instanceof StepChannelClosed)) return {};
    const { rt, job, state } = ctx;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<GroupTakenAway>((resolve) => {
        timer = setTimeout(() => resolve('unknown'), GROUP_TAKEN_AWAY_READ_MS);
    });
    const asked = (async (): Promise<GroupTakenAway> => await rt.runner.groupTakenAway(job, state.signal))().catch(
        (): GroupTakenAway => 'unknown'
    );
    try {
        const answered = await raceStep(state.signal, Promise.race([asked, expired]));
        if (answered === null || answered === undefined) return {};
        if (answered.value === 'taken') return { nodeLoss: true };
        return answered.value === 'unknown' ? { blocked: true } : {};
    } finally {
        clearTimeout(timer);
    }
}

/**
 * How a run that has no verdict to report ends, or null when it reports: a runner the platform took
 * away, or one that never started, is an interruption — unless the platform's words prove a
 * permanent cause for the refused start, which is a configuration fault (`startupHalt`). That refusal
 * is decided first: it ran no agent, so no supervisor loss beside it outranks it.
 */
export function unreportedDecision(outcome: RunOutcome, keyFromConnection: boolean): EndDecision | null {
    const why = neverStartedWhy(outcome);
    if (why !== null && outcome.startupCause && !transientStartup(outcome.startupCause)) {
        return setupDecision(startupHalt(outcome.startupCause, outcome.output.trim()));
    }
    if (outcome.infraLoss) {
        return interruptDecision(`infrastructure loss: ${outcome.infraLoss}`, outcome.exitCode, false, {
            nodeLoss: outcome.infraNodeLoss === true,
        });
    }
    if (why !== null) return interruptDecision(why, outcome.exitCode, true);
    // Only a run that reached the provider can be refused by it: the agent ran, and its key was turned away.
    // And only when the board says the key was one connection's: any other key is the task's own, a plain failure.
    // A spend refusal first: an explicit budget line is never an auth refusal, whichever read carried the other.
    const exhausted = keyFromConnection ? providerBudgetRefusalOf(outcome) : null;
    if (exhausted !== null) return providerBudgetExhaustedDecision(exhausted, outcome.exitCode);
    const refusal = keyFromConnection ? providerAuthRefusalOf(outcome) : null;
    return refusal === null ? null : providerKeyRejectedDecision(refusal, outcome.exitCode);
}

/** Why a run's key refusal is handed back: the board marks the connection, the task waits for a new key. */
export const providerKeyRejectedReason = (refusal: ProviderAuthRefusal): string =>
    `Provider key rejected: the provider refused the run's key (HTTP ${refusal.status})`;

/**
 * The hand-back of a run whose key the provider refused (docs/jobs.md): released outside the interruption budget,
 * the board marks the connection key-rejected and holds the task queued until the key is replaced or checked.
 */
export const providerKeyRejectedDecision = (refusal: ProviderAuthRefusal, exitCode: number | null): EndDecision => ({
    kind: 'interrupt',
    reason: providerKeyRejectedReason(refusal),
    exitCode,
    providerKeyRejected: { message: refusal.message },
});

/**
 * The hand-back of a run the provider refused for spend (docs/jobs.md): released outside the interruption budget,
 * the board marks the connection out of budget and holds the task queued until the key is replaced or checked.
 */
export const providerBudgetExhaustedDecision = (
    refusal: { message: string },
    exitCode: number | null
): EndDecision => ({
    kind: 'interrupt',
    reason: 'Provider out of budget: the provider refused the run for spend',
    exitCode,
    providerBudgetExhausted: { message: refusal.message },
});

/**
 * `leaveDecision`'s conclusion, as data: left to the lease, or reported failed on the last attempt —
 * never an `interrupt`, so a leave cannot be handed back to the interruption it fell from.
 */
function leaveConclusion(
    job: BoardJob,
    reason: string,
    exitCode: number | null,
    logReason: string
): Extract<SetupHalt, { halt: 'leave' | 'fault' }> {
    // The reason is the board's record and the run's output; the log keeps the closed words of `logReason`.
    if (!job.lastAttempt) return { halt: 'leave', log: `${logReason}, leaving it to the lease` };
    return faultHalt(
        `${logReason}, and no attempts are left: reporting it`,
        `[driver] ${reason} (attempt ${job.attempts} of ${job.maxAttempts})`,
        'runner_error',
        exitCode
    );
}

/** The halt a failed checkout sync ends the attempt with: always a fault, config when the script named a kind. */
export function syncFailureHalt(synced: SyncResult): SetupHalt {
    // A thread whose task volume is gone and whose checkpoint cannot rebuild it: its own kind, for a person.
    if (synced.kind === 'checkpoint_unrestorable') {
        return faultHalt(
            'checkout restore failed',
            `The task's checkout could not be restored before the run: ${synced.reason}`,
            'checkpoint_unrestorable'
        );
    }
    // An attached file the board will never deliver again: its own kind, a person re-attaches or drops it.
    if (synced.kind === 'attachment_unavailable') {
        return faultHalt(
            'task inputs unavailable',
            `The task's attached files could not be delivered before the run: ${synced.reason}`,
            'attachment_unavailable'
        );
    }
    // A pinned org or workspace skill the board will never deliver again: its own kind, an admin republishes or drops it.
    if (synced.kind === 'skill_unavailable') {
        return faultHalt(
            'skills unavailable',
            `The task's org and workspace skills could not be installed before the run: ${synced.reason}`,
            'skill_unavailable'
        );
    }
    // A kind the script named is a refusal no retry fixes: a person acts on it, so it is config.
    const deterministic = synced.kind !== undefined && (SYNC_FAILURE_KINDS as readonly string[]).includes(synced.kind);
    return faultHalt(
        `checkout sync failed (${synced.kind ?? 'unknown'})`,
        `The checkout could not be synced with the remote before the run: ${synced.reason}`,
        deterministic ? 'config' : 'runner_error'
    );
}
