import { isDeepStrictEqual } from 'node:util';
import { type AppliedFields, executorConfigRefusal, isModelProvider, ownExecutorKeys } from '@factory-ai/core/contract';
import type { Sql, TransactionSql } from 'postgres';

/**
 * A save stores only the executor's own keys (docs/env.md): what the provider connection generates at claim — its key
 * and its endpoint (`appliedExecutorConfig`) — is taken off the config, for the connection the executor now selects AND
 * the one it ran on, so a switch never freezes the old connection's slots. `model` stays in the config.
 *
 * The connections and rows an own config was computed from are a snapshot: the sealing of a save happens before its
 * transaction opens, so the write re-reads the snapshot inside the transaction (`assertSnapshotCurrent`) and a
 * save that raced a rename, an endpoint edit or another save of the row is recomputed (`retryingStale`).
 */

interface ConnectionRow {
    id: string;
    name: string;
    provider: string;
    base_url: string | null;
}

/** One entry of a save: the connection it selects, the stored row it replaces (if any), and the config sent. */
export interface OwnEntry {
    connectionId: string | null;
    previousRowId?: string | undefined;
    type: string;
    config: Record<string, unknown>;
}

/** What `ownConfigsFor` read: the connections it generated from and the connection each replaced row selected. */
export interface OwnSnapshot {
    connections: Record<string, string>;
    rows: Record<string, string | null>;
}

/** The snapshot no longer holds inside the write transaction: recompute and write again. */
export class OwnConfigStaleError extends Error {
    constructor() {
        super('the connection or executor changed while the save was prepared');
        this.name = 'OwnConfigStaleError';
    }
}

/** A config the member newly wrote holds what the claim would refuse (`executorConfigRefusal`): answered 400 with the reason. */
export class ExecutorConfigRefusedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ExecutorConfigRefusedError';
    }
}

/**
 * Judges only content the member newly wrote: an entry whose type and config equal its stored row is sent back
 * untouched and is never refused, so a row saved before these checks cannot block the whole-list save — the claim
 * still refuses it, naming the reason (`executorConfigRefusal`).
 */
export function assertNewConfigUsable(
    entry: { name: string; type: string; config: Record<string, unknown> },
    stored: { type: string; config: unknown } | undefined
): void {
    if (stored !== undefined && stored.type === entry.type && isDeepStrictEqual(stored.config, entry.config)) return;
    const reason = executorConfigRefusal(entry.type, entry.config);
    if (reason !== null) throw new ExecutorConfigRefusedError(`config for "${entry.name}": ${reason}`);
}

const MAX_STALE_ATTEMPTS = 3;

/** Runs a save whose own configs may go stale; a stale snapshot recomputes, a persistent one surfaces. */
export async function retryingStale<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await run();
        } catch (error) {
            if (!(error instanceof OwnConfigStaleError) || attempt >= MAX_STALE_ATTEMPTS) throw error;
        }
    }
}

const fingerprint = (row: ConnectionRow) => `${row.name}\u0000${row.provider}\u0000${row.base_url ?? ''}`;

const fieldsOf = (row: ConnectionRow | undefined, type: string, model: string | null): AppliedFields | null =>
    row === undefined || !isModelProvider(row.provider)
        ? null
        : { type, provider: row.provider, connectionName: row.name, baseUrl: row.base_url, model };

async function readConnections(db: Sql | TransactionSql, orgId: string, ids: readonly string[]) {
    if (ids.length === 0) return new Map<string, ConnectionRow>();
    const rows = await (db as Sql)<ConnectionRow[]>`
        select id, name, provider, base_url from provider_connection
        where org_id = ${orgId} and id = any(${[...ids]}::uuid[])
    `;
    return new Map(rows.map((row) => [row.id, row]));
}

async function readRowConnections(db: Sql | TransactionSql, orgId: string, ids: readonly string[]) {
    if (ids.length === 0) return new Map<string, string | null>();
    const rows = await (db as Sql)<{ id: string; provider_connection_id: string | null }[]>`
        select id, provider_connection_id from executor_profile
        where org_id = ${orgId} and id = any(${[...ids]}::uuid[])
    `;
    return new Map(rows.map((row) => [row.id, row.provider_connection_id]));
}

/** `entries`' configs reduced to their own keys, with the snapshot they were reduced from. */
export async function ownConfigsFor(
    db: Sql | TransactionSql,
    orgId: string,
    entries: readonly OwnEntry[]
): Promise<{ configs: Record<string, unknown>[]; snapshot: OwnSnapshot }> {
    const rowIds = [...new Set(entries.flatMap((entry) => (entry.previousRowId ? [entry.previousRowId] : [])))];
    const rowConnections = await readRowConnections(db, orgId, rowIds);
    const wanted = entries.flatMap((entry) => [
        ...(entry.connectionId === null ? [] : [entry.connectionId]),
        ...(entry.previousRowId ? [rowConnections.get(entry.previousRowId) ?? null] : []),
    ]);
    const ids = [...new Set(wanted.filter((id): id is string => id !== null))];
    const connections = await readConnections(db, orgId, ids);
    const configs = entries.map((entry) => {
        const model = typeof entry.config.model === 'string' ? entry.config.model : null;
        const current = fieldsOf(
            entry.connectionId === null ? undefined : connections.get(entry.connectionId),
            entry.type,
            model
        );
        if (current === null) return entry.config;
        const previousId = entry.previousRowId ? (rowConnections.get(entry.previousRowId) ?? null) : null;
        const previous = fieldsOf(previousId === null ? undefined : connections.get(previousId), entry.type, model);
        const own = ownExecutorKeys(entry.config, current, ...(previous === null ? [] : [previous]));
        return { ...own, ...(model === null ? {} : { model }) };
    });
    return {
        configs,
        snapshot: {
            connections: Object.fromEntries([...connections].map(([id, row]) => [id, fingerprint(row)])),
            rows: Object.fromEntries(rowConnections),
        },
    };
}

/** Throws `OwnConfigStaleError` when a connection or replaced row differs from what `snapshot` read. */
export async function assertSnapshotCurrent(tx: TransactionSql, orgId: string, snapshot: OwnSnapshot): Promise<void> {
    const connections = await readConnections(tx, orgId, Object.keys(snapshot.connections));
    const rows = await readRowConnections(tx, orgId, Object.keys(snapshot.rows));
    for (const [id, expected] of Object.entries(snapshot.connections)) {
        const row = connections.get(id);
        if (row === undefined || fingerprint(row) !== expected) throw new OwnConfigStaleError();
    }
    for (const [id, expected] of Object.entries(snapshot.rows)) {
        if (rows.get(id) !== expected) throw new OwnConfigStaleError();
    }
}

/**
 * The config of a write already inside its transaction (the provider setup's executor rows): reduced to its own keys
 * for the connection it selects and the one the row ran on, read in the same transaction.
 */
export async function ownConfigIn(
    tx: TransactionSql,
    orgId: string,
    entry: OwnEntry
): Promise<Record<string, unknown>> {
    const { configs } = await ownConfigsFor(tx, orgId, [entry]);
    return configs[0]!;
}
