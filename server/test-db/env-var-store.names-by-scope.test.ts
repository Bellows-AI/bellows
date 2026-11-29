import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createEnvVarStore } from '../src/db/env-var-store.js';
import { testSecretStore } from './env-secrets-harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { useTestDb } from './harness.js';

/** `namesByScope` feeds the executor editor's "names used" read: names only, the member's workspace beside the organization's. */

const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const ALICE_USER = testUser('alice');
const BOB_USER = testUser('bob');
const db = useTestDb({ orgs: [ORG], users: [ALICE_USER, BOB_USER] });
let sql: Sql;

beforeAll(() => {
    if (enabled) sql = db.sql;
});

describe.skipIf(!enabled)('EnvVarStore.namesByScope', () => {
    it('answers the organization’s names and the member’s own, never another member’s; a repository’s only when asked', async () => {
        const env = createEnvVarStore({ sql, orgId: ORG, secrets: testSecretStore(sql), secretLog: () => {} });
        await env.replaceOrg('admin', [{ name: 'ORG_VAR', value: 'o', isSecret: true }]);
        await env.replaceWorkspace(ALICE_USER.id, [{ name: 'ALICE_VAR', value: 'a', isSecret: true }]);
        await env.replaceWorkspace(BOB_USER.id, [{ name: 'BOB_VAR', value: 'b', isSecret: false }]);
        await env.replaceRepo('admin', 'acme', 'web', [{ name: 'REPO_VAR', value: 'r', isSecret: false }]);
        expect(await env.namesByScope(ALICE_USER.id, null)).toEqual({
            organization: [{ name: 'ORG_VAR', secret: true }],
            workspace: [{ name: 'ALICE_VAR', secret: true }],
            repository: [],
        });
        expect((await env.namesByScope(ALICE_USER.id, 'acme/web')).repository).toEqual([
            { name: 'REPO_VAR', secret: false },
        ]);
    });
});
