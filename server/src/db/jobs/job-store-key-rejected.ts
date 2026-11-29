import { keyRejectedMessageOf, ORG_SCOPE } from '@factory-ai/core';
import type { TransactionSql } from 'postgres';

/**
 * A run the provider refused its key for (docs/workspace.md): the connection its executor selects, when the board can
 * name it AND the key has not been replaced since the run began (a rotation bumps `updated_at`, and `started_at` is the
 * attempt's claim). A hand-back that cannot name one is no key-rejected hand-back — nothing would hold the task, so it
 * would be reclaimed at once and refused again for ever; it records as an ordinary interruption instead.
 */
export async function keyRejectionTarget(
    tx: TransactionSql,
    {
        orgId,
        jobId,
        release,
        rejection,
    }: { orgId: string; jobId: string; release: boolean; rejection?: { message: string } | undefined }
): Promise<string | null> {
    if (!release || !rejection) return null;
    const [row] = await tx<{ id: string }[]>`
        select c.id
        from job j
        join executor_profile p on p.org_id = j.org_id and p.name = j.executor
         and p.user_id is not distinct from (
             case when j.executor_scope = ${ORG_SCOPE} then null
                  else (select r.execution_user_id from job r where r.org_id = j.org_id and r.id = j.root_job_id)
             end)
        join provider_connection c on c.org_id = p.org_id and c.id = p.provider_connection_id
        where j.org_id = ${orgId} and j.id = ${jobId}
          and j.started_at is not null and c.updated_at <= j.started_at
        for share of c
    `;
    return row?.id ?? null;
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
    const { message } = rejection;
    await tx`
        update provider_connection set
            key_rejected_at = coalesce(key_rejected_at, now()),
            key_rejected_message = ${keyRejectedMessageOf(message)},
            updated_at = now()
        where org_id = ${orgId} and id = ${connectionId}
    `;
}
