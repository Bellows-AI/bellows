import { askWithin, SOURCE_RECORD_DEADLINE_MS } from '../source-identity.js';
import { FAILED_FINGERPRINT, SOURCE_SCAN_DEADLINE_MS, type SourceChanged, sourceChangedOf } from '../source-scan.js';
import { describeError } from '../log.js';
import { raceStep } from './loop-race.js';
import type { AttemptCtx } from './loop-types.js';

/** The pause the supervisor gets to answer after the scan's own deadline, before the driver stops waiting for it. */
const SCAN_ANSWER_GRACE_MS = 10_000;

/** One scan of the source, bounded by its deadline and the stand-down; null is a scan that failed, hung or was cut off. */
async function scan(ctx: AttemptCtx): Promise<string | null> {
    const { rt, job, state } = ctx;
    const bound = AbortSignal.any([
        state.signal,
        AbortSignal.timeout(rt.sourceScanBoundMs ?? SOURCE_SCAN_DEADLINE_MS + SCAN_ANSWER_GRACE_MS),
    ]);
    const raced = await raceStep(
        bound,
        rt.runner.scanSource(job, bound).catch((e: unknown) => {
            rt.log(`job ${job.id}: the source could not be scanned: ${describeError(e)}`);
            return null;
        })
    );
    return raced?.value ?? null;
}

/**
 * The board's first digest of this run's source: the one it holds, or null when it could not be confirmed. The board
 * stores the first value it is given and answers the one it holds, so a later attempt compares with what the first one saw.
 */
async function heldFingerprint(ctx: AttemptCtx, value: string): Promise<string | null> {
    const { rt, job, state } = ctx;
    const answer = await askWithin(
        (asked) => rt.board.sourceFingerprint(job, value, asked),
        state.signal,
        SOURCE_RECORD_DEADLINE_MS
    ).catch(() => null);
    return answer?.state === 'stored' ? answer.fingerprint : null;
}

/**
 * Before the agent starts: the digest of the source, handed to the board and read back as the run's first (the first
 * attempt's, on a later one). A scan that failed is stored as `failed`. A taken-over run is already going and has no
 * "before" to measure: it only reads what the board holds, and stores `failed` where the first attempt stored nothing.
 */
export async function scanSourceBefore(ctx: AttemptCtx): Promise<void> {
    if (ctx.job.sourceVolume === undefined) return;
    const own = ctx.takeover ? null : await scan(ctx);
    ctx.sourceBefore = await heldFingerprint(ctx, own ?? FAILED_FINGERPRINT);
}

/**
 * After the run ended and before the gates: whether the files changed (`sourceChanged`). A run that is no subtask says
 * nothing; an ended run adopted without a supervisor, a scan that failed or hung, and a first value that failed or is
 * none are `unknown`: only a failed check is.
 */
export async function scanSourceAfter(ctx: AttemptCtx): Promise<void> {
    if (ctx.job.sourceVolume === undefined) return;
    const after = ctx.adopted ? null : await scan(ctx);
    const changed: SourceChanged = sourceChangedOf(ctx.sourceBefore ?? null, after);
    ctx.sourceChanged = changed;
}
