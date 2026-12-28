import { nextObservationDelayMs, READ_RATE_LIMITED, READ_TRANSPORT } from '@factory-ai/core/pr';
import type { PrFacts, ReadErrorKind } from '@factory-ai/core/pr';
import { GitHubReadError } from './github/pr-read.js';
import { startIntervalLoop } from './interval-loop.js';

/**
 * What the PR follower reads GitHub through (docs/workflows.md): one provider read as a result, the
 * installation's shared rate-limit pause, and the follower's tick. Webhooks only drive the fast
 * path; the follower is the backstop, so a missed delivery or a second replica converges on the
 * same rows.
 */

/** How often the loop looks for a due row; each row's own `next_refresh_at` sets how often a PR is read. */
export const PR_FOLLOW_TICK_MS = 5000;
/** Provider calls in flight at once, per organization. */
export const OBSERVER_CONCURRENCY = 4;
/** Rounds of claims one tick may work through, so a large backlog cannot starve the next tick. */
export const MAX_ROUNDS_PER_TICK = 50;

export interface PrReader {
    readPullRequest(repo: string, number: number): Promise<PrFacts>;
}

export type PrReadResult =
    | { kind: 'facts'; facts: PrFacts }
    | { kind: 'error'; error: ReadErrorKind; detail: string; retryAfterMs: number | null };

/** `pr_merge.delivery_id` is bounded to 64 characters (048). */
const DELIVERY_ID_LIMIT = 64;

/** The `pr_merge.delivery_id` of a merge the board saw itself; GitHub's own deliveries are GUIDs. */
export const observedMergeId = (facts: PrFacts): string =>
    `observed:${facts.mergeCommitSha ?? facts.number}`.slice(0, DELIVERY_ID_LIMIT);

const failure = (error: GitHubReadError): PrReadResult => ({
    kind: 'error',
    error: error.kind,
    detail: error.message,
    retryAfterMs: error.retryAfterMs,
});

/**
 * One provider read as a result: the facts, or the kind of failure. A non-provider error is a
 * transport failure, so no read ever escapes as an answer.
 */
export async function readFacts(reader: PrReader, repo: string, number: number): Promise<PrReadResult> {
    try {
        return { kind: 'facts', facts: await reader.readPullRequest(repo, number) };
    } catch (e) {
        if (e instanceof GitHubReadError) return failure(e);
        return failure(new GitHubReadError((e as Error).message, READ_TRANSPORT));
    }
}

/** Installation-level throttling: a rate limit pauses every read of the org, not one PR's. */
export interface ReadPause {
    /** Whether reads may go out now. */
    open(): boolean;
    /** Learns from a result: a rate-limited read pauses for the provider's Retry-After (or the backoff). */
    note(result: PrReadResult): void;
}

export function createReadPause(now?: (() => Date) | undefined): ReadPause {
    const clock = (): Date => (now ? now() : new Date());
    let pausedUntil = 0;
    return {
        open: () => clock().getTime() >= pausedUntil,
        note(result) {
            if (result.kind !== 'error' || result.error !== READ_RATE_LIMITED) return;
            const pause = nextObservationDelayMs({ ok: false, failures: 1, retryAfterMs: result.retryAfterMs });
            pausedUntil = Math.max(pausedUntil, clock().getTime() + pause);
        },
    };
}

/** The PR follower's cadence: one pass over every org's single-task PRs now and then on an interval. */
export function startPrFollower(
    orgs: { followPrs(): Promise<void> },
    intervalMs = PR_FOLLOW_TICK_MS
): () => Promise<void> {
    return startIntervalLoop('pr-follow', () => orgs.followPrs(), intervalMs);
}
