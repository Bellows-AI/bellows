import { createHash } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { canonical } from './job-store-idempotency.js';
import { exists } from './job-store-rows.js';

/**
 * Durable settle receipts (`072_job_settle_receipts.sql`): an attempt's conclusion
 * records the answer it gave, keyed by its lease token, in the settle's own transaction. A settle
 * whose lease-guarded update missed asks `missedSettle` before answering `lost`: the identical request
 * replays the stored answer, a different one under a concluded lease is still refused.
 */

export type SettleOperation = 'complete' | 'suspend' | 'interrupt';

export function fingerprintOf(input: unknown): string {
    return createHash('sha256').update(canonical(input)).digest('hex');
}

/**
 * A verdict's identity, without its `answer`: a verdict staged by a board that did not know the field keeps its
 * identity on one that does, and the other way round, so an upgrade or a rollback never refuses a staged verdict.
 */
export function verdictFingerprintOf(result: object): string {
    const { answer: _answer, ...rest } = result as { answer?: unknown };
    return fingerprintOf(rest);
}

/** One attempt's conclusion: the attempt (its lease token), the settle, and the request's fingerprint. */
export interface SettleKey {
    orgId: string;
    jobId: string;
    leaseToken: string;
    operation: SettleOperation;
    fingerprint: string;
}

/** The key a `complete` settles under: the attempt's lease and the verdict's identity. */
export const completeKeyOf = (orgId: string, jobId: string, leaseToken: string, result: object): SettleKey => ({
    orgId,
    jobId,
    leaseToken,
    operation: 'complete',
    fingerprint: verdictFingerprintOf(result),
});

export async function recordReceipt(tx: TransactionSql, key: SettleKey, result: object): Promise<void> {
    await tx`
        insert into job_settle_receipt (org_id, job_id, lease_token, operation, fingerprint, result)
        values (${key.orgId}, ${key.jobId}, ${key.leaseToken}, ${key.operation}, ${key.fingerprint},
                ${tx.json(result as never)})
        on conflict do nothing
    `;
}

/**
 * The stored answer when this attempt was concluded by the identical request; `lost` when it was
 * concluded by a different one; null when no conclusion was recorded under the token.
 */
export async function settleReplayOf<T>(
    sql: Sql | TransactionSql,
    key: SettleKey
): Promise<T | { result: 'lost' } | null> {
    const [receipt] = await sql<{ operation: string; fingerprint: string; result: T }[]>`
        select operation, fingerprint, result from job_settle_receipt
        where org_id = ${key.orgId} and job_id = ${key.jobId} and lease_token = ${key.leaseToken}
    `;
    if (!receipt) return null;
    return receipt.operation === key.operation && receipt.fingerprint === key.fingerprint
        ? receipt.result
        : { result: 'lost' };
}

/**
 * A lease-guarded settle that missed: the identical request replayed under a concluded lease
 * answers its receipt; anything else is a lost lease, or a job that is gone.
 */
export async function missedSettle<T>(
    tx: TransactionSql,
    key: SettleKey
): Promise<T | { result: 'lost' } | { result: 'missing' }> {
    const replayed = await settleReplayOf<T>(tx, key);
    if (replayed) return replayed;
    return (await exists(tx, key.orgId, key.jobId)) ? { result: 'lost' } : { result: 'missing' };
}
