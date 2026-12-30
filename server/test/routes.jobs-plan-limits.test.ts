import { ATTACHMENT_NAME_HEADER, OCTET_STREAM_CONTENT_TYPE } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import type { AttachmentStore } from '../src/attachments/attachment-store.js';
import type { OrgRegistry } from '../src/orgs.js';
import type { JobActionStore } from '../src/db/jobs/job-store-action-types.js';
import type { JobReadStore } from '../src/db/jobs/job-store-reads.js';
import { OrchestrationLimitError, ParentExpiringError } from '../src/db/jobs/job-store-orchestration.js';
import { PlanLimitError } from '../src/db/plan-limits.js';
import { orchestratorRootOf } from '../src/routes/jobs/job-handlers-worker.js';
import type { Caller } from '../src/auth/store.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { buildJobsApp } from './harness-area.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { signedIn } from './helpers-identity.js';
import { jobStoreSlice, staticRegistry } from './helpers-registry.js';
import { trackApps } from './helpers-http.js';

/**
 * Offline: a create or upload the organization's plan refuses answers 429 `PLAN_LIMIT` naming the limit it hit.
 * Which the plan refuses is the store's (server/test-db/job-store.plan-limits.test.ts, plan-allowances.test.ts).
 */

const track = trackApps();
const HTTP_TOO_MANY_REQUESTS = 429;

describe('POST /api/jobs past the plan', () => {
    it('answers 429 PLAN_LIMIT naming `queued` and the cap', async () => {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const jobs = jobStoreSlice<JobActionStore & JobReadStore>({
            async create() {
                throw new PlanLimitError('queued', 10);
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
            payload: { repo: 'acme/web', command: 'one more' },
        });
        expect(res.statusCode).toBe(HTTP_TOO_MANY_REQUESTS);
        expect(res.json()).toMatchObject({ code: 'PLAN_LIMIT', limit: 'queued', max: 10 });
        expect(res.json().error).toMatch(/10 queued tasks/);
    });

    it('answers 429 PLAN_LIMIT naming `tokens` once the period allowance is used', async () => {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const jobs = jobStoreSlice<JobActionStore & JobReadStore>({
            async create() {
                throw new PlanLimitError('tokens', 5_000_000);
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
            payload: { repo: 'acme/web', command: 'one more' },
        });
        expect(res.statusCode).toBe(HTTP_TOO_MANY_REQUESTS);
        expect(res.json()).toMatchObject({ code: 'PLAN_LIMIT', limit: 'tokens', max: 5_000_000 });
        expect(res.json().error).toMatch(/5000000 tokens its plan allows this period/);
    });
});

describe('POST /api/attachments past the plan', () => {
    it('answers 429 PLAN_LIMIT naming `storage` and the allowance', async () => {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const config = testConfig({ auth: githubAuth() });
        const registry = staticRegistry({ config, repos: staticRepoSource([{ owner: 'acme', name: 'web' }]) });
        const attachments = {
            async upload() {
                throw new PlanLimitError('storage', 1024);
            },
        } as unknown as AttachmentStore;
        const orgs: OrgRegistry = {
            ...registry,
            for: async (id) => ({ ...(await registry.for(id))!, attachments }),
        };
        const app = track(await buildJobsApp({ config, orgs, auth }));
        const res = await app.inject({
            method: 'POST',
            url: '/api/attachments',
            headers: {
                cookie: await signedIn(auth, member),
                'content-type': OCTET_STREAM_CONTENT_TYPE,
                [ATTACHMENT_NAME_HEADER]: 'note.txt',
            },
            payload: Buffer.from('hello'),
        });
        expect(res.statusCode).toBe(HTTP_TOO_MANY_REQUESTS);
        expect(res.json()).toMatchObject({ code: 'PLAN_LIMIT', limit: 'storage', max: 1024 });
        expect(res.json().error).toMatch(/1024 bytes of stored files and run logs/);
    });
});

/** A create the orchestration caps refuse answers 409 naming the cap; the parent root rides a task principal. */
const HTTP_CONFLICT = 409;
const BRANCH = { taskId: '0b9b1c1e-2f5a-4c8e-9d0a-1a2b3c4d5e6f', used: 7 };

describe('POST /api/jobs past an orchestration cap', () => {
    it('answers 404 as a missing task when the parent task is being deleted', async () => {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const jobs = jobStoreSlice<JobActionStore & JobReadStore>({
            async create() {
                throw new ParentExpiringError();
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
        expect(res.statusCode).toBe(404);
        expect(res.json()).toMatchObject({ code: 'NOT_FOUND' });
    });

    it.each([
        { limit: 'children', max: 10, code: 'ORCHESTRATION_CHILDREN' },
        { limit: 'depth', max: 1, code: 'ORCHESTRATION_DEPTH' },
        { limit: 'descendants', max: 100, code: 'ORCHESTRATION_DESCENDANTS' },
        { limit: 'tokens', max: 5000, code: 'ORCHESTRATION_TREE_TOKENS' },
    ] as const)('answers 409 naming the orchestration limit the store refused (%o)', async (c) => {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const jobs = jobStoreSlice<JobActionStore & JobReadStore>({
            async create() {
                throw new OrchestrationLimitError(c.limit, c.max, { used: c.max, branch: BRANCH });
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
        expect(res.json()).toMatchObject({ code: c.code, limit: c.limit, max: c.max, used: c.max, branch: BRANCH });
        if (c.limit === 'children') expect(res.json().error).toMatch(/10 tasks/);
    });

    it('reads the parent root off a task principal only', () => {
        expect(orchestratorRootOf({ task: { jobId: 'j', rootJobId: 'r' } } as unknown as Caller)).toBe('r');
        expect(orchestratorRootOf({} as unknown as Caller)).toBeNull();
        expect(orchestratorRootOf(null)).toBeNull();
    });
});
