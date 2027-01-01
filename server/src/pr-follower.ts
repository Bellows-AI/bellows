import { READ_BINDING, sameRepo } from '@factory-ai/core/pr';
import type { PrFacts } from '@factory-ai/core/pr';
import type { Sql } from 'postgres';
import {
    createReadPause,
    MAX_ROUNDS_PER_TICK,
    observedMergeId,
    OBSERVER_CONCURRENCY,
    readFacts,
    type PrReader,
    type ReadPause,
} from './pr-reader.js';
import {
    claimDue,
    withFollowClaim,
    PR_FOLLOW_INTERVAL_MS,
    type PrFollowClaim,
    type PrFollowResult,
} from './db/pr-follow-store.js';
import { logger } from './log.js';

/**
 * The PR follower (docs/pr-follower.md): the periodic PR read behind the merged-PR close of a
 * thread, for a webhook that never arrived. It reads through `pr-reader.ts`'s reader, backoff and
 * rate-limit pause and applies exactly what the webhook would have, idempotently: the webhook stays
 * the fast path, and a pass after it changes nothing. A failed read changes nothing and is retried
 * on the backoff.
 */

export interface PrFollowerDeps {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    /** Absent offline: nothing is followed. */
    reader?: PrReader | undefined;
    /** Records a merge GitHub reports: the job store's `closeMergedPr`. */
    recordMerge: (repo: string, prNumber: number, deliveryId: string, mergedAt: Date | undefined) => Promise<unknown>;
    now?: (() => Date) | undefined;
    concurrency?: number | undefined;
    /** How far a newly followed PR's first read is spread; the follow interval when absent. */
    spreadMs?: number | undefined;
    /** The org's rate-limit pause. */
    pause?: ReadPause | undefined;
}

export interface PrFollower {
    /** Reads every due PR once; resolves to how many reads were committed. */
    observeDue(): Promise<number>;
}

/** A provider timestamp as a date, or undefined when absent or unparseable: never acted on unconfirmed. */
const validDate = (value: string | null): Date | undefined => {
    if (value === null) return undefined;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
};

export function createPrFollower(deps: PrFollowerDeps): PrFollower {
    const { sql, orgId, ready, reader, recordMerge, now } = deps;
    const concurrency = deps.concurrency ?? OBSERVER_CONCURRENCY;
    const spreadMs = deps.spreadMs ?? PR_FOLLOW_INTERVAL_MS;
    const store = { sql, orgId, now };
    const pause = deps.pause ?? createReadPause(now);

    /**
     * What the webhook would have done for the PR as GitHub reports it now: a merge is recorded (the
     * job store opens its own transaction; it is idempotent and a merge is never undone), a close is
     * read less often, anything else is just seen.
     */
    const apply = async (facts: PrFacts): Promise<PrFollowResult> => {
        if (facts.merged) {
            const mergedAt = validDate(facts.mergedAt);
            await recordMerge(facts.repo, facts.number, observedMergeId(facts), mergedAt);
            return { kind: 'seen', closed: true };
        }
        if (facts.state === 'closed') return { kind: 'seen', closed: true };
        return { kind: 'seen', closed: false };
    };

    const followOne = async (claim: PrFollowClaim): Promise<boolean> => {
        const read = await readFacts(reader!, claim.repo, claim.prNumber);
        pause.note(read);
        return withFollowClaim(store, claim, async (): Promise<PrFollowResult> => {
            if (read.kind === 'error') return { kind: 'failed', error: read.error, retryAfterMs: read.retryAfterMs };
            // Facts about another PR are never applied to this one.
            if (!sameRepo(read.facts.repo, claim.repo) || read.facts.number !== claim.prNumber) {
                return { kind: 'failed', error: READ_BINDING, retryAfterMs: null };
            }
            return apply(read.facts);
        });
    };

    return {
        async observeDue() {
            if (ready) await ready;
            if (!reader) return 0;
            let committed = 0;
            for (let round = 0; round < MAX_ROUNDS_PER_TICK && pause.open(); round += 1) {
                const claims = await claimDue(store, concurrency, spreadMs);
                if (claims.length === 0) break;
                const outcomes = await Promise.all(
                    claims.map((claim) =>
                        followOne(claim).catch((e: Error) => {
                            // The lease expires on its own and the PR is read again; nothing is lost.
                            logger('pr-follow').error(
                                { prNumber: claim.prNumber, err: e },
                                'following a pull request failed'
                            );
                            return false;
                        })
                    )
                );
                committed += outcomes.filter(Boolean).length;
            }
            return committed;
        },
    };
}
