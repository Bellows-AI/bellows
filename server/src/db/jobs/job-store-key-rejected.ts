import { keyRejectedMessageOf } from '@factory-ai/core/contract';
import type { TransactionSql } from 'postgres';

/**
 * What a hand-back for a refused key may do (docs/workspace.md): `attributed` when the claim recorded exactly one
 * connection's key as the one the agent used (`recordKeySource`) — only then is the hand-back budget-free and held by the
 * queue; `connectionId` is set when that connection still holds that key version, the only case it is marked. A claim
 * that recorded none (a pasted or referenced key, an env value) is no evidence about any connection: it records as an
 * ordinary release and marks nothing. The connection row is locked `for no key update`, so concurrent hand-backs on one
 * connection queue up behind the first instead of deadlocking on a share lock they both upgrade.
 */
export async function keyRejectionTarget(
    tx: TransactionSql,
    {
        orgId,
        jobId,
        release,
        rejection,
    }: { orgId: string; jobId: string; release: boolean; rejection?: { message: string } | undefined }
): Promise<{ attributed: boolean; connectionId: string | null }> {
    const none = { attributed: false, connectionId: null };
    if (!release || !rejection) return none;
    const [claimed] = await tx<{ id: string | null; version: string | null }[]>`
        select provider_key_connection_id as id, provider_key_version as version
        from job where org_id = ${orgId} and id = ${jobId}
    `;
    if (!claimed?.id || !claimed.version) return none;
    const [held] = await tx<{ id: string }[]>`
        select id from provider_connection
        where org_id = ${orgId} and id = ${claimed.id} and secret_version = ${claimed.version}
        for no key update
    `;
    return { attributed: true, connectionId: held?.id ?? null };
}

/** Stamps the connection the hand-back named: the first stamp's time is kept, the message is the latest refusal's. */
export async function markKeyRejected(
    tx: TransactionSql,
    {
        orgId,
        connectionId,
        rejection,
    }: { orgId: string; connectionId: string | null; rejection?: { message: string } | undefined }
): Promise<void> {
    if (connectionId === null || !rejection) return;
    await tx`
        update provider_connection set
            key_rejected_at = coalesce(key_rejected_at, now()),
            key_rejected_message = ${keyRejectedMessageOf(rejection.message)}
        where org_id = ${orgId} and id = ${connectionId}
    `;
}

/** Stamps the connection the hand-back named out of budget: the first stamp's time is kept, the message is the latest refusal's. */
export async function markBudgetExhausted(
    tx: TransactionSql,
    {
        orgId,
        connectionId,
        exhaustion,
    }: { orgId: string; connectionId: string | null; exhaustion?: { message: string } | undefined }
): Promise<void> {
    if (connectionId === null || !exhaustion) return;
    await tx`
        update provider_connection set
            budget_exhausted_at = coalesce(budget_exhausted_at, now()),
            budget_exhausted_message = ${keyRejectedMessageOf(exhaustion.message)}
        where org_id = ${orgId} and id = ${connectionId}
    `;
}
