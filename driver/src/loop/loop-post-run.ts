/**
 * The post-run publish phase after the gates (issue #829 resumes it from the board's checkpoints).
 * Split out of `loop-run.ts` for its line budget.
 */

import { evidenceDecision, gatesEvidenceOf } from '../evidence-policy.js';
import { interruptDecision, supervisorLossFlag } from './loop-fence.js';
import { stepLost } from '../step-control.js';
import { end, endIfDown } from './loop-conclusion.js';
import { ledgerOf } from './loop-ledger.js';
import { type PhaseChain, phasesOf } from './loop-phase-checkpoints.js';
import type { RunPhaseResult } from './loop-run.js';
import { publishModeOf, publishOptionsOf } from './loop-verdict.js';
import { publishWithRetry } from './loop-publish-retry.js';
import { type AttemptCtx, STOOD_DOWN } from './loop-types.js';
import type { PublishOptions, PublishResult } from '../publish/publish.js';
import { attemptAttributes, withLifecycleSpan } from '../lifecycle-span.js';

/**
 * The publish: an adopted run's publication that already landed is not pushed again (nothing is
 * asked or sent); otherwise the token, the fenced push and the checkpoint of one that landed.
 * `STOOD_DOWN` once the attempt settled.
 */
async function publishPhase(
    ctx: AttemptCtx,
    phases: PhaseChain,
    options: PublishOptions | undefined,
    revision: string | null
): Promise<PublishResult | null | typeof STOOD_DOWN> {
    const { state } = ctx;
    const resumed = phases.resumePublish(revision);
    if (resumed) return resumed;
    // The fence sits BETWEEN each token ask and its push: a Stop during the ask killed the runner,
    // and pushing now would outlive it. The push itself is never fenced — it cannot be
    // recalled. A rejected or missing token, or a GitHub 5xx, retries.
    let published: PublishResult;
    try {
        const answer = await publishWithRetry(ctx, { what: 'the publish', options }, () =>
            endIfDown(ctx, 'its publish')
        );
        if (answer === STOOD_DOWN) return STOOD_DOWN;
        published = answer;
    } catch (e) {
        if (!stepLost(e)) throw e;
        // The supervisor was lost under the push: no verdict on the publish, the next claim redoes it.
        const { nodeLoss = false, blocked = false } = await supervisorLossFlag(ctx, e);
        await end(
            ctx,
            interruptDecision(
                `infrastructure loss: the task supervisor running the publish was lost (${(e as Error).message})`,
                null,
                false,
                { nodeLoss, blocked }
            )
        );
        return STOOD_DOWN;
    }
    // A lease lost while the push ran stands down here WITHOUT reporting what it pushed: the
    // next holder re-runs the publish (`publishBranch` is the one call that is not abortable).
    if (await endIfDown(ctx, 'its publish')) return STOOD_DOWN;
    // The agent already shipped its work as a draft: a clean tree leaves nothing to push, and
    // the verdict still carries the publication the agent made.
    if (published?.ok && !published.published && state.draftPublication) published = state.draftPublication;
    if (published?.ok) await phases.record('publish', null, { published, revision });
    return published;
}

/**
 * The publish, fenced on a stand-down: a Stop, lost lease or Remove
 * that lands during it must not push to a tree another attempt owns or open a PR for a
 * deleted thread. Null when the attempt stood down (already settled), nothing left to report.
 */
export async function runPublish(
    ctx: AttemptCtx,
    outcome: RunPhaseResult
): Promise<{
    published: PublishResult | null;
    policyRefusal: string | null;
} | null> {
    const { job } = ctx;
    const phases = await phasesOf(ctx);
    // A Stop, lost lease or Remove that landed while the gates checkpoint was written ends the attempt
    // here, before any early return below reports a verdict.
    if (await endIfDown(ctx, 'its publish')) return null;
    const ledger = ledgerOf({ ...outcome, published: null });
    const mode = publishModeOf(job, ledger);
    if (mode === null) return { published: null, policyRefusal: null };
    // The configured evidence is enforced HERE, whatever the agent chose to run: a refusal
    // pushes nothing, and an authorisation binds the push to the revision it assessed. A
    // refused draft is no refusal of its own: the services fault already fails the verdict.
    const decision = evidenceDecision(job.policy, gatesEvidenceOf(outcome.evidence), job.review);
    if (!decision.ok) {
        return { published: null, policyRefusal: mode === 'draft' ? null : decision.reason };
    }
    const published = await withLifecycleSpan('publish', attemptAttributes(ctx), () =>
        publishPhase(ctx, phases, publishOptionsOf(mode, decision.revision), decision.revision)
    );
    if (published === STOOD_DOWN) return null;
    return { published, policyRefusal: null };
}
