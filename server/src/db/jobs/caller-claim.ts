import { ORCHESTRATION_ANCESTOR_LIMIT } from '@factory-ai/core/contract';
import { setTimeout } from 'node:timers/promises';
import type { Sql, TransactionSql } from 'postgres';
import { archiveAsked, isBarred } from './task-archive-fence.js';
import { coveredRun } from './task-stop-fence.js';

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
 * Then every root above the caller's thread is held `for share nowait`, so a stop of any of them waits for this
 * commit, or is seen here: a caller whose run a stop above covers (`task_stop`, 200) writes nothing. A busy root
 * throws its raw `55P03` for the caller's retry loop (`retryOnBusy`); the transaction is rolled back with it, so
 * nothing waits on a root while holding the caller's row.
 */
export async function holdCallerClaim(tx: TransactionSql, orgId: string, claim: TaskClaim | undefined): Promise<void> {
    if (claim === undefined) return;
    const row = await readHeld(tx, orgId, claim).catch((e: unknown) => {
        throw new CallerClaimError(true, e);
    });
    if (!row?.current) throw new CallerClaimError(false);
    if (!row.live) throw new CallerClaimError(true);
    await refuseCovered(tx, orgId, claim.jobId);
}

/** The roots above the run's thread, nearest first, each held `for share nowait`. A missing link is not confirmed. */
export async function holdRootsAbove(tx: TransactionSql, orgId: string, runId: string): Promise<string[]> {
    // The caller's own root is read, not held: a settle of another run of the thread takes it for a moment.
    const [own] = await tx<{ link: string | null }[]>`
        select r.orchestrator_root_job_id as link
        from job c join job r on r.org_id = c.org_id and r.id = c.root_job_id
        where c.org_id = ${orgId} and c.id = ${runId}
    `.catch((e: unknown) => {
        throw new CallerClaimError(true, e);
    });
    if (own === undefined || own.link === undefined) throw new CallerClaimError(true);
    const above: string[] = [];
    let link = own.link;
    for (let walked = 0; link !== null; walked += 1) {
        // Only null ends the walk: a link that is not a string, or a chain too long, is not confirmed.
        if (typeof link !== 'string' || walked === ORCHESTRATION_ANCESTOR_LIMIT) throw new CallerClaimError(true);
        above.push(link);
        let rows: { orchestrator_root_job_id: string | null }[];
        try {
            rows = await tx<{ orchestrator_root_job_id: string | null }[]>`
                select orchestrator_root_job_id from job where org_id = ${orgId} and id = ${link} for share nowait
            `;
        } catch (e) {
            if (isBusy(e)) throw e;
            throw new CallerClaimError(true, e);
        }
        if (rows[0] === undefined) throw new CallerClaimError(true);
        link = rows[0].orchestrator_root_job_id;
    }
    return above;
}

/**
 * The one rule for a run the board derives from an earlier run on its own (a wake, a PR wait's continuation, a
 * workflow successor, a review): it inherits whether that run is covered by a stop above or has been asked to stop.
 * Asked in the transaction that inserts it: every root above is held `for share nowait` first, as `holdCallerClaim`
 * does, so a stop not yet committed makes this throw its raw `55P03` (retried later by the caller) and a committed
 * one is read. True: do not insert. A read that is not a boolean throws; it is never "not covered". Only a person's
 * follow-up, or a write by a caller that is not covered itself, starts something new.
 */
export async function derivedFromStopped(tx: TransactionSql, orgId: string, runId: string): Promise<boolean> {
    return (await derivedState(tx, orgId, runId)) !== 'free';
}

/**
 * `derivedFromStopped`, told apart: `covered` (a stop above covers the run: nothing derived from it may start, ever)
 * and `asked` (the run itself carries a stop request and has not ended, or an archive above is asked of its thread and
 * has not reached it: a derived run waits, it is not covered by anything). A wake keeps waiting on `asked` and is
 * dropped on `covered`; once the archive reaches the thread, the follow-up refuses and the wake is dropped as
 * archived. Every other caller refuses both.
 */
export async function derivedState(
    tx: TransactionSql,
    orgId: string,
    runId: string
): Promise<'covered' | 'asked' | 'free'> {
    await holdRootsAbove(tx, orgId, runId);
    const rows = await tx<{ covered: boolean; asked: boolean; root: string }[]>`
        select ${coveredRun(tx, 'c')} as covered, c.cancel_requested_at is not null as asked, c.root_job_id as root
        from job c where c.org_id = ${orgId} and c.id = ${runId}
    `.catch((e: unknown) => {
        throw new CallerClaimError(true, e);
    });
    const row = rows[0];
    if (typeof row?.covered !== 'boolean' || typeof row.asked !== 'boolean') throw new CallerClaimError(true);
    if (row.covered) return 'covered';
    if (row.asked) return 'asked';
    const archive = await archiveAsked(tx, orgId, row.root).catch((e: unknown) => {
        throw new CallerClaimError(true, e);
    });
    return archive === 'archive' ? 'asked' : 'free';
}

async function refuseCovered(tx: TransactionSql, orgId: string, runId: string): Promise<void> {
    await holdRootsAbove(tx, orgId, runId);
    const barred = await isBarred(tx, orgId, runId).catch((e: unknown) => {
        throw new CallerClaimError(true, e);
    });
    if (barred) throw new CallerClaimError(false);
}

async function readHeld(tx: TransactionSql, orgId: string, claim: TaskClaim) {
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

/**
 * The thread root of the task that asks: null for a person (`claim` undefined). A plain read, final because
 * `root_job_id` never changes. A claim whose root is not confirmed throws: null would mean "a person asked".
 */
export async function callerRootOf(
    tx: TransactionSql,
    orgId: string,
    claim: TaskClaim | undefined
): Promise<string | null> {
    if (claim === undefined) return null;
    const [row] = await tx<{ root_job_id: string }[]>`
        select root_job_id from job where org_id = ${orgId} and id = ${claim.jobId}
    `.catch((e: unknown) => {
        throw new CallerClaimError(true, e);
    });
    if (!row?.root_job_id) throw new CallerClaimError(true);
    return row.root_job_id;
}

const LOCK_NOT_AVAILABLE = '55P03';
const TARGET_TRIES = 5;
const TARGET_RETRY_MS = 50;
/** A person's stop waits about two seconds for a busy row before the retryable 503. */
export const PERSON_TRIES = 40;

/** Whether a thread has a pending wait: it is waiting, not finished. */
export async function hasPendingWait(tx: TransactionSql, orgId: string, rootId: string): Promise<boolean> {
    const [row] = await tx<{ waiting: boolean }[]>`
        select exists (
            select 1 from task_wait where org_id = ${orgId} and parent_root_job_id = ${rootId} and state = 'pending'
        ) as waiting
    `;
    if (typeof row?.waiting !== 'boolean') throw new Error('the pending wait read returned no answer');
    return row.waiting;
}

/**
 * Whether a verdict's workflow walk ends here: the thread is archived, which stopped what it could and must not
 * surface in an active bucket by queueing a successor, or the run is covered by a stop above or was asked to stop, and
 * a successor would derive from it (`derivedFromStopped`: a stop not yet committed is a busy root above and the
 * verdict's transaction rolls back whole), or the thread has a pending wait for tasks it started: that run ended to
 * wait, not because the work is done, and the next step comes from the continuation's verdict (an off-graph run, as
 * after a person's follow-up). Read under the thread's lock; a wait read that fails throws and rolls the verdict back.
 */
export async function threadRests(
    tx: TransactionSql,
    run: { orgId: string; rootJobId: string; completedId: string }
): Promise<boolean> {
    const { orgId, rootJobId, completedId } = run;
    const [archived] = await tx`
        select 1 from job where org_id = ${orgId} and root_job_id = ${rootJobId} and archived_at is not null limit 1
    `;
    return (
        archived !== undefined ||
        (await derivedFromStopped(tx, orgId, completedId)) ||
        (await hasPendingWait(tx, orgId, rootJobId))
    );
}

/** A busy row (`55P03`): the insert of a derived run waits for the next pass, never reads it as "not covered". */
export const isBusy = (e: unknown): boolean => (e as { code?: unknown }).code === LOCK_NOT_AVAILABLE;

/**
 * `sql.begin`, run again while a row it needs `nowait` is busy (`retryOnBusy`). A try rolled back on a busy row keeps
 * nothing: state the work collects outside the transaction (an outcome tally, ids, notices) is built inside it and
 * returned, so only the try that committed is reported.
 */
export function beginRetrying<T>(sql: Sql, work: (tx: TransactionSql) => Promise<T>): Promise<T> {
    return retryOnBusy(() => sql.begin(work) as Promise<T>);
}

/** A `catch` handler for a write that waits for the next pass when a root is busy: null, never an answer; any other failure is thrown. */
export function nullOnBusy(e: unknown): null {
    if (isBusy(e)) return null;
    throw e;
}

/**
 * Runs `attempt` again while it fails with a busy row (`55P03`), `tries` times at most, then throws the retryable
 * `CallerClaimError`. Any other failure is thrown as it is. The one retry loop of every write that takes `nowait` locks.
 */
export async function retryOnBusy<T>(attempt: () => Promise<T>, tries: number = TARGET_TRIES): Promise<T> {
    for (let tried = 1; ; tried += 1) {
        try {
            return await attempt();
        } catch (e) {
            if (!isBusy(e)) throw e;
            if (tried >= tries) throw new CallerClaimError(true, e);
        }
        await setTimeout(TARGET_RETRY_MS);
    }
}

/**
 * A task caller's write on an existing task, in one transaction: its own claim, then the target's root and row, then
 * `write`. It waits for its own row alone, holding nothing; the target is taken `nowait`, and one in use rolls
 * everything back and is tried again. So no order of these locks can deadlock with a settle (its row, then its root) or
 * a disconnect (many roots, ascending). A person's write goes straight to `write`, unless `holdTarget`: then the root
 * is waited for and the row taken `nowait`, the same order, retried for about two seconds.
 */
export async function onTarget<T>(
    sql: Sql,
    target: { orgId: string; id: string; claim: TaskClaim | undefined; holdTarget?: boolean },
    write: (tx: TransactionSql) => Promise<T>
): Promise<T> {
    const { orgId, id, claim, holdTarget } = target;
    if (claim === undefined && holdTarget !== true) return sql.begin(write) as Promise<T>;
    const tries = claim === undefined ? PERSON_TRIES : TARGET_TRIES;
    return retryOnBusy(
        () =>
            sql.begin(async (tx) => {
                await holdCallerClaim(tx, orgId, claim);
                if (claim === undefined) {
                    await tx`
                        select id from job
                        where org_id = ${orgId}
                          and id = (select root_job_id from job where org_id = ${orgId} and id = ${id})
                        for no key update
                    `;
                } else {
                    await tx`
                        select id from job
                        where org_id = ${orgId}
                          and id = (select root_job_id from job where org_id = ${orgId} and id = ${id})
                        for no key update nowait
                    `;
                }
                await tx`select id from job where org_id = ${orgId} and id = ${id} for update nowait`;
                return write(tx);
            }) as Promise<T>,
        tries
    );
}
