import { describe, expect, it } from 'vitest';
import type { Caller } from '../src/auth/store.js';
import type { JobActionStore } from '../src/db/jobs/job-store-action-types.js';
import type { JobReadStore } from '../src/db/jobs/job-store-reads.js';
import { OrchestrationLimitError } from '../src/db/jobs/job-store-orchestration.js';
import { orchestratorRootOf } from '../src/routes/jobs/job-handlers-worker.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { buildJobsApp } from './harness-area.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { signedIn } from './helpers-identity.js';
import { jobStoreSlice, staticRegistry } from './helpers-registry.js';
import { trackApps } from './helpers-http.js';

/** Offline: a create the orchestration caps refuse answers 409 naming the cap; the parent root rides a task principal. */

const track = trackApps();
const HTTP_CONFLICT = 409;

describe('POST /api/jobs past an orchestration cap', () => {
    it.each([
        { limit: 'children', max: 10, code: 'ORCHESTRATION_CHILDREN' },
        { limit: 'depth', max: 1, code: 'ORCHESTRATION_DEPTH' },
    ] as const)('answers 409 naming the orchestration limit the store refused (%o)', async (c) => {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const jobs = jobStoreSlice<JobActionStore & JobReadStore>({
            async create() {
                throw new OrchestrationLimitError(c.limit, c.max);
            },
        });
        const config = testConfig({ auth: githubAuth() });
        const app = await buildJobsApp({
            config,
            orgs: staticRegistry({ config, repos: staticRepoSource([{ owner: 'acme', name: 'web' }]), jobs }),
            auth,
        });
        track(app);
        const res = await app.inject({
            method: 'POST',
            url: '/api/jobs',
            headers: { cookie: await signedIn(auth, member) },
            payload: { repo: 'acme/web', command: 'x' },
        });
        expect(res.statusCode).toBe(HTTP_CONFLICT);
        expect(res.json()).toMatchObject({ code: c.code, limit: c.limit, max: c.max });
        if (c.limit === 'children') expect(res.json().error).toMatch(/10 tasks/);
    });

    it('reads the parent root off a task principal only', () => {
        expect(orchestratorRootOf({ task: { jobId: 'j', rootJobId: 'r' } } as unknown as Caller)).toBe('r');
        expect(orchestratorRootOf({} as unknown as Caller)).toBeNull();
        expect(orchestratorRootOf(null)).toBeNull();
    });
});
