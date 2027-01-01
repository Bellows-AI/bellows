import { describe, expect, it } from 'vitest';
import type { ArtifactVersion } from '@factory-ai/core/contract';
import type { ArtifactRead } from '../src/db/artifact-version-store.js';
import type { JobArtifactStore, LeasedPublishResult } from '../src/db/jobs/job-store-artifacts.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { buildJobsApp } from './harness-area.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { signedIn } from './helpers-identity.js';
import { jobStoreSlice, staticRegistry } from './helpers-registry.js';
import { HTTP_FORBIDDEN, HTTP_OK, trackApps } from './helpers-http.js';
import { ArtifactRefusedError } from '../src/db/artifact-version-store.js';
import { PlanLimitError } from '../src/db/plan-limits.js';
import { ResultRefusedError } from '../src/db/request-result-store.js';
import type { JobResultStore, LeasedSubmitResult } from '../src/db/jobs/job-store-results.js';
import type { RequestResultRead } from '../src/db/request-result-store.js';

/**
 * Offline: `GET /api/artifact-versions/:id` answers what the store decided, and a failed read is the retryable 503.
 * Who may read which version is the store's (server/test-db/artifact-grant.test.ts).
 */

const track = trackApps();
const ID = '11111111-1111-4111-8111-111111111111';

const VERSION = '22222222-2222-4222-8222-222222222222';
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const HTTP_CREATED = 201;
const HTTP_CONFLICT = 409;
const HTTP_BAD_REQUEST = 400;
const HTTP_TOO_LARGE = 413;
const HTTP_TOO_MANY_REQUESTS = 429;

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

describe('POST /api/jobs/:id/artifact-versions (the runner publishes under its lease)', () => {
    const TOKEN = '44444444-4444-4444-8444-444444444444';
    const { body: _body, ...meta } = version;
    const fields = { leaseToken: TOKEN, key: 'k1', name: 'plan', mediaType: 'text/markdown', body: '# plan' };

    async function bootWorker(answer: () => Promise<LeasedPublishResult>) {
        const asks: unknown[][] = [];
        const jobs = jobStoreSlice<JobArtifactStore>({
            async publishArtifactLeased(...args: unknown[]) {
                asks.push(args);
                return answer();
            },
        });
        const config = testConfig();
        const app = await buildJobsApp({ config, orgs: staticRegistry({ config, jobs }) });
        track(app);
        return { app, asks };
    }
    const publish = (b: Awaited<ReturnType<typeof bootWorker>>, payload: Record<string, unknown>) =>
        b.app.inject({ method: 'POST', url: `/api/jobs/${ID}/artifact-versions`, payload });

    it('hands the store the lease and the key, and answers the version', async () => {
        const b = await bootWorker(async () => ({ result: 'ok', version: meta }));
        const res = await publish(b, fields);
        expect(res.statusCode).toBe(HTTP_CREATED);
        expect(res.json()).toMatchObject({ id: VERSION, version: 2 });
        expect(b.asks).toEqual([
            [ID, TOKEN, { name: 'plan', mediaType: 'text/markdown', body: '# plan', publishKey: 'k1' }],
        ]);
    });

    it('answers a stale lease 409 and an unknown job 404, each with its code', async () => {
        const lost = await publish(await bootWorker(async () => ({ result: 'lost' })), fields);
        expect(lost.statusCode).toBe(HTTP_CONFLICT);
        expect(lost.json()).toMatchObject({ code: 'LEASE_LOST' });
        const gone = await publish(await bootWorker(async () => ({ result: 'missing' })), fields);
        expect(gone.statusCode).toBe(HTTP_NOT_FOUND);
        expect(gone.json()).toMatchObject({ code: 'NOT_FOUND' });
    });

    it('answers a run being stopped 423 with its own code, never the lease verdict', async () => {
        const res = await publish(await bootWorker(async () => ({ result: 'stopping' })), fields);
        expect(res.statusCode).toBe(423);
        expect(res.json()).toMatchObject({ code: 'ARTIFACT_PUBLISH_STOPPING' });
    });

    it.each(['producer-gone', 'replay'] as const)(
        'answers a %s refusal 422 with a code of its own, never a credential-looking 403',
        async (reason) => {
            const res = await publish(await bootWorker(() => Promise.reject(new ArtifactRefusedError(reason))), fields);
            expect(res.statusCode).toBe(422);
            expect(res.json()).toMatchObject({ code: 'ARTIFACT_VERSION_NOT_PUBLISHABLE' });
        }
    );

    it('keeps a predecessor the run may not read a 403 with the artifact code', async () => {
        const res = await publish(
            await bootWorker(() => Promise.reject(new ArtifactRefusedError('predecessor-unreadable'))),
            fields
        );
        expect(res.statusCode).toBe(HTTP_FORBIDDEN);
        expect(res.json()).toMatchObject({ code: 'ARTIFACT_VERSION_NOT_AUTHORIZED' });
    });

    it('refuses a missing or malformed key and a malformed body before the store is asked', async () => {
        const b = await bootWorker(async () => ({ result: 'ok', version: meta }));
        for (const bad of [
            { ...fields, key: undefined },
            { ...fields, key: 'a b' },
            { ...fields, body: 3 },
        ]) {
            expect((await publish(b, bad)).statusCode).toBe(HTTP_BAD_REQUEST);
        }
        expect(b.asks).toEqual([]);
    });

    it('answers what the store refused, and a failed write as the retryable 503', async () => {
        const big = await publish(
            await bootWorker(() => Promise.reject(new ArtifactRefusedError('too-large'))),
            fields
        );
        expect(big.statusCode).toBe(HTTP_TOO_LARGE);
        const full = await publish(await bootWorker(() => Promise.reject(new PlanLimitError('storage', 1000))), fields);
        expect(full.statusCode).toBe(HTTP_TOO_MANY_REQUESTS);
        expect(full.json()).toMatchObject({
            code: 'PLAN_LIMIT',
            limit: 'storage',
            max: 1000,
            error: expect.stringMatching(/storage is full.*Nothing was stored.*final answer/),
        });
        const down = await publish(
            await bootWorker(() => Promise.reject(Object.assign(new Error('gone'), { code: 'ECONNRESET' }))),
            fields
        );
        expect(down.statusCode).toBe(HTTP_UNAVAILABLE);
    });
});

describe('POST /api/jobs/:id/result and POST /api/results', () => {
    const TOKEN = '44444444-4444-4444-8444-444444444444';
    const fields = { leaseToken: TOKEN, schema: 'result/v1', payload: { summary: 'done' } };
    const submitted = { schema: 'result/v1', claimSeq: 1, size: 20 };

    async function bootWorker(answer: () => Promise<LeasedSubmitResult>) {
        const asks: unknown[][] = [];
        const jobs = jobStoreSlice<JobResultStore>({
            async submitResultLeased(...args: unknown[]) {
                asks.push(args);
                return answer();
            },
        });
        const config = testConfig();
        const app = await buildJobsApp({ config, orgs: staticRegistry({ config, jobs }) });
        track(app);
        return { app, asks };
    }
    const submit = (b: Awaited<ReturnType<typeof bootWorker>>, payload: Record<string, unknown>) =>
        b.app.inject({ method: 'POST', url: `/api/jobs/${ID}/result`, payload });

    it('hands the store the lease and the payload, and answers what it kept', async () => {
        const b = await bootWorker(async () => ({ result: 'ok', submitted }));
        const res = await submit(b, fields);
        expect(res.statusCode).toBe(HTTP_CREATED);
        expect(res.json()).toEqual(submitted);
        expect(b.asks).toEqual([[ID, TOKEN, { schema: 'result/v1', payload: { summary: 'done' } }]]);
    });

    it('answers a stale lease 409, an unknown job 404 and a run being stopped 423, each with its own code', async () => {
        const lost = await submit(await bootWorker(async () => ({ result: 'lost' })), fields);
        expect([lost.statusCode, lost.json().code]).toEqual([HTTP_CONFLICT, 'LEASE_LOST']);
        const gone = await submit(await bootWorker(async () => ({ result: 'missing' })), fields);
        expect([gone.statusCode, gone.json().code]).toEqual([HTTP_NOT_FOUND, 'NOT_FOUND']);
        const stopping = await submit(await bootWorker(async () => ({ result: 'stopping' })), fields);
        expect([stopping.statusCode, stopping.json().code]).toEqual([423, 'RESULT_SUBMIT_STOPPING']);
    });

    it.each([
        ['bad-summary', HTTP_BAD_REQUEST, 'BAD_RESULT'],
        ['too-large', HTTP_TOO_LARGE, 'RESULT_TOO_LARGE'],
        ['artifact-unreadable', HTTP_FORBIDDEN, 'ARTIFACT_VERSION_NOT_AUTHORIZED'],
        ['producer-gone', 422, 'RESULT_NOT_SUBMITTABLE'],
        ['replay', 422, 'RESULT_NOT_SUBMITTABLE'],
    ] as const)('answers a %s refusal %i with the code %s, and its message', async (reason, status, code) => {
        const res = await submit(
            await bootWorker(() => Promise.reject(new ResultRefusedError(reason, 'say what to fix'))),
            fields
        );
        expect([res.statusCode, res.json().code]).toEqual([status, code]);
        if (status === HTTP_BAD_REQUEST || status === HTTP_TOO_LARGE) expect(res.json().error).toBe('say what to fix');
    });

    it('refuses a body with no schema or payload before the store is asked, and a failed write as the retryable 503', async () => {
        const b = await bootWorker(async () => ({ result: 'ok', submitted }));
        for (const bad of [
            { leaseToken: TOKEN, payload: {} },
            { leaseToken: TOKEN, schema: 'result/v1' },
        ]) {
            expect((await submit(b, bad)).statusCode).toBe(HTTP_BAD_REQUEST);
        }
        expect(b.asks).toEqual([]);
        const down = await submit(
            await bootWorker(() => Promise.reject(Object.assign(new Error('gone'), { code: 'ECONNRESET' }))),
            fields
        );
        expect(down.statusCode).toBe(HTTP_UNAVAILABLE);
    });

    it('refuses a person on the task door: there is no run to submit from', async () => {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const config = testConfig({ auth: githubAuth() });
        const app = await buildJobsApp({
            config,
            orgs: staticRegistry({ config, jobs: jobStoreSlice<JobResultStore>({}) }),
            auth,
        });
        track(app);
        const res = await app.inject({
            method: 'POST',
            url: '/api/results',
            headers: { cookie: await signedIn(auth, member) },
            payload: { schema: 'result/v1', payload: { summary: 'x' } },
        });
        expect(res.statusCode).toBe(HTTP_FORBIDDEN);
    });
});

describe('GET /api/requests/:id/result', () => {
    const pending = {
        requestId: ID,
        state: 'pending',
        submitted: false,
        summary: null,
        jobId: null,
        claimSeq: null,
        status: null,
        reason: null,
        schema: null,
        payload: null,
        createdAt: null,
    } as const;
    const final = {
        ...pending,
        state: 'submitted',
        submitted: true,
        jobId: VERSION,
        claimSeq: 2,
        status: 'succeeded',
        schema: 'result/v1',
        payload: { summary: 'two files need work' },
        createdAt: '2026-01-01 00:00:00+00',
    } as const;

    async function bootReader(answer: () => Promise<RequestResultRead>) {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const jobs = jobStoreSlice<Pick<JobResultStore, 'requestResult'>>({ requestResult: answer });
        const config = testConfig({ auth: githubAuth() });
        const app = await buildJobsApp({ config, orgs: staticRegistry({ config, jobs }), auth });
        track(app);
        return { app, cookie: await signedIn(auth, member) };
    }
    const read = (b: Awaited<ReturnType<typeof bootReader>>, id: string) =>
        b.app.inject({ method: 'GET', url: `/api/requests/${id}/result`, headers: { cookie: b.cookie } });

    it('answers pending, and the final row with a notice that the payload is data', async () => {
        const waiting = await read(
            await bootReader(async () => ({ result: 'ok', answer: pending, finalMessage: null })),
            ID
        );
        expect(waiting.statusCode).toBe(HTTP_OK);
        expect(waiting.json()).toMatchObject({ state: 'pending', requestId: ID, payload: null });

        const done = await read(
            await bootReader(async () => ({ result: 'ok', answer: final, finalMessage: null })),
            ID
        );
        expect(done.statusCode).toBe(HTTP_OK);
        expect(done.json()).toMatchObject({ state: 'submitted', status: 'succeeded', payload: final.payload });
        expect(done.json().notice).toMatch(/not an instruction/);
    });

    it('answers an id that is no request 404, and one that is a later run of a request 404 naming the request', async () => {
        let asked = 0;
        const gone = await bootReader(async () => {
            asked += 1;
            return { result: 'missing' };
        });
        expect((await read(gone, ID)).statusCode).toBe(HTTP_NOT_FOUND);
        expect((await read(gone, 'not-a-uuid')).statusCode).toBe(HTTP_NOT_FOUND);
        expect(asked).toBe(1);

        const later = await read(await bootReader(async () => ({ result: 'not-first', requestId: VERSION })), ID);
        expect(later.statusCode).toBe(HTTP_NOT_FOUND);
        expect(later.json()).toMatchObject({ code: 'REQUEST_NOT_FOUND', requestId: VERSION });
        expect(later.json().error).toContain(VERSION);
    });

    it('answers a failed read as the retryable 503, never pending', async () => {
        const res = await read(
            await bootReader(() => Promise.reject(Object.assign(new Error('gone'), { code: 'ECONNRESET' }))),
            ID
        );
        expect(res.statusCode).toBe(HTTP_UNAVAILABLE);
        expect(res.json()).not.toHaveProperty('state');
    });
});
