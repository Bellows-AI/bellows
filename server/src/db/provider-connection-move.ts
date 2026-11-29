import type { Sql, TransactionSql } from 'postgres';
import {
    connectionModelRefusal,
    type ConnectionSelectionRefusal,
    connectionSelectionRefusal,
    type ExecutorType,
    type ModelProvider,
    normalizeModelId,
    providerCantRunReason,
    type SelectedConnection,
    type SubscriptionTokenPolicy,
} from '@factory-ai/core/contract';
import { waitAdvisoryXactLock } from './pool.js';
import { retiredConnectionSecret } from './provider-connection-secrets.js';
import type { MoveAndRemoveInput, MoveAndRemoveResult, ReferencingExecutor } from './provider-connection-store.js';

/** Move and remove (docs/workspace.md): the executors selecting a connection move to another and the row is deleted. */

/** Where a move runs: the organization, its provider policy, and the scope lock the delete and the create share. */
export interface MoveScope {
    readonly orgId: string;
    readonly policy: SubscriptionTokenPolicy;
    readonly lockKey: string;
}

/** The connection columns a move reads: the target's provider and availability, the source's sealed secret. */
interface ConnectionRow {
    id: string;
    name: string;
    provider: ModelProvider;
    user_id: string | null;
    base_url: string | null;
    secret_ref: string;
    secret_version: string;
    deactivated_at: Date | null;
    key_rejected_at?: Date | null;
}

/** Whether a live model list holds the executor's stored model, as the board stores it for the agent. */
const listHolds = (models: readonly string[], provider: ModelProvider, type: ExecutorType, model: string): boolean =>
    models.some((listed) => listed === model || normalizeModelId(provider, type, listed) === model);

/** Deadlock and serialization failures: a race between two writers of the same rows, retried, never a verdict. */
const RACE_CODES = new Set(['40P01', '40001']);
const MOVE_ATTEMPTS = 3;

interface MovedRow {
    id: string;
    user_id: string | null;
    name: string;
    type: string;
    config: unknown;
}

/**
 * The move's one transaction. Under the source scope's lock the target and the source are locked, the referencing
 * executors re-read, each judged by the shared selection rule against the target as it is NOW, written, and the source
 * deleted; any refusal returns before a write, and a throw rolls back every one. A database race retries.
 */
export async function moveInTransaction(
    sql: Sql,
    where: MoveScope,
    input: MoveAndRemoveInput
): Promise<
    | {
          outcome: 'removed';
          moved: ReferencingExecutor[];
          otherMoved: boolean;
          retired: ReturnType<typeof retiredConnectionSecret>;
      }
    | Exclude<MoveAndRemoveResult, { outcome: 'removed' }>
> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await sql.begin((tx) => moveRows(tx, where, input));
        } catch (error) {
            if (attempt >= MOVE_ATTEMPTS || !RACE_CODES.has((error as { code?: string }).code ?? '')) throw error;
        }
    }
}

/** The model an executor stored, when it holds one. */
const storedModel = (config: unknown): string | null =>
    typeof config === 'object' && config !== null && typeof (config as { model?: unknown }).model === 'string'
        ? (config as { model: string }).model
        : null;

/**
 * One executor's move: the refusal, or the model it is reset to (null keeps it). An empty or unsupported `list` (null)
 * says nothing about models: they are kept, judged on their prefix alone.
 */
function planOne(
    row: MovedRow,
    target: { selected: SelectedConnection; list: readonly string[] | null }
): { refusal: ConnectionSelectionRefusal } | { reset: string | null } {
    const { selected, list } = target;
    const type = row.type as ExecutorType;
    const model = storedModel(row.config);
    const refusal =
        connectionSelectionRefusal({ connection: selected, owner: row.user_id, agentType: type }) ??
        (model !== null && list === null ? connectionModelRefusal(selected.provider, type, model) : null);
    if (refusal) return { refusal };
    const missing = model !== null && list !== null && !listHolds(list, selected.provider, type, model);
    return { reset: missing ? normalizeModelId(selected.provider, type, list![0]!) : null };
}

/** What the executors need to be written onto the target, or the first refusal (nothing is written then). */
function planMove(
    executors: readonly MovedRow[],
    target: ConnectionRow,
    models: MoveAndRemoveInput['models'],
    viewer: string
):
    | { writes: { row: MovedRow; reset: string | null }[] }
    | { refused: { executor: ReferencingExecutor | null; refusal: ConnectionSelectionRefusal } } {
    const selected: SelectedConnection = {
        provider: target.provider,
        scope: target.user_id === null ? 'org' : 'personal',
        ownerId: target.user_id,
    };
    const list = models.state === 'listed' && models.models.length > 0 ? models.models : null;
    const writes: { row: MovedRow; reset: string | null }[] = [];
    for (const row of executors) {
        const planned = planOne(row, { selected, list });
        if ('refusal' in planned) {
            const executor = { name: row.name, scope: row.user_id === null ? ('org' as const) : ('personal' as const) };
            const visible = row.user_id === null || row.user_id === viewer;
            return { refused: { executor: visible ? executor : null, refusal: planned.refusal } };
        }
        writes.push({ row, reset: planned.reset });
    }
    return { writes };
}

async function moveRows(
    tx: TransactionSql,
    { orgId, policy, lockKey }: MoveScope,
    { id, targetId, viewer, models, owner }: MoveAndRemoveInput
): Promise<
    | {
          outcome: 'removed';
          moved: ReferencingExecutor[];
          otherMoved: boolean;
          retired: ReturnType<typeof retiredConnectionSecret>;
      }
    | Exclude<MoveAndRemoveResult, { outcome: 'removed' }>
> {
    await waitAdvisoryXactLock(tx, lockKey);
    const [target] = await tx<ConnectionRow[]>`
        select id, name, provider, user_id, base_url, secret_ref, secret_version, deactivated_at, key_rejected_at
        from provider_connection
        where org_id = ${orgId} and id = ${targetId} and (user_id is null or user_id = ${viewer}::uuid)
        for share
    `;
    const [source] = await tx<ConnectionRow[]>`
        select id, name, provider, user_id, base_url, secret_ref, secret_version, deactivated_at, key_rejected_at
        from provider_connection
        where org_id = ${orgId} and id = ${id} and user_id is not distinct from ${owner}
        for update
    `;
    if (!source) return { outcome: 'source-missing' };
    if (!target) return { outcome: 'target-missing' };
    const unavailable = providerCantRunReason(
        {
            deactivatedAt: target.deactivated_at ?? null,
            provider: target.provider,
            keyRejectedAt: target.key_rejected_at ?? null,
        },
        policy,
        orgId
    );
    if (unavailable !== null) return { outcome: 'target-unavailable', reason: unavailable };

    const executors = await tx<MovedRow[]>`
        select id, user_id, name, type, config from executor_profile
        where org_id = ${orgId} and provider_connection_id = ${id}
        order by (user_id is not null), position, name
        for update
    `;
    const planned = planMove(executors, target, models, viewer);
    if ('refused' in planned) return { outcome: 'refused', ...planned.refused };
    for (const { row, reset } of planned.writes) {
        await tx`
            update executor_profile set
                provider_connection_id = ${target.id}
                ${reset === null ? tx`` : tx`, config = jsonb_set(config, '{model}', to_jsonb(${reset}::text))`},
                updated_at = now()
            where org_id = ${orgId} and id = ${row.id}
        `;
    }
    await tx`delete from provider_connection where org_id = ${orgId} and id = ${id}`;
    return {
        outcome: 'removed',
        moved: executors
            .filter((row) => row.user_id === null || row.user_id === viewer)
            .map((row) => ({ name: row.name, scope: row.user_id === null ? ('org' as const) : ('personal' as const) })),
        otherMoved: executors.some((row) => row.user_id !== null && row.user_id !== viewer),
        retired: retiredConnectionSecret(orgId, id, source.user_id, source),
    };
}
