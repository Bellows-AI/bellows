import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createPrLifecycleStore, type PrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { useTestDb } from './harness.js';
import { testOrg } from './fixtures-accounts.js';

const enabled = Boolean(process.env.DATABASE_URL);

let sql: Sql;
let store: PrLifecycleStore;

const ORG = testOrg();
const ROOT = randomUUID();
const REPO = 'Bellows-AI/bellows';
const PR = 42;

const db = useTestDb({ orgs: [ORG] });

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    store = createPrLifecycleStore({ sql, orgId: ORG });
});

describe.skipIf(!enabled)('the pr lifecycle store', () => {
    it('records a publication and replaces it on a re-publish', async () => {
        expect(await store.publicationOf(ROOT)).toBeNull();

        await store.recordPublication({
            root: ROOT,
            repo: REPO,
            prNumber: PR,
            prUrl: `https://github.com/${REPO}/pull/${PR}`,
            headBranch: 'pr/42',
            baseBranch: 'main',
        });
        await store.recordPublication({
            root: ROOT,
            repo: REPO,
            prNumber: 43,
            prUrl: `https://github.com/${REPO}/pull/43`,
            headBranch: 'pr/43',
            baseBranch: 'main',
        });

        expect(await store.publicationOf(ROOT)).toEqual({
            repo: REPO,
            prNumber: 43,
            prUrl: `https://github.com/${REPO}/pull/43`,
            headBranch: 'pr/43',
            baseBranch: 'main',
        });
    });

    it('runs through a caller transaction like the verdict does', async () => {
        const sql2 = sql;
        await sql2
            .begin(async (tx) => {
                await store.recordPublication(
                    {
                        root: ROOT,
                        repo: REPO,
                        prNumber: PR,
                        prUrl: `https://github.com/${REPO}/pull/${PR}`,
                        headBranch: 'pr/42',
                        baseBranch: 'main',
                    },
                    tx
                );
                throw new Error('roll back');
            })
            .catch(() => {});

        // The publication rolled back with the caller's transaction.
        expect(await store.publicationOf(ROOT)).toBeNull();
    });
});
