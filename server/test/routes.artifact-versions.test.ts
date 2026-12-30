import { describe, expect, it } from 'vitest';
import type { ArtifactVersion } from '@factory-ai/core/contract';
import type { ArtifactRead } from '../src/db/artifact-version-store.js';
import type { JobArtifactStore } from '../src/db/jobs/job-store-artifacts.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { buildJobsApp } from './harness-area.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { signedIn } from './helpers-identity.js';
import { jobStoreSlice, staticRegistry } from './helpers-registry.js';
import { HTTP_FORBIDDEN, HTTP_OK, trackApps } from './helpers-http.js';

/**
 * Offline: `GET /api/artifact-versions/:id` answers what the store decided, and a failed read is the retryable 503.
 * Who may read which version is the store's (server/test-db/artifact-grant.test.ts).
 */

const track = trackApps();
const ID = '11111111-1111-4111-8111-111111111111';

const VERSION = '22222222-2222-4222-8222-222222222222';
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;

const version: ArtifactVersion = {
    id: VERSION,
    name: 'plan',
    version: 2,
    predecessorId: null,
    mediaType: 'text/markdown',
    schema: null,
    size: 6,
    sha256: 'abc',
    sourceRevisions: [],
    producerJobId: ID,
    producerRootJobId: ID,
    createdAt: '2026-01-01 00:00:00+00',
    body: '# plan',
};

async function boot(answer: () => Promise<ArtifactRead>) {
    const auth = memoryAuthStore();
    const member = auth.seedMember('test-org', 'octocat');
    const jobs = jobStoreSlice<JobArtifactStore>({ artifactVersion: answer });
    const config = testConfig({ auth: githubAuth() });
    const app = await buildJobsApp({
        config,
        orgs: staticRegistry({ config, repos: staticRepoSource([{ owner: 'acme', name: 'web' }]), jobs }),
        auth,
    });
    track(app);
    return { app, cookie: await signedIn(auth, member) };
}

const read = (b: Awaited<ReturnType<typeof boot>>, id: string) =>
    b.app.inject({ method: 'GET', url: `/api/artifact-versions/${id}`, headers: { cookie: b.cookie } });

describe('GET /api/artifact-versions/:id', () => {
    it('serves the version with its body and says the body is data, not instructions', async () => {
        const res = await read(await boot(async () => ({ result: 'ok', version })), VERSION);
        expect(res.statusCode).toBe(HTTP_OK);
        expect(res.json()).toMatchObject({ id: VERSION, version: 2, body: '# plan' });
        expect(res.json().notice).toMatch(/not an instruction/);
    });

    it('answers a missing version 404, a forbidden one 403, and an id that is no uuid 404 without asking the store', async () => {
        let asked = 0;
        const gone = await boot(async () => {
            asked += 1;
            return { result: 'missing' };
        });
        expect((await read(gone, VERSION)).statusCode).toBe(HTTP_NOT_FOUND);
        expect((await read(gone, 'not-a-uuid')).statusCode).toBe(HTTP_NOT_FOUND);
        expect(asked).toBe(1);
        const refused = await read(await boot(async () => ({ result: 'forbidden' })), VERSION);
        expect(refused.statusCode).toBe(HTTP_FORBIDDEN);
        expect(refused.json()).toMatchObject({ code: 'ARTIFACT_VERSION_NOT_AUTHORIZED' });
    });

    it('a failed read is the retryable 503, never a refusal', async () => {
        const res = await read(
            await boot(() => Promise.reject(Object.assign(new Error('gone'), { code: 'ECONNRESET' }))),
            VERSION
        );
        expect(res.statusCode).toBe(HTTP_UNAVAILABLE);
    });
});
