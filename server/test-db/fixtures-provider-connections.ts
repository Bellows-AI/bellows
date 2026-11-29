import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { createProviderConnectionStore } from '../src/db/provider-connection-store.js';
import { testSecretStore } from './env-secrets-harness.js';

/** Provider connections as an executor selects them, sealed in the real test secret store. */

/** The key `testConnection` seals unless a test names its own. */
export const TEST_CONNECTION_KEY = 'sk-ant-test-fixture';

/**
 * A provider connection for an executor to select — every executor has one (docs/workspace.md) — its key sealed in the
 * real test secret store. `owner` null is the organization's connection, a member id that member's own; the name is
 * unique so a suite may make several. Answers the connection id.
 */
export async function testConnection(
    sql: Sql,
    orgId: string,
    over: { owner?: string | null; provider?: 'anthropic' | 'openrouter' | 'openai'; key?: string; name?: string } = {}
): Promise<string> {
    const store = createProviderConnectionStore({
        sql,
        orgId,
        secrets: testSecretStore(sql),
        secretLog: () => {},
    });
    const owner = over.owner ?? null;
    const made = await store.create({
        scope: owner === null ? 'org' : 'personal',
        userId: owner,
        provider: over.provider ?? 'anthropic',
        name: over.name ?? `Test ${randomUUID().slice(0, 8)}`,
        baseUrl: null,
        key: over.key ?? TEST_CONNECTION_KEY,
    });
    return made.id;
}
