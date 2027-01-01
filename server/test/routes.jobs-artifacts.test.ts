import { MAX_ARTIFACTS_PER_REQUEST } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { ArtifactGrantRefusedError } from '../src/db/artifact-grant-store.js';
import type { JobActionStore } from '../src/db/jobs/job-store-action-types.js';
import type { JobReadStore } from '../src/db/jobs/job-store-reads.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { buildJobsApp } from './harness-area.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { signedIn } from './helpers-identity.js';
import { jobStoreSlice, staticRegistry } from './helpers-registry.js';
import { HTTP_BAD_REQUEST, HTTP_CREATED, HTTP_FORBIDDEN, HTTP_PAYLOAD_TOO_LARGE, trackApps } from './helpers-http.js';

/**
 * Offline: how the job routes carry a task's `artifacts` (published versions it is granted): the create and follow-up
 * fields and the idempotency fingerprint. Who may read which version is the store's (server/test-db/artifact-grant.test.ts).
 */

const track = trackApps();
const ID = '11111111-1111-4111-8111-111111111111';
const VERSION_A = '22222222-2222-4222-8222-222222222222';
const VERSION_B = '33333333-3333-4333-8333-333333333333';

type CreateTarget = {
    artifactIds?: string[];
    idempotency?: { fingerprint: string } | undefined;
};

async function boot(overrides: Record<string, unknown> = {}) {
    const auth = memoryAuthStore();
    const member = auth.seedMember('test-org', 'octocat');
    const creates: CreateTarget[] = [];
    const followUps: {
        artifactIds: string[] | undefined;
        fingerprint: string | undefined;
    }[] = [];
    const jobs = jobStoreSlice<JobActionStore & JobReadStore>({
        async create(_command: string, _by: string | null, target: CreateTarget) {
            creates.push(target);
            return { id: crypto.randomUUID() };
        },
        async createFollowUp(...args: unknown[]) {
            followUps.push({
                artifactIds: args[9] as string[] | undefined,
                fingerprint: (args[3] as { fingerprint: string } | undefined)?.fingerprint,
            });
            return { id: crypto.randomUUID() };
        },
        ...overrides,
    });
    const config = testConfig({ auth: githubAuth() });
    const app = await buildJobsApp({
        config,
        orgs: staticRegistry({ config, repos: staticRepoSource([{ owner: 'acme', name: 'web' }]), jobs }),
        auth,
    });
    track(app);
    return { instance: app, creates, followUps, cookie: await signedIn(auth, member) };
}

type Booted = Awaited<ReturnType<typeof boot>>;

const create = (b: Booted, extra: Record<string, unknown>, key?: string) =>
    b.instance.inject({
        method: 'POST',
        url: '/api/jobs',
        headers: { cookie: b.cookie, ...(key ? { 'idempotency-key': key } : {}) },
        payload: { repo: 'acme/web', command: 'use the plan', ...extra },
    });

const followUp = (b: Booted, extra: Record<string, unknown>) =>
    b.instance.inject({
        method: 'POST',
        url: `/api/jobs/${ID}/follow-up`,
        headers: { cookie: b.cookie },
        payload: { command: 'again', ...extra },
    });

const manyIds = (n: number) => Array.from({ length: n }, () => crypto.randomUUID());

describe('POST /api/jobs artifacts', () => {
    it('hands the store the ids, or an empty list when none is named', async () => {
        const b = await boot();
        expect((await create(b, { artifacts: [VERSION_A, VERSION_B] })).statusCode).toBe(HTTP_CREATED);
        expect((await create(b, {})).statusCode).toBe(HTTP_CREATED);
        expect(b.creates.map((c) => c.artifactIds)).toEqual([[VERSION_A, VERSION_B], []]);
    });

    it.each([
        ['a string', VERSION_A],
        ['a non-uuid member', ['not-a-uuid']],
        ['more than the request limit', manyIds(MAX_ARTIFACTS_PER_REQUEST + 1)],
        ['a repeated id', [VERSION_A, VERSION_A]],
    ])('refuses %s with BAD_ARTIFACT_VERSION and creates nothing', async (_name, artifacts) => {
        const b = await boot();
        const res = await create(b, { artifacts });
        expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(res.json()).toMatchObject({ code: 'BAD_ARTIFACT_VERSION' });
        expect(b.creates).toEqual([]);
    });

    it.each([
        ['not-authorized', HTTP_FORBIDDEN, 'ARTIFACT_VERSION_NOT_AUTHORIZED'],
        ['too-large', HTTP_PAYLOAD_TOO_LARGE, 'ARTIFACT_VERSION_TOO_LARGE'],
        ['too-many', HTTP_BAD_REQUEST, 'BAD_ARTIFACT_VERSION'],
        ['duplicate', HTTP_BAD_REQUEST, 'BAD_ARTIFACT_VERSION'],
    ] as const)('answers a store refusal %s as %i %s', async (reason, status, code) => {
        const b = await boot({
            async create() {
                throw new ArtifactGrantRefusedError(reason);
            },
        });
        const res = await create(b, { artifacts: [VERSION_A] });
        expect(res.statusCode).toBe(status);
        expect(res.json()).toMatchObject({ code });
    });

    it('fingerprints the artifacts, in order, for the idempotency key', async () => {
        const b = await boot();
        const key = 'artifacts-key-1';
        await create(b, { artifacts: [VERSION_A, VERSION_B] }, key);
        await create(b, { artifacts: [VERSION_B, VERSION_A] }, key);
        await create(b, { artifacts: [VERSION_A, VERSION_B] }, key);
        const prints = b.creates.map((c) => c.idempotency?.fingerprint);
        expect(prints[0]).toBe(prints[2]);
        expect(prints[0]).not.toBe(prints[1]);
    });
});

describe('POST /api/jobs/:id/follow-up artifacts', () => {
    it('passes the ids and refuses a malformed list', async () => {
        const b = await boot();
        expect((await followUp(b, { artifacts: [VERSION_A] })).statusCode).toBe(HTTP_CREATED);
        expect((await followUp(b, {})).statusCode).toBe(HTTP_CREATED);
        expect(b.followUps.map((f) => f.artifactIds ?? [])).toEqual([[VERSION_A], []]);
        const bad = await followUp(b, { artifacts: 'nope' });
        expect(bad.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(bad.json()).toMatchObject({ code: 'BAD_ARTIFACT_VERSION' });
    });

    it('answers a store refusal as 403 ARTIFACT_VERSION_NOT_AUTHORIZED', async () => {
        const b = await boot({
            async createFollowUp() {
                throw new ArtifactGrantRefusedError('not-authorized');
            },
        });
        const res = await followUp(b, { artifacts: [VERSION_A] });
        expect(res.statusCode).toBe(HTTP_FORBIDDEN);
        expect(res.json()).toMatchObject({ code: 'ARTIFACT_VERSION_NOT_AUTHORIZED' });
    });
});

describe('the fingerprint of a create, a follow-up and a retry', () => {
    // The sha256 of what each request was fingerprinted as before the typed results existed: a repeat of a request saved
    // then is the same request now, and is never answered IDEMPOTENCY_KEY_REUSED.
    const BEFORE = {
        create: 'af494c2965933dd78577036ec2b1536b34b61a59e1adff9df069ddedc4e00f1c',
        followUp: '6823f03b3417ac4e92cdb3f9184a721829afe6f04e4a051de058687cf2c98bfe',
        retry: '3e36e7f0bc9dd7304c24ed409c26df6134745426daa15423ba359e82510df0af',
    };

    it('is the one from before the typed results', async () => {
        const retries: { fingerprint: string }[] = [];
        const b = await boot({
            async createRetry(_id: string, _by: string | null, idempotency: { fingerprint: string }) {
                retries.push(idempotency);
                return { id: crypto.randomUUID() };
            },
        });
        const key = 'pinned-key-0001';
        await create(b, {}, key);
        await b.instance.inject({
            method: 'POST',
            url: `/api/jobs/${ID}/follow-up`,
            headers: { cookie: b.cookie, 'idempotency-key': key },
            payload: { command: 'again' },
        });
        await b.instance.inject({
            method: 'POST',
            url: `/api/jobs/${ID}/retry`,
            headers: { cookie: b.cookie, 'idempotency-key': key },
            payload: {},
        });
        expect(b.creates[0]?.idempotency?.fingerprint).toBe(BEFORE.create);
        expect(b.followUps[0]?.fingerprint).toBe(BEFORE.followUp);
        expect(retries[0]?.fingerprint).toBe(BEFORE.retry);
    });
});
