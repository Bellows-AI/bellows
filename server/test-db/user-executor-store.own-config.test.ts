import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createUserExecutorStore } from '../src/db/user-executor-store.js';
import { testSecretStore } from './env-secrets-harness.js';
import { testConnection, testOrg, testUser } from './fixtures.js';
import { useTestDb } from './harness.js';

/**
 * A save stores only the executor's own keys (docs/env.md): the key and endpoint its connection generates are taken
 * off, `model` stays, and a stale literal copy of the key is never sealed into the secret store.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const ALICE_USER = testUser('alice');
const ALICE = ALICE_USER.id;
const db = useTestDb({ orgs: [ORG], users: [ALICE_USER] });
let sql: Sql;
let conn: string;

beforeAll(() => {
    if (enabled) sql = db.sql;
});
beforeEach(async () => {
    if (enabled) conn = await testConnection(db.sql, ORG, { name: 'Anthropic' });
});

const store = () => createUserExecutorStore({ sql, orgId: ORG, secrets: testSecretStore(sql), secretLog: () => {} });
const SENT = {
    model: 'claude-sonnet-5-5',
    permissions: { allow: ['Bash(ls)'] },
    env: { FOO: '{env:FOO_SECRET}', ANTHROPIC_API_KEY: 'sk-ant-stale-literal-key' },
};
const OWN = { model: SENT.model, permissions: SENT.permissions, env: { FOO: '{env:FOO_SECRET}' } };

describe.skipIf(!enabled)('a save stores only the executor’s own keys', () => {
    it('a personal replace drops the generated key and seals nothing for it', async () => {
        const executors = store();
        await executors.replace(ALICE, [
            { providerConnectionId: conn, name: 'main', type: 'claude-code', config: SENT },
        ]);
        expect((await executors.configFor(ALICE, 'main', 'user', sql))?.config).toEqual(OWN);
        const [row] = await sql<{ refs: number }[]>`
            select jsonb_array_length(secret_refs) as refs from executor_profile where org_id = ${ORG}`;
        expect(row?.refs).toBe(0);
    });

    it('an organization create and edit drop it too, the edit using the row’s own connection', async () => {
        const executors = store();
        const made = await executors.createOrg({
            providerConnectionId: conn,
            name: 'shared',
            type: 'claude-code',
            config: SENT,
            createdBy: ALICE,
        });
        expect(made.config).toEqual(OWN);
        const edited = await executors.updateOrg(made.id, { config: { ...SENT, model: 'claude-opus-5-5' } });
        expect(edited?.config).toEqual({ ...OWN, model: 'claude-opus-5-5' });
    });
});
