import { type AppliedFields, isModelProvider, ownExecutorKeys } from '@factory-ai/core';
import type { Sql } from 'postgres';

/**
 * A save stores only the executor's own keys (docs/env.md): what the provider connection generates at claim — its key by
 * `{provider:NAME}` and its endpoint (`appliedExecutorConfig`) — is taken off the config, so an edit that read the
 * applied configuration never freezes a stale copy of it. `model` stays in the config.
 */

interface ConnectionRow {
    id: string;
    name: string;
    provider: string;
    base_url: string | null;
}

/** `configs` with each entry's generated key and endpoint removed; an entry naming no readable connection is kept as sent. */
export async function ownConfigsFor(
    sql: Sql,
    orgId: string,
    entries: readonly { connectionId: string | null; type: string; config: Record<string, unknown> }[]
): Promise<Record<string, unknown>[]> {
    const ids = [...new Set(entries.flatMap((entry) => (entry.connectionId === null ? [] : [entry.connectionId])))];
    const rows =
        ids.length === 0
            ? []
            : await sql<ConnectionRow[]>`
                  select id, name, provider, base_url from provider_connection
                  where org_id = ${orgId} and id = any(${ids}::uuid[])
              `;
    const byId = new Map(rows.map((row) => [row.id, row]));
    return entries.map(({ connectionId, type, config }) => {
        const row = connectionId === null ? undefined : byId.get(connectionId);
        if (row === undefined || !isModelProvider(row.provider)) return config;
        const model = typeof config.model === 'string' ? config.model : null;
        const fields: AppliedFields = {
            type,
            provider: row.provider,
            connectionName: row.name,
            baseUrl: row.base_url,
            model,
        };
        return { ...ownExecutorKeys(config, fields), ...(model === null ? {} : { model }) };
    });
}
