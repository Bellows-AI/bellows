import type { Sql, TransactionSql } from 'postgres';
import { expect } from 'vitest';

/** Held locks and the timing assertions that watch them, for the db suites. Each is the verbatim body the suites used to copy; a suite with a genuinely different shape keeps its own. */

/**
 * Holds a lock on `id` in another transaction until `release()` — the per-thread advisory lock
 * (claim, remove, reopen, done all take it) or the job row's own lock. `beforeCommit` runs inside
 * that transaction after the release, for a racing write that commits with the lock.
 */
export const holdLock = async (
    sql: Sql,
    lock: 'thread' | 'row',
    id: string,
    beforeCommit?: (tx: TransactionSql) => Promise<unknown>
): Promise<{ release: () => Promise<void> }> => {
    let lockTaken: (() => void) | null = null;
    const locked = new Promise<void>((resolve) => {
        lockTaken = resolve;
    });
    let release: (() => void) | null = null;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    const blocker = sql.begin(async (tx) => {
        if (lock === 'thread') await tx`select pg_advisory_xact_lock(hashtextextended(${id}::text, 0))`;
        else await tx`select id from job where id = ${id} for update`;
        lockTaken!();
        await held;
        await beforeCommit?.(tx);
    });
    blocker.catch(() => {});
    await locked;
    return {
        release: async () => {
            release!();
            await blocker;
        },
    };
};

/**
 * The inverse of `expectStillLocked`: the write must land while another claim is still preparing,
 * because nothing it waits on is held. Answers what the write answered.
 */
export const expectUnblocked = async <T>(pending: Promise<T>): Promise<T> => {
    const UNBLOCKED_TIMEOUT_MS = 2000;
    const blocked = Symbol('blocked');
    const outcome = await Promise.race([
        pending,
        new Promise<typeof blocked>((resolve) => setTimeout(() => resolve(blocked), UNBLOCKED_TIMEOUT_MS)),
    ]);
    expect(outcome).not.toBe(blocked);
    return outcome as T;
};

/**
 * The timer is the assertion device: the write must still be waiting when it fires, not deciding
 * against a snapshot taken before the lock was even taken.
 */
export const expectStillLocked = async (pending: Promise<unknown>): Promise<void> => {
    const STILL_LOCKED_TIMEOUT_MS = 450;
    const outcome = await Promise.race([
        pending,
        new Promise<string>((resolve) => setTimeout(() => resolve('still_locked'), STILL_LOCKED_TIMEOUT_MS)),
    ]);
    expect(outcome).toBe('still_locked');
};
