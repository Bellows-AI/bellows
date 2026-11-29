import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { createConnectionGrants } from '../src/db/connection-grants.js';
import { createProviderConnectionStore } from '../src/db/provider-connection-store.js';
import { testSecretStore } from './env-secrets-harness.js';

/** Connector connections as the authorization flow and the legacy migrations left them. Each is the verbatim body the suites used to copy; a suite with a genuinely different shape keeps its own. */

/**
 * An OAuth Jira connection the way the authorization flow leaves one: a grant and its connection, owned by `userId`.
 * `account` is the Atlassian account id (and the connection's account label); a fresh one per call unless named.
 */
export const oauthConnection = async (
    sql: Sql,
    orgId: string,
    userId: string,
    options: { account?: string; cloudId?: string; access?: 'read' | 'write'; site?: string } = {}
): Promise<{ id: string; grantId: string }> => {
    const result = await createConnectionGrants({ sql, orgId }).attachGrantConnection({
        principal: { kind: 'user', userId },
        provider: 'jira',
        externalAccountId: options.account ?? `acct-${randomUUID()}`,
        authority: { scopes: ['read:jira-work'] },
        resource: { id: options.cloudId ?? `cloud-${randomUUID()}`, label: options.site ?? 'example.atlassian.net' },
        access: options.access ?? 'read',
    });
    if (!result.ok) throw new Error(`oauth connection refused: ${result.reason}`);
    return { id: result.connectionId, grantId: result.grant.id };
};

/**
 * A legacy API-token Jira connection as migrations 051/094 left them (`ownerUserId` null is an org-wide one). Written
 * by SQL: no code path creates one any more, and no code path may list, bind or serve one.
 */
export const legacyConnection = async (
    sql: Sql,
    orgId: string,
    ownerUserId: string | null,
    options: { status?: 'active' | 'disconnected'; email?: string } = {}
): Promise<string> => {
    const email = options.email ?? `legacy-${randomUUID()}@example.com`;
    const [row] = await sql<{ id: string }[]>`
        insert into connector_connection
            (org_id, owner_user_id, site, cloud_id, email, api_token, access, provider, credential,
             principal_user_id, external_account_id, status)
        values (${orgId}, ${ownerUserId}, 'example.atlassian.net', ${`cloud-${randomUUID()}`}, ${email},
                'legacy-secret-token', 'read', 'jira', 'legacy_api_token', ${ownerUserId}, ${email},
                ${options.status ?? 'active'})
        returning id
    `;
    return row!.id;
};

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
