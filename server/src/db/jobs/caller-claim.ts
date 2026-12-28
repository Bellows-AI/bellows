import { setTimeout } from 'node:timers/promises';
import type { TransactionSql } from 'postgres';

/** The claim a task caller's token was minted for. A person's call has none. */
export interface TaskClaim {
    jobId: string;
    claimSeq: number;
}

/** A task caller's write found its own claim not live. `retryable`: the claim is moving, or it or the target could not be read. */
export class CallerClaimError extends Error {
    constructor(
        readonly retryable: boolean,
        cause?: unknown
    ) {
        super(
            retryable
                ? 'This write could not be confirmed. Nothing was written. Retry shortly.'
                : 'This task was stopped, finished or taken over. Nothing was written.',
            cause === undefined ? undefined : { cause }
        );
        this.name = 'CallerClaimError';
    }
}

/**
 * Holds a task caller's own claim for the write that follows, as the transaction's FIRST statement; throws
 * `CallerClaimError` when it is not live. Nothing to do for a person (`claim` undefined). The rule is the one of
 * `attempt-of-gateway-token.ts`, asked again: that check ran when the request arrived.
 *
 * `for share` on the caller's row makes a stop, a settle and a takeover wait for this commit, or makes this see them.
 * It lets two calls of one task run together, and a settling child insert its wake (an FK's KEY SHARE on the parent).
 *
 * Lock order (`connection-bindings.ts` `lockRootRowsInTx`): a disconnect locks many roots by ascending id, so a write
 * on another thread takes the caller's row and that thread's root in the same order.
 * On its own thread the caller's row comes first, as in its own settle, which then takes the root.
 */
export async function holdCallerClaim(
    tx: TransactionSql,
    orgId: string,
    claim: TaskClaim | undefined,
    targetId?: string
): Promise<void> {
    if (claim === undefined) return;
    const row = await readHeld(tx, orgId, claim, targetId).catch((e: unknown) => {
        throw new CallerClaimError(true, e);
    });
    if (!row?.current) throw new CallerClaimError(false);
    if (!row.live) throw new CallerClaimError(true);
}

async function readHeld(tx: TransactionSql, orgId: string, claim: TaskClaim, targetId: string | undefined) {
    if (targetId !== undefined) {
        await tx`
            select id from job
            where org_id = ${orgId} and id < ${claim.jobId}
              and id = (select root_job_id from job where org_id = ${orgId} and id = ${targetId})
              and id <> (select root_job_id from job where org_id = ${orgId} and id = ${claim.jobId})
            for no key update
        `;
    }
    const held = await tx`select id from job where org_id = ${orgId} and id = ${claim.jobId} for share`;
    if (held.length === 0) return;
    // A statement of its own: the one that waited for the lock may answer what it computed before the wait. Not
    // now(), the transaction's start.
    const [row] = await tx<{ current: boolean; live: boolean }[]>`
        select claim_seq = ${claim.claimSeq} and status = 'running' and finished_at is null
                   and cancel_requested_at is null as current,
               coalesce(lease_expires_at > clock_timestamp(), false) as live
        from job where org_id = ${orgId} and id = ${claim.jobId}
    `;
    return row;
}

const LOCK_NOT_AVAILABLE = '55P03';
const TARGET_TRIES = 5;
const TARGET_RETRY_MS = 50;

/**
 * Runs a task caller's write on a RUNNING row. A settle holds that row and then waits for its root, which this
 * transaction may hold with the caller's: so `write` takes the row `nowait` when `held` is true, and a row in use
 * rolls everything back and is tried again. A person's write holds nothing else and waits.
 */
export async function onRunningTarget<T>(
    claim: TaskClaim | undefined,
    write: (held: boolean) => Promise<T>
): Promise<T> {
    if (claim === undefined) return write(false);
    for (let tries = 1; ; tries += 1) {
        try {
            return await write(true);
        } catch (e) {
            if ((e as { code?: unknown }).code !== LOCK_NOT_AVAILABLE) throw e;
            if (tries === TARGET_TRIES) throw new CallerClaimError(true, e);
        }
        await setTimeout(TARGET_RETRY_MS);
    }
}
