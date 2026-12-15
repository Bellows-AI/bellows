import { describe, expect, it } from 'vitest';
import { useTestDb } from './harness.js';
import { testOrg } from './fixtures-accounts.js';

const enabled = Boolean(process.env.DATABASE_URL);

const ORG = testOrg();

const db = useTestDb({ max: 8, orgs: [ORG] });

describe.skipIf(!enabled)('gateway token', () => {
    it('creates gateway_token keyed to the org with a unique hash', async () => {
        const columns = await db.sql<{ column_name: string }[]>`
            select column_name from information_schema.columns where table_name = 'gateway_token'
        `;
        expect(columns.map((c) => c.column_name).sort()).toEqual(
            ['claim_seq', 'created_at', 'job_id', 'org_id', 'root_job_id', 'token_hash'].sort()
        );
        const indexes = await db.sql<{ indexname: string }[]>`
            select indexname from pg_indexes where tablename = 'gateway_token' and indexname = 'gateway_token_hash_uk'
        `;
        expect(indexes).toHaveLength(1);
    });
});
