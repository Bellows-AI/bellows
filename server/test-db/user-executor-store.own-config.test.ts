import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createUserExecutorStore } from '../src/db/user-executor-store.js';
import { testSecretStore } from './env-secrets-harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { testConnection } from './fixtures-provider-connections.js';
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

    it('a connection switch drops the old connection’s generated entries as well as the new one’s', async () => {
        const executors = store();
        const old = await testConnection(db.sql, ORG, { name: 'Old', provider: 'openrouter' });
        await executors.replace(ALICE, [
            { providerConnectionId: old, name: 'main', type: 'claude-code', config: { model: 'm' } },
        ]);
        const [saved] = await sql<{ id: string }[]>`select id from executor_profile where org_id = ${ORG}`;
        // The editor read the applied config on the old connection, the member switched to another and saved.
        const editorSaw = {
            model: 'm',
            env: { FOO: 'bar', OPENROUTER_API_KEY: '{provider:Old}', ANTHROPIC_API_KEY: '{provider:Older}' },
        };
        await executors.replace(ALICE, [
            { id: saved!.id, providerConnectionId: conn, name: 'main', type: 'claude-code', config: editorSaw },
        ]);
        expect((await executors.configFor(ALICE, 'main', 'user', sql))?.config).toEqual({
            model: 'm',
            env: { FOO: 'bar' },
        });
    });

    it('a save that raced a rename of its connection is recomputed, never stored stale', async () => {
        const executors = store();
        const editorSaw = { model: 'm', env: { FOO: 'bar', ANTHROPIC_API_KEY: '{provider:Anthropic}' } };
        // Renaming between the read and the write makes the first attempt's snapshot stale; the retry reads the new name.
        const before = sql;
        let renamed = false;
        const racing = new Proxy(sql, {
            get(target, prop, receiver) {
                if (prop === 'begin' && !renamed) {
                    renamed = true;
                    return async (...args: unknown[]) => {
                        await target`update provider_connection set name = 'Renamed' where id = ${conn}`;
                        return (target.begin as (...a: unknown[]) => unknown)(...args);
                    };
                }
                return Reflect.get(target, prop, receiver);
            },
        });
        const racer = createUserExecutorStore({
            sql: racing as Sql,
            orgId: ORG,
            secrets: testSecretStore(sql),
            secretLog: () => {},
        });
        await racer.replace(ALICE, [
            { providerConnectionId: conn, name: 'main', type: 'claude-code', config: editorSaw },
        ]);
        expect(renamed).toBe(true);
        expect((await executors.configFor(ALICE, 'main', 'user', before))?.config).toEqual({
            model: 'm',
            env: { FOO: 'bar' },
        });
    });
});
