import { describe, expect, it } from 'vitest';
import { createEnvVarStore } from '../src/db/env-var-store.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { withoutModelRoute } from '../src/routes/jobs/claim-model-route.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { mustCreate } from './fixtures-jobs.js';
import { testSecretDeps } from './env-secrets-harness.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

/**
 * A claim whose executor type is null (no profile, or one removed) still runs the default Claude image, so the claim
 * the driver receives must carry no model credential even when a stored env row names one.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const AUTHOR_USER = testUser('author');
const LEASE_SECONDS = 300;
const db = useTestDb({ orgs: [ORG], users: [AUTHOR_USER] });

describe.skipIf(!enabled)('a claim with no executor type', () => {
    it('reaches the driver with no model credential from the stored env', async () => {
        const env = createEnvVarStore({ sql: db.sql, orgId: ORG, ...testSecretDeps(db.sql) });
        await env.replaceOrg(AUTHOR_USER.id, [
            { name: 'ANTHROPIC_API_KEY', value: 'sk-stored', isSecret: true },
            { name: 'MEMBER_VAR', value: 'v', isSecret: false },
        ]);
        const jobs = jobSlices(
            { sql: db.sql, orgId: ORG, env },
            claimMethods,
            threadActionMethods,
            titleMethods,
            workerMethods
        );
        await mustCreate(jobs.create('echo hi', AUTHOR_USER.id, { repo: null, executor: null }));

        const claim = await jobs.claim('w1', LEASE_SECONDS);

        expect(claim?.executorType).toBeNull();
        expect(claim?.gatewayToken).toBeTruthy();
        expect(withoutModelRoute(claim!).env).toEqual({ MEMBER_VAR: 'v' });
    });
});
