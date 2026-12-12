import {
    type CantRun,
    KEY_REJECTED_FALLBACK_MESSAGE,
    keyRejectedMessageOf,
    type ModelProvider,
    providerCantRunReason,
    type SubscriptionTokenPolicy,
} from '@factory-ai/core/contract';
import type { Sql } from 'postgres';

/** What a connection row says about whether it can run, and the live check's write of the key-rejected stamp. */

/**
 * The stamp a live check proved (`ProviderConnectionStore.setKeyRejection`); false when the row or its key version is
 * gone. A pass (null message) lifts a used-up budget too; a refusal leaves it.
 */
export async function writeKeyRejection(
    { sql, orgId, gate }: { sql: Sql; orgId: string; gate: () => Promise<void> },
    { id, version, message }: { id: string; version: string; message: string | null }
): Promise<boolean> {
    await gate();
    const rows = await sql<{ id: string }[]>`
        update provider_connection set
            key_rejected_at = ${message === null ? null : sql`coalesce(key_rejected_at, now())`},
            key_rejected_message = ${message === null ? null : keyRejectedMessageOf(message)},
            budget_exhausted_at = ${message === null ? null : sql`budget_exhausted_at`},
            budget_exhausted_message = ${message === null ? null : sql`budget_exhausted_message`}
        where org_id = ${orgId} and id = ${id} and secret_version = ${version}
        returning id
    `;
    return rows.length > 0;
}

/** The columns the cant-run rule reads. */
interface CantRunRow {
    provider: ModelProvider;
    deactivated_at?: Date | null;
    key_rejected_at?: Date | null;
    key_rejected_message?: string | null;
    budget_exhausted_at?: Date | null;
    budget_exhausted_message?: string | null;
}

const BUDGET_EXHAUSTED_FALLBACK_MESSAGE = 'The provider reports the budget is used up.';

export const cantRunOf = (row: CantRunRow, policy: SubscriptionTokenPolicy, orgId: string): CantRun | null => {
    const reason = providerCantRunReason(
        {
            deactivatedAt: row.deactivated_at ?? null,
            provider: row.provider,
            keyRejectedAt: row.key_rejected_at ?? null,
            budgetExhaustedAt: row.budget_exhausted_at ?? null,
        },
        policy,
        orgId
    );
    if (reason === null) return null;
    if (reason === 'key_rejected' && row.key_rejected_at) {
        return {
            reason,
            rejectedAt: new Date(row.key_rejected_at).toISOString(),
            message: row.key_rejected_message ?? KEY_REJECTED_FALLBACK_MESSAGE,
        };
    }
    if (reason === 'budget_exhausted' && row.budget_exhausted_at) {
        return {
            reason,
            rejectedAt: new Date(row.budget_exhausted_at).toISOString(),
            message: row.budget_exhausted_message ?? BUDGET_EXHAUSTED_FALLBACK_MESSAGE,
        };
    }
    return { reason };
};
