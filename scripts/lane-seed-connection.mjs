#!/usr/bin/env node
/**
 * Seeds a managed connection with a stored access token for one user, the way the authorization flow leaves one, for
 * the `question-round-trip` lane's gateway case. Usage: `node scripts/lane-seed-connection.mjs <jira|linear> <org id>
 * <user id> <access token>`, with `DATABASE_URL` and the lane's `SECRETS_*` in the environment. Prints the connection id.
 */
import postgres from 'postgres';
import { createConnectionGrants, grantSecretIdentity } from '../server/dist/db/connection-grants.js';
import { encodeGrantPayload } from '../server/dist/integrations/grant-credentials.js';
import { createSecretStore, loadSecretBackend } from '../server/dist/secrets/secret-backend.js';
import { createSecretRef } from '../server/dist/secrets/secret-input.js';

const [provider, orgId, userId, token] = process.argv.slice(2);
const SCOPES = { jira: ['read:jira-work', 'write:jira-work', 'read:jira-user'], linear: ['read', 'write'] };
const RESOURCES = {
    jira: { id: 'lane-cloud', label: 'example.atlassian.net' },
    linear: { id: 'lane-org', label: 'lane-workspace' },
};
const scopes = SCOPES[provider];
const resource = RESOURCES[provider];
if (!scopes || !orgId || !userId || !token) throw new Error('usage: lane-seed-connection.mjs <jira|linear> <org id> <user id> <token>');

const sql = postgres(process.env.DATABASE_URL ?? '', { max: 1 });
try {
    const made = await createConnectionGrants({ sql, orgId }).attachGrantConnection({
        principal: { kind: 'user', userId },
        provider,
        externalAccountId: `lane-account-${provider}`,
        authority: { scopes },
        resource,
        access: 'write',
    });
    if (!made.ok) throw new Error(`attach refused: ${made.reason}`);
    const store = createSecretStore({ sql, ready: Promise.resolve(), backend: loadSecretBackend(process.env), log: () => undefined });
    const ref = createSecretRef();
    const created = await store.create({
        identity: grantSecretIdentity(made.grant),
        ref,
        operationId: await store.issueOperationId(),
        payload: encodeGrantPayload({ accessToken: token, accessExpiresAt: Date.now() + 3_600_000, refreshToken: null, authority: { scopes } }),
    });
    if (!created.ok) throw new Error(`secret refused: ${created.error.code}/${created.error.reason}`);
    await sql`
        update integration_grant set secret_ref = ${ref}, secret_version = ${created.version}, authority = ${sql.json({ scopes })}
        where id = ${made.grant.id}
    `;
    process.stdout.write(`${made.connectionId}\n`);
} finally {
    await sql.end();
}
