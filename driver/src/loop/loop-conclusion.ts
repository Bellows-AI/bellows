/**
 * How one attempt ends: `end` is the ONE place an attempt is concluded and torn
 * down, whatever path decided it. Its order is the same for every decision — the durable board call
 * first, then the heartbeat is quiesced, then the destructive teardown with the run control still
 * open — so nothing is destroyed that the board was not told about first, and a driver lost between
 * the two leaves the next claim a runner to adopt rather than a task nobody can recover. The first
 * call decides; later calls await the same promise.
 */

import { withBoardRetry } from '../board/board-retry.js';
import type { BoardJob, LeaseState } from '../board/board.js';
import { groupRetained, type JobState } from './loop-attempt.js';
import { releaseGateSession } from './loop-gates.js';
import { closeRunControl, departRunControl } from './loop-run-control.js';
import { handBackFence, leaveDecision, standDown } from './loop-fence.js';
import { transition } from './loop-phase.js';
import { cancelReviews } from './loop-review.js';
import type { AttemptCtx, EndDecision, LoopRuntime, VerdictBody } from './loop-types.js';
import { describeError } from '../log.js';
import { ATTR_SETTLE_KIND, attemptAttributes, withLifecycleSpan } from '../lifecycle-span.js';

const MS_PER_SECOND = 1_000;

/**
 * The longest reason the board records for an interruption: its `INTERRUPTION_REASON_MAX`
 * (server/src/routes/jobs/job-handlers-worker.ts), copied per this package's zero-dependency rule. A
 * longer one is refused, and would leave the attempt to the lease for its length alone.
 */
const INTERRUPTION_REASON_MAX = 500;

/** Ends the heartbeat and leaves the group standing: `end`'s middle step, once however often asked. */
export function attemptQuiesce(
    rt: LoopRuntime,
    job: BoardJob,
    state: JobState,
    beating: Promise<void>
): () => Promise<void> {
    let quiescing: Promise<void> | null = null;
    return () =>
        (quiescing ??= (async () => {
            transition(state, 'ended');
            // In flight for a drain's handover (`loop.ts`) until here.
            rt.live?.delete(job.leaseToken);
            if (state.graceTimer) clearTimeout(state.graceTimer);
            state.wake();
            state.leaseExpiry.stop();
            await beating;
            // A review still running ends with its caller: cancelled, its row settled, the reviewer released.
            await cancelReviews(state);
        })());
}

/**
 * Ends the attempt as `decision` says: the durable board call, the quiesce, the teardown. Answers
 * what a verdict's complete answered, or null. A board call that does not land leaves the runner
 * standing (`JobState.groupDisposition`) for the next claim; one answered `lost` is final, never retried.
 */
export function end(ctx: AttemptCtx, decision: EndDecision): Promise<LeaseState | null> {
    // One `settle` span per attempt, however many exits ask.
    ctx.ended ??= withLifecycleSpan('settle', { ...attemptAttributes(ctx), [ATTR_SETTLE_KIND]: decision.kind }, () =>
        conclude(ctx, decision)
    );
    return ctx.ended;
}

/** `end` when the attempt is down — the stand-down read acted on; answers whether it was. */
export async function endIfDown(ctx: AttemptCtx, phase: string, beforePark?: () => Promise<void>): Promise<boolean> {
    const decision = standDown(ctx, phase, beforePark);
    if (decision === null) return false;
    await end(ctx, decision);
    return true;
}

/**
 * The run's outcome, or null once a drain's handover abandoned it: the run is contained and its
 * outcome ignored, its runner being the next claim's.
 */
export function abandonOnHandover<T>(state: JobState, run: Promise<T>, abandon: () => void): Promise<T | null> {
    run.catch(() => undefined);
    return Promise.race([
        run,
        state.handedOver.then(() => {
            abandon();
            return null;
        }),
    ]);
}

async function conclude(ctx: AttemptCtx, decision: EndDecision): Promise<LeaseState | null> {
    ctx.state.endStarted = true;
    let tornDown: () => void = () => {};
    const after = new Promise<void>((resolve) => {
        tornDown = resolve;
    });
    try {
        return await land(ctx, decision, after);
    } finally {
        try {
            settleGroup(ctx.state);
            await ctx.quiesce();
            await teardown(ctx);
        } finally {
            tornDown();
        }
    }
}

/** The durable half: the board call the decision names, and what that call answered. */
async function land(ctx: AttemptCtx, decision: EndDecision, after: Promise<void>): Promise<LeaseState | null> {
    const { rt, job, state } = ctx;
    switch (decision.kind) {
        case 'verdict':
            if (decision.log) rt.log(`job ${job.id}: ${decision.log}`);
            return stageAndReport(ctx, decision.verdict, after);
        case 'park':
            await park(ctx, decision);
            return null;
        case 'interrupt':
            return interrupt(ctx, decision, after);
        case 'leave':
            rt.log(`job ${job.id}: ${decision.log}`);
            // Past its launch the runner is the next claim's to adopt, never to finish.
            if (state.launched) state.groupDisposition = 'keep';
            return null;
        case 'none':
            rt.log(decision.log);
            return null;
    }
}

/** A lease the board answered as lost: past the launch the runner is the new holder's to fence or adopt, never to finish. */
function retainForNewHolder(state: JobState): void {
    if (state.launched) state.groupDisposition = 'keep';
}

/** The one place the group's fate is final, once the board call is over: `teardown` only reads it. */
function settleGroup(state: JobState): void {
    if (state.ending?.kind === 'lost') retainForNewHolder(state);
    // A drain's handover leaves the runner to the next claim; a `keep` already says more (the claim stands).
    if (state.ending?.kind === 'handover' && state.groupDisposition === 'end') state.groupDisposition = 'handover';
}

/** Tears the attempt's services down, saying so when it cannot. */
const releaseServices = ({ rt, job }: AttemptCtx): Promise<void> =>
    rt.runner
        .releaseServices(job)
        .catch((e: Error) => rt.log(`job ${job.id}: could not tear down the services: ${describeError(e)}`));

/** The destructive half, once the board knows: the group, then the control channel it is served on, then the rest. */
async function teardown(ctx: AttemptCtx): Promise<void> {
    const { rt, job, state } = ctx;
    // The attempt's task group lives from its sync to here, not to the agent's exit: its
    // supervisor serves the probe, the helpers and the publish. It ends while the control channel its
    // order travels is still open — and never for an attempt handed over by a drain, nor one whose
    // outcome the board never took (`keep`): either runner is left for the next claim to adopt.
    // The same retention governs the services it uses: they are reclaimed by that claim's fence.
    const retained = groupRetained(state.groupDisposition);
    if (!retained) await rt.runner.finish(job).catch(() => undefined);
    // A retained group is left to a newer holder: hung up on, not closed on.
    if (retained) departRunControl(rt, state);
    else closeRunControl(rt, state);
    if (ctx.gateSession) releaseGateSession(rt, ctx.gateSession, job);
    // The services outlived run() for the declared gates' sake; they go now, unless the runner is retained.
    if (!retained && (ctx.servicesStarted || ctx.setupDone)) await releaseServices(ctx);
    // A start the stand-down abandoned settles on its own time and is not waited for: its fleet goes then.
    if (!retained && ctx.abandonedServices) void ctx.abandonedServices.then(() => releaseServices(ctx));
    if (state.groupDisposition !== 'keep') await handBackFence(ctx);
}

/**
 * The verdict conclusion: the final envelope is staged under the lease, then completed,
 * the heartbeat renewing the lease throughout (`phase` `concluding`), so the evidence the group holds
 * outlives every moment the verdict could still be lost. A stage the board answers as lost, removed
 * or another's settles at once with no verdict. A board that takes neither the stage nor the verdict
 * leaves the group and the claim standing (`keep`) for the next claim to adopt. Each board call
 * is retried for the lease, like a verdict.
 */
async function stageAndReport(ctx: AttemptCtx, verdict: VerdictBody, after: Promise<void>): Promise<LeaseState | null> {
    const { rt, job, state } = ctx;
    transition(state, 'concluding');
    const staged = await withBoardRetry(
        rt,
        `job ${job.id}: the staged verdict was not accepted`,
        () => rt.board.stageConclusion(job, verdict),
        { budgetMs: rt.config.leaseSeconds * MS_PER_SECOND, leaseLapsed: state.leaseExpiry.signal }
    ).catch((e: Error) => {
        rt.log(`job ${job.id}: the ${verdict.status} verdict could not be staged: ${describeError(e)}`);
        return null;
    });
    if (staged !== null && staged !== 'held') return unstaged(ctx, staged);
    const answer = await rt.report(job, verdict, { after, leaseLapsed: state.leaseExpiry.signal }).catch((e: Error) => {
        rt.log(
            `job ${job.id}: the ${verdict.status} verdict was not delivered, left to the lease unrewritten: ${describeError(e)}`
        );
        return null;
    });
    state.groupDisposition = staged !== 'held' && answer === null ? 'keep' : 'end';
    if (answer === 'lost') retainForNewHolder(state);
    if (state.groupDisposition === 'keep') {
        rt.log(
            `job ${job.id}: neither the stage nor the verdict was accepted; the group and checkout claim are left for the next claim to adopt`
        );
    }
    return answer;
}

/** A stage the board refused: the lease, the thread or the conclusion is no longer this verdict's. */
function unstaged(ctx: AttemptCtx, answer: 'lost' | 'conflict' | 'removed'): LeaseState | null {
    const { rt, job } = ctx;
    if (answer === 'lost') {
        retainForNewHolder(ctx.state);
        return 'lost';
    }
    ctx.state.groupDisposition = 'end';
    rt.log(
        answer === 'removed'
            ? `job ${job.id}: removed before its verdict was staged; the queue owns the tree`
            : `job ${job.id}: the board holds a different conclusion this attempt staged, and it stands`
    );
    return null;
}

/**
 * Parks a stopped attempt, retried like a verdict. A board that never takes it leaves the attempt to
 * the lease: the claim settles a requested stop whose lease expired (`job-store-claim.ts`) and offers
 * anything else again, so the row is recoverable and nothing here may throw — the process carries
 * every other claim. The runner stays then, as the board was not told. An answer of
 * `lost` is final.
 */
async function park(ctx: AttemptCtx, decision: Extract<EndDecision, { kind: 'park' }>): Promise<void> {
    const { rt, job, state } = ctx;
    await decision
        .beforePark?.()
        .catch((e: Error) =>
            rt.log(`job ${job.id}: the work before the park failed, parking anyway: ${describeError(e)}`)
        );
    // Every park waits out the output pump: a write the park overtook would be refused, its tail lost.
    await state.drainOutput();
    const verdict = await withBoardRetry(rt, `job ${job.id}: the stop was not accepted`, () => rt.board.suspend(job), {
        budgetMs: rt.config.leaseSeconds * MS_PER_SECOND,
        leaseLapsed: state.leaseExpiry.signal,
    }).catch((e: Error) => {
        rt.log(`job ${job.id}: the board did not take the stop, left to the lease: ${describeError(e)}`);
        return null;
    });
    if (verdict === null) {
        state.groupDisposition = 'keep';
        return;
    }
    if (verdict === 'lost') retainForNewHolder(state);
    rt.log(
        verdict === 'lost'
            ? `job ${job.id}: stopped during ${decision.phase}, but the board had already reclaimed it`
            : `job ${job.id}: stopped during ${decision.phase} — nothing more ran, the board has settled the turn`
    );
}

/** The closed kind the log names for a hand-back: the narrowest flag it carries. */
function interruptionKindOf(decision: Extract<EndDecision, { kind: 'interrupt' }>): string {
    const {
        refused,
        blocked,
        requirement,
        providerKeyRejected,
        providerBudgetExhausted,
        nodeLoss,
        daemonLoss,
        orgSuspended,
    } = decision;
    return (
        (refused && 'refused') ||
        (blocked && 'blocked') ||
        (requirement && 'requirement') ||
        (providerKeyRejected && 'provider key rejected') ||
        (providerBudgetExhausted && 'provider out of budget') ||
        (nodeLoss && 'node loss') ||
        (daemonLoss && 'daemon loss') ||
        (orgSuspended && 'organization suspended') ||
        'interrupted'
    );
}

/** The provider-refusal flags a hand-back carries to the board: the key rejected, or the run refused for spend. */
function providerRefusalFields(decision: Extract<EndDecision, { kind: 'interrupt' }>) {
    const { providerKeyRejected, providerBudgetExhausted } = decision;
    return {
        ...(providerKeyRejected ? { providerKeyRejected } : {}),
        ...(providerBudgetExhausted ? { providerBudgetExhausted } : {}),
    };
}

/**
 * Hands the attempt back as an interruption, retried for the lease like a verdict. One that does not land (the board unreachable, a refused
 * token) keeps the runner; that and a spent budget leave it to the lease, where the last attempt
 * reports it; a lost lease is the new holder's.
 */
async function interrupt(
    ctx: AttemptCtx,
    decision: Extract<EndDecision, { kind: 'interrupt' }>,
    after: Promise<void>
): Promise<LeaseState | null> {
    const { rt, job, state } = ctx;
    const { reason, exitCode, refused, blocked, deferred, requirement, nodeLoss, daemonLoss, orgSuspended } = decision;
    await decision
        .beforeInterrupt?.()
        .catch((e: Error) =>
            rt.log(`job ${job.id}: the work before the hand-back failed, handing back anyway: ${describeError(e)}`)
        );
    // The reason is the board's record and may name a repository or a path: the log keeps the closed kind.
    const interruptionKind = interruptionKindOf(decision);
    const recorded =
        reason.length > INTERRUPTION_REASON_MAX ? `${reason.slice(0, INTERRUPTION_REASON_MAX - 1)}…` : reason;
    const answer = await withBoardRetry(
        rt,
        `job ${job.id}: the interruption was not accepted`,
        () =>
            rt.board.interrupt(job, {
                reason: recorded,
                release: true,
                ...(refused ? { refused } : {}),
                ...(blocked ? { blocked } : {}),
                ...(deferred ? { deferred } : {}),
                ...(requirement ? { requirement } : {}),
                ...(nodeLoss ? { nodeLoss } : {}),
                ...(daemonLoss ? { daemonLoss } : {}),
                ...(orgSuspended ? { orgSuspended } : {}),
                ...providerRefusalFields(decision),
            }),
        { budgetMs: rt.config.leaseSeconds * MS_PER_SECOND, leaseLapsed: state.leaseExpiry.signal }
    ).catch((e: Error) => {
        rt.log(`job ${job.id}: could not report the interruption: ${describeError(e)}`);
        return null;
    });
    if (answer === 'held') {
        rt.log(`job ${job.id}: ${interruptionKind}, handed back as an interruption`);
        return null;
    }
    if (answer === 'lost') {
        rt.log(`job ${job.id}: ${interruptionKind}, and the lease was already lost`);
        retainForNewHolder(state);
        return null;
    }
    if (state.ending?.kind === 'handover') {
        // A drain's handover that was not taken is left to the lease, whatever the budget says.
        rt.log(`job ${job.id}: not handed over (${answer ?? 'unanswered'}); left to the lease`);
        state.groupDisposition = 'keep';
        return null;
    }
    if (answer === null) state.groupDisposition = 'keep';
    const why = answer === 'exhausted' ? `${reason}, and the interruption budget is spent` : reason;
    const closed =
        answer === 'exhausted' ? `${interruptionKind}, and the interruption budget is spent` : interruptionKind;
    return land(ctx, leaveDecision(job, why, exitCode, closed), after);
}
