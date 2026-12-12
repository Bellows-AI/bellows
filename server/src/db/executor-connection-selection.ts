import type { TransactionSql } from 'postgres';
import type { StoredCredential } from './executor-credentials.js';
import {
    type ConnectionRefusalReason,
    connectionModelRefusal,
    connectionSelectionRefusal,
    cantRunUnder,
    ERROR_CODES,
    type ExecutorType,
    type ModelProvider,
    PROVIDER_CANT_RUN_MESSAGE,
    type ProviderCantRunReason,
} from '@factory-ai/core/contract';

/**
 * A write selecting a provider connection the profile may not use: another member's or a missing one (`missing`), a
 * personal one on an organization profile (`scope`), a provider that cannot run the executor type (`incompatible`)
 * or a model known to belong to another provider (`model`). The routes map it to a 409.
 */
export class ExecutorConnectionRefusedError extends Error {
    constructor(
        readonly reason: ConnectionRefusalReason | 'unavailable',
        message: string
    ) {
        super(message);
        this.name = 'ExecutorConnectionRefusedError';
    }

    /** The error code a route answers: a provider that cannot run is its own code, the rest are selection refusals. */
    get code(): typeof ERROR_CODES.PROVIDER_UNAVAILABLE | typeof ERROR_CODES.PROVIDER_CONNECTION_REFUSED {
        return this.reason === 'unavailable'
            ? ERROR_CODES.PROVIDER_UNAVAILABLE
            : ERROR_CODES.PROVIDER_CONNECTION_REFUSED;
    }
}

/**
 * The write is refused because the connection cannot run a task (deactivated, or the deployment refuses its provider):
 * the same rule move-and-remove applies to its target. `reason` is the provider reason a client shows.
 */
export class ExecutorProviderUnavailableError extends ExecutorConnectionRefusedError {
    constructor(readonly cantRun: ProviderCantRunReason) {
        super('unavailable', PROVIDER_CANT_RUN_MESSAGE[cantRun]);
        this.name = 'ExecutorProviderUnavailableError';
    }
}

/** Why the connection cannot run a task, or null when it can or does not exist (the selection rule judges that). */
export async function connectionCantRun(
    tx: TransactionSql,
    scope: { orgId: string; subscriptionAllowed: boolean },
    connectionId: string
): Promise<ProviderCantRunReason | null> {
    const [row] = await tx<
        {
            provider: ModelProvider;
            deactivated_at: Date | null;
            key_rejected_at: Date | null;
            budget_exhausted_at: Date | null;
        }[]
    >`
        select provider, deactivated_at, key_rejected_at, budget_exhausted_at from provider_connection
        where org_id = ${scope.orgId} and id = ${connectionId}
        for share
    `;
    return row
        ? cantRunUnder(
              {
                  deactivatedAt: row.deactivated_at,
                  provider: row.provider,
                  keyRejectedAt: row.key_rejected_at,
                  budgetExhaustedAt: row.budget_exhausted_at,
              },
              scope.subscriptionAllowed
          )
        : null;
}

/**
 * A new, moved or default-selected executor must not land on a connection that cannot run. An executor already on one
 * keeps its other edits: only a CHANGED connection (`previousConnectionId` differs) is judged, unless `always` (a
 * default selection, which is judged whatever changed). A missing connection is the selection rule's refusal, not
 * this one.
 */
export async function assertConnectionAvailable(
    tx: TransactionSql,
    scope: { orgId: string; subscriptionAllowed: boolean },
    selection: { connectionId: string | null; previousConnectionId?: string | null; always?: boolean }
): Promise<void> {
    const { connectionId, previousConnectionId = null, always = false } = selection;
    if (connectionId === null || (!always && connectionId === previousConnectionId)) return;
    const cantRun = await connectionCantRun(tx, scope, connectionId);
    if (cantRun !== null) throw new ExecutorProviderUnavailableError(cantRun);
}

/** What a write or a resume without a connection is refused with: every executor selects one. */
export const MISSING_CONNECTION_MESSAGE = 'An executor needs a provider connection: select one first.';

/** What a suspend, resume or edit of a row the provider migration has not reached yet is refused with. */
export const MIGRATION_PENDING_MESSAGE =
    'This executor is still being migrated to a provider connection; try again shortly, or select a connection.';

export const selectedOf = (id: string | null): { providerConnectionId?: string } =>
    id === null ? {} : { providerConnectionId: id };

/**
 * The shared selection rule, run inside the write's transaction: an executor selects a connection (a null one is
 * refused: only a migration-suspended row has none, and it names one before any edit), which must be visible to the profile's
 * owner (`owner` null: the organization), its provider must run the executor type, and a connection that CHANGED
 * must not carry a model known to belong to another provider. The row is read `for share`, so a concurrent deletion
 * waits for this transaction — with the foreign key, no write can leave a reference dangling.
 */
export async function assertConnectionSelection(
    tx: TransactionSql,
    orgId: string,
    selection: {
        owner: string | null;
        connectionId: string | null;
        type: string;
        model: unknown;
        previousConnectionId: string | null;
    }
): Promise<void> {
    const { owner, connectionId, type, model, previousConnectionId } = selection;
    if (connectionId === null) throw new ExecutorConnectionRefusedError('missing', MISSING_CONNECTION_MESSAGE);
    const [row] = await tx<{ provider: ModelProvider; user_id: string | null }[]>`
        select provider, user_id from provider_connection
        where org_id = ${orgId} and id = ${connectionId}
        for share
    `;
    const agentType = type as ExecutorType;
    const refusal =
        connectionSelectionRefusal({
            connection: row
                ? { provider: row.provider, scope: row.user_id === null ? 'org' : 'personal', ownerId: row.user_id }
                : null,
            owner,
            agentType,
        }) ??
        (row && connectionId !== previousConnectionId ? connectionModelRefusal(row.provider, agentType, model) : null);
    if (refusal) throw new ExecutorConnectionRefusedError(refusal.reason, refusal.message);
}

/**
 * A scope transfer is a selection write: the row's connection must be visible to its NEW owner, so a promotion
 * cannot carry a personal connection into the organization. The model is unchanged, so it is not re-judged.
 */
export async function assertMovedSelection(
    tx: TransactionSql,
    orgId: string,
    { id, from, to }: { id: string; from: string | null; to: string | null }
): Promise<void> {
    const [row] = await tx<{ type: string; provider_connection_id: string | null }[]>`
        select type, provider_connection_id from executor_profile
        where org_id = ${orgId} and id = ${id} and user_id is not distinct from ${from}
        for update
    `;
    if (!row) return;
    await assertConnectionSelection(tx, orgId, {
        owner: to,
        connectionId: row.provider_connection_id,
        type: row.type,
        model: undefined,
        previousConnectionId: row.provider_connection_id,
    });
}

export const modelOf = (config: unknown): unknown =>
    typeof config === 'object' && config !== null ? (config as { model?: unknown }).model : undefined;

/**
 * `updateOrg`'s locked read: the org row's stored credentials and the connection it will hold after the patch (an
 * omitted field keeps the row's), the effective selection judged whatever field changed — a type change alone can
 * break the provider pair. Null when no such org row.
 */
export async function lockOrgRowForUpdate(
    tx: TransactionSql,
    orgId: string,
    {
        id,
        patch,
        subscriptionAllowed,
    }: {
        id: string;
        patch: { type?: string; config?: Record<string, unknown>; providerConnectionId?: string };
        subscriptionAllowed: boolean;
    }
): Promise<{ secret_refs: StoredCredential[]; connectionId: string | null } | null> {
    const [previous] = await tx<
        {
            type: string;
            config: Record<string, unknown>;
            secret_refs: StoredCredential[];
            provider_connection_id: string | null;
            pending: boolean;
        }[]
    >`
        select type, config, secret_refs, provider_connection_id, provider_migration_pending as pending
        from executor_profile
        where org_id = ${orgId} and id = ${id} and user_id is null
        for update
    `;
    if (!previous) return null;
    const connectionId = patch.providerConnectionId ?? previous.provider_connection_id;
    if (connectionId === null && previous.pending) {
        throw new ExecutorConnectionRefusedError('missing', MIGRATION_PENDING_MESSAGE);
    }
    await assertConnectionSelection(tx, orgId, {
        owner: null,
        connectionId,
        type: patch.type ?? previous.type,
        model: modelOf(patch.config ?? previous.config),
        previousConnectionId: previous.provider_connection_id,
    });
    await assertConnectionAvailable(
        tx,
        { orgId, subscriptionAllowed },
        { connectionId, previousConnectionId: previous.provider_connection_id }
    );
    return { secret_refs: previous.secret_refs, connectionId };
}
