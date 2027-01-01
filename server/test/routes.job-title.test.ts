import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildJobFamilyApp } from './harness-job-family.js';
import type { JobStore } from '../src/db/jobs/job-store-types.js';
import type { RenameTaskResult } from '../src/db/jobs/job-store-title.js';
import { trackApps } from './helpers-http.js';
import { testConfig } from './helpers-config.js';
import { jobStoreSlice, staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Job } from '../src/db/jobs/job-store-job-types.js';
import type { ReplayMeta, ReplayVerdict, ReplayVerdictInput } from '../src/db/jobs/job-store-replay-reads.js';
import type { ArtifactStore, StreamSummary } from '../src/db/artifact-store.js';
import { ReplayReadError } from '../src/routes/jobs/replay-start-readers.js';
import { diffStatOf } from '../src/routes/jobs/replays.js';
import { activityWorld } from './helpers-activity.js';
import { buildJobsApp } from './harness-area.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth } from './helpers-config.js';
import { signedIn } from './helpers-identity.js';

/** `PUT /api/jobs/:id/title` — the user's rename: validated here, decided by the store. */
const track = trackApps();
const ID = '11111111-1111-4111-8111-111111111111';

interface Call {
    id: string;
    title: string;
    revision: number;
    admin: boolean | undefined;
}

async function boot(answer: RenameTaskResult) {
    const calls: Call[] = [];
    const jobs = jobStoreSlice<JobStore>({
        renameTask: async (id: string, rename: { title: string; revision: number; admin?: boolean }) => {
            calls.push({ id, title: rename.title, revision: rename.revision, admin: rename.admin });
            return answer;
        },
    });
    const config = testConfig();
    const instance: FastifyInstance = await buildJobFamilyApp({
        config,
        orgs: staticRegistry({ config, jobs, telemetry: stubTelemetryClient() }),
    });
    track(instance);
    return { instance, calls };
}

const put = (instance: FastifyInstance, payload: unknown, id = ID) =>
    instance.inject({ method: 'PUT', url: `/api/jobs/${id}/title`, payload: payload as object });

const OK: RenameTaskResult = { ok: true, title: 'Fix login', origin: 'user', revision: 2 };

describe('PUT /api/jobs/:id/title', () => {
    it('answers the stored title, origin and revision, normalizing what it stores', async () => {
        const { instance, calls } = await boot(OK);
        const response = await put(instance, { title: '  Fix \n login ', revision: 1 });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ title: 'Fix login', origin: 'user', revision: 2 });
        expect(calls).toEqual([{ id: ID, title: 'Fix login', revision: 1, admin: false }]);
    });

    it.each([
        ['blank', '   '],
        ['oversized', 'x'.repeat(121)],
        ['a control character', 'a\u0000b'],
        ['a bidi override', 'a‮b'],
        ['a number', 7],
        ['missing', undefined],
    ])('refuses %s as BAD_TITLE and writes nothing', async (_label, title) => {
        const { instance, calls } = await boot(OK);
        const response = await put(instance, { title, revision: 0 });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_TITLE');
        expect(calls).toEqual([]);
    });

    it.each([
        ['a string', '1'],
        ['negative', -1],
        ['fractional', 1.5],
        ['missing', undefined],
    ])('refuses a revision that is %s as BAD_BODY', async (_label, revision) => {
        const { instance, calls } = await boot(OK);
        const response = await put(instance, { title: 'ok', revision });
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('BAD_BODY');
        expect(calls).toEqual([]);
    });

    it('answers 409 TITLE_STALE carrying the current title and revision', async () => {
        const { instance } = await boot({ ok: false, refusal: 'stale', title: 'Newer', origin: 'agent', revision: 5 });
        const response = await put(instance, { title: 'Mine', revision: 1 });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ code: 'TITLE_STALE', title: 'Newer', origin: 'agent', revision: 5 });
    });

    it('answers 404 for a missing task and 403 for a refused caller', async () => {
        const missing = await boot({ ok: false, refusal: 'missing' });
        expect((await put(missing.instance, { title: 'x', revision: 0 })).statusCode).toBe(404);
        const forbidden = await boot({ ok: false, refusal: 'forbidden' });
        const response = await put(forbidden.instance, { title: 'x', revision: 0 });
        expect(response.statusCode).toBe(403);
        expect(response.json().code).toBe('FORBIDDEN');
    });

    it('refuses an id that is not a uuid without asking the store', async () => {
        const { instance, calls } = await boot(OK);
        expect((await put(instance, { title: 'x', revision: 0 }, 'not-a-uuid')).statusCode).toBe(400);
        expect(calls).toEqual([]);
    });

    it('honors the control body limit', async () => {
        const { instance, calls } = await boot(OK);
        const response = await put(instance, { title: 'x', revision: 0, padding: 'p'.repeat(5000) });
        expect(response.statusCode).toBe(413);
        expect(calls).toEqual([]);
    });
});

describe('replay routes', () => {
    type Slice = Record<string, unknown>;

    async function bootSigned(slice: Slice, telemetry = stubTelemetryClient(), artifacts?: ArtifactStore) {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const config = testConfig({ auth: githubAuth() });
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({
                config,
                jobs: jobStoreSlice<JobStore>({ listReplayVerdicts: async () => [], ...slice }),
                telemetry,
                artifacts,
            }),
            auth,
        });
        track(instance);
        return { instance, member, cookie: await signedIn(auth, member) };
    }

    const get = (b: { instance: FastifyInstance; cookie: string }, url: string) =>
        b.instance.inject({ method: 'GET', url, headers: { cookie: b.cookie } });

    const jobOf = (id: string, over: Partial<Job>) =>
        ({
            id,
            rootJobId: id,
            status: 'succeeded',
            wallClockMs: 1000,
            agentTurns: 1,
            gates: [],
            publication: null,
            ...over,
        }) as unknown as Job;

    const metaOf = (id: string, sourceId: string | null, over: Partial<ReplayMeta> = {}): ReplayMeta => ({
        id,
        sourceId,
        status: 'failed',
        executor: null,
        model: null,
        overrides: {},
        startRevision: 'abc123',
        startExact: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: null,
        finishedAt: null,
        wallClockMs: null,
        agentTurns: null,
        ...over,
    });

    it("answers the replay beside its source with each run's own tokens", async () => {
        const { ids, facts } = activityWorld();
        const jobs = new Map<string, Job>([
            [
                ids.task,
                jobOf(ids.task, {
                    wallClockMs: 600000,
                    agentTurns: 12,
                    gates: [{ name: 'test', status: 'passed' }] as never,
                    publication: { prUrl: 'https://github.com/acme/web/pull/7' } as never,
                }),
            ],
            [
                ids.review,
                jobOf(ids.review, {
                    status: 'failed',
                    wallClockMs: 300000,
                    agentTurns: 5,
                    gates: [{ name: 'test', status: 'failed' }] as never,
                }),
            ],
        ]);
        const telemetry = stubTelemetryClient({ taskFacts: () => facts });
        const b = await bootSigned(
            {
                getReplayMeta: async () => metaOf(ids.review, ids.task),
                getRunEnvironment: async () => ({ imageId: null, gateConfig: null }),
                get: async (id: string) => jobs.get(id) ?? null,
            },
            telemetry
        );
        const response = await get(b, `/api/replays/${ids.review}`);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
            replay: { id: ids.review },
            comparison: {
                source: {
                    wallClockMs: 600000,
                    agentTurns: 12,
                    gates: [{ name: 'test', status: 'passed' }],
                    prUrl: 'https://github.com/acme/web/pull/7',
                    tokens: { input: 7, output: 100, cacheRead: null, cacheCreation: null },
                },
                replay: {
                    wallClockMs: 300000,
                    agentTurns: 5,
                    gates: [{ name: 'test', status: 'failed' }],
                    prUrl: null,
                },
                diff: null,
            },
        });
        expect(telemetry.activityCalls.map((c) => c.jobId).sort()).toEqual([ids.review, ids.task].sort());
    });

    it('answers a null source side when the source task is gone', async () => {
        const replayId = randomUUID();
        const b = await bootSigned({
            getReplayMeta: async () => metaOf(replayId, null),
            getRunEnvironment: async () => ({ imageId: null, gateConfig: null }),
            get: async (id: string) => jobOf(id, {}),
        });
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ replay: { sourceId: null }, comparison: { source: null } });
    });

    it('returns the run environment of both sides, null where unrecorded', async () => {
        const replayId = randomUUID();
        const sourceId = randomUUID();
        const b = await bootSigned({
            getReplayMeta: async () => metaOf(replayId, sourceId),
            get: async (id: string) => jobOf(id, {}),
            getRunEnvironment: async (id: string) =>
                id === replayId
                    ? { imageId: 'sha256:img-r', gateConfig: 'cfg-r' }
                    : { imageId: 'sha256:img-s', gateConfig: null },
        });
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(200);
        expect(response.json().comparison).toMatchObject({
            replay: {
                environment: {
                    imageId: 'sha256:img-r',
                    gateConfig: { sha256: createHash('sha256').update('cfg-r').digest('hex'), text: 'cfg-r' },
                },
            },
            source: { environment: { imageId: 'sha256:img-s', gateConfig: null } },
        });
    });

    it('does not answer null environments when the environment read fails', async () => {
        const replayId = randomUUID();
        const b = await bootSigned({
            getReplayMeta: async () => metaOf(replayId, randomUUID()),
            get: async (id: string) => jobOf(id, {}),
            getRunEnvironment: async () => {
                throw new Error('read failed');
            },
        });
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(500);
        expect(response.json().comparison).toBeUndefined();
    });

    it('refuses an id that is not a replay with NOT_FOUND and a bad id with BAD_ID', async () => {
        const b = await bootSigned({ getReplayMeta: async () => null });
        const missing = await get(b, `/api/replays/${randomUUID()}`);
        expect(missing.statusCode).toBe(404);
        expect(missing.json()).toMatchObject({ code: 'NOT_FOUND' });
        const bad = await get(b, '/api/replays/not-a-uuid');
        expect(bad.statusCode).toBe(400);
        expect(bad.json()).toMatchObject({ code: 'BAD_ID' });
    });

    it('answers unmeasured tokens when no usage evidence names the run', async () => {
        const replayId = randomUUID();
        const sourceId = randomUUID();
        const b = await bootSigned({
            getReplayMeta: async () => metaOf(replayId, sourceId),
            getRunEnvironment: async () => ({ imageId: null, gateConfig: null }),
            get: async (id: string) => jobOf(id, {}),
        });
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(200);
        expect(response.json().comparison).toMatchObject({
            source: { tokens: null, tokenState: 'unmeasured' },
            replay: { tokens: null, tokenState: 'unmeasured' },
        });
    });

    interface BundleStream {
        job: string;
        claimSeq: number;
        stream?: string;
        state: 'complete' | 'truncated' | 'partial' | null;
        cause?: string | null;
        chunks: { offset: number; bytes: number[] }[];
        /** What the summary says; defaults to the sum of the chunks. */
        summaryBytes?: number;
        /** Chunk offsets whose read answers null. */
        gone?: number[];
        listing?: 'empty';
    }

    const bundleStore = (streams: BundleStream[], failFor: string[] = []) =>
        ({
            async streamsOfJob(job: string): Promise<StreamSummary[]> {
                if (failFor.includes(job)) throw new Error('the stream read failed');
                return streams
                    .filter((s) => s.job === job)
                    .map((s) => ({
                        member: 'member-1',
                        root: job,
                        job,
                        claimSeq: s.claimSeq,
                        executor: 'claude-code',
                        session: 'sess',
                        stream: s.stream ?? 'result-bundle',
                        chunks: s.chunks.length,
                        bytes: s.summaryBytes ?? s.chunks.reduce((n, c) => n + c.bytes.length, 0),
                        manifest:
                            s.state === null
                                ? null
                                : {
                                      producer: 'exporter',
                                      schemaVersion: 1,
                                      startedAt: new Date('2026-01-01T00:00:00Z'),
                                      finishedAt: new Date('2026-01-01T00:05:00Z'),
                                      state: s.state,
                                      terminalCause: s.cause ?? null,
                                  },
                    })) as unknown as StreamSummary[];
            },
            async listChunks(ref: { job: string; claimSeq: number }) {
                const found = streams.find((s) => s.job === ref.job && s.claimSeq === ref.claimSeq);
                if (found?.listing === 'empty') return [];
                return (found?.chunks ?? []).map((c) => ({
                    offset: c.offset,
                    length: c.bytes.length,
                    sha256: '0'.repeat(64),
                }));
            },
            async readChunk(ref: { job: string; claimSeq: number }, offset: number) {
                const found = streams.find((s) => s.job === ref.job && s.claimSeq === ref.claimSeq);
                const chunk = found?.chunks.find((c) => c.offset === offset);
                if (!chunk || found?.gone?.includes(offset)) return null;
                return {
                    offset,
                    length: chunk.bytes.length,
                    sha256: '0'.repeat(64),
                    body: new Uint8Array(chunk.bytes),
                };
            },
        }) as unknown as ArtifactStore;

    /** A replay and its source, each a thread of the listed rows (oldest first). */
    const bundleWorld = () => {
        const replayId = randomUUID();
        const sourceId = randomUUID();
        const slice = {
            getReplayMeta: async () => metaOf(replayId, sourceId),
            get: async (id: string) => jobOf(id, {}),
            thread: async (id: string) => [jobOf(id, {})],
            getRunEnvironment: async () => ({ imageId: null, gateConfig: null }),
        };
        return { replayId, sourceId, slice };
    };

    it('the comparison names each side result bundle', async () => {
        const followUp = randomUUID();
        const { replayId, sourceId, slice } = bundleWorld();
        const threads: Record<string, string[]> = { [sourceId]: [sourceId, followUp] };
        const slice2 = {
            ...slice,
            thread: async (id: string) => (threads[id] ?? [id]).map((row) => jobOf(row, {})),
        };
        const artifacts = bundleStore([
            { job: replayId, claimSeq: 1, state: 'complete', chunks: [{ offset: 0, bytes: [1, 2, 3] }] },
            { job: sourceId, claimSeq: 1, state: 'partial', chunks: [{ offset: 0, bytes: [9] }] },
            { job: followUp, claimSeq: 2, state: 'complete', chunks: [{ offset: 0, bytes: [1, 2, 3, 4, 5] }] },
            { job: followUp, claimSeq: 1, state: 'partial', chunks: [{ offset: 0, bytes: [1] }] },
        ]);
        const b = await bootSigned(slice2, stubTelemetryClient(), artifacts);
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(200);
        expect(response.json().comparison).toMatchObject({
            replay: { resultBundle: { jobId: replayId, claimSeq: 1, state: 'complete', cause: null, bytes: 3 } },
            source: { resultBundle: { jobId: followUp, claimSeq: 2, state: 'complete', cause: null, bytes: 5 } },
        });
    });

    it('a truncated or missing result bundle is said, not hidden', async () => {
        const { replayId, slice } = bundleWorld();
        const artifacts = bundleStore([
            {
                job: replayId,
                claimSeq: 1,
                state: 'truncated',
                cause: 'result_bundle_cap',
                chunks: [{ offset: 0, bytes: [1, 2] }],
            },
        ]);
        const b = await bootSigned(slice, stubTelemetryClient(), artifacts);
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(200);
        const { comparison } = response.json();
        expect(comparison.replay.resultBundle).toMatchObject({ state: 'truncated', cause: 'result_bundle_cap' });
        expect(comparison.source.resultBundle).toBeNull();
    });

    it('a failed result bundle read is a 500', async () => {
        const { replayId, sourceId, slice } = bundleWorld();
        const stream: BundleStream = {
            job: replayId,
            claimSeq: 1,
            state: 'complete',
            chunks: [{ offset: 0, bytes: [1] }],
        };
        const failing = await bootSigned(slice, stubTelemetryClient(), bundleStore([stream], [sourceId]));
        const first = await get(failing, `/api/replays/${replayId}`);
        expect(first.statusCode).toBe(500);
        expect(first.json()).not.toHaveProperty('comparison');
        for (const answer of [null, []]) {
            const b = await bootSigned(
                { ...slice, thread: async (id: string) => (id === sourceId ? answer : [jobOf(id, {})]) },
                stubTelemetryClient(),
                bundleStore([stream])
            );
            const response = await get(b, `/api/replays/${replayId}`);
            expect(response.statusCode).toBe(500);
            expect(response.json()).not.toHaveProperty('comparison');
        }
    });

    it('the bundle route answers the complete bundle bytes', async () => {
        const { replayId, slice } = bundleWorld();
        const artifacts = bundleStore([
            {
                job: replayId,
                claimSeq: 1,
                state: 'complete',
                chunks: [
                    { offset: 0, bytes: [1, 2] },
                    { offset: 2, bytes: [3] },
                ],
            },
        ]);
        const b = await bootSigned(slice, stubTelemetryClient(), artifacts);
        const response = await get(b, `/api/replays/${replayId}/bundle?side=replay`);
        expect(response.statusCode).toBe(200);
        expect(response.headers['content-type']).toMatch(/^application\/octet-stream/);
        expect([...response.rawPayload]).toEqual([1, 2, 3]);
    });

    it('the bundle route refuses what it cannot answer whole', async () => {
        const { replayId, slice } = bundleWorld();
        const artifacts = bundleStore([
            {
                job: replayId,
                claimSeq: 1,
                state: 'truncated',
                cause: 'result_bundle_cap',
                chunks: [{ offset: 0, bytes: [1] }],
            },
        ]);
        const b = await bootSigned(slice, stubTelemetryClient(), artifacts);
        const truncated = await get(b, `/api/replays/${replayId}/bundle?side=replay`);
        expect(truncated.statusCode).toBe(409);
        expect(truncated.json()).toMatchObject({
            code: 'RESULT_BUNDLE_UNAVAILABLE',
            error: 'The result bundle is truncated (result_bundle_cap)',
        });
        const none = await get(b, `/api/replays/${replayId}/bundle?side=source`);
        expect(none.statusCode).toBe(404);
        expect(none.json()).toMatchObject({ code: 'NOT_FOUND' });
        const other = await get(b, `/api/replays/${replayId}/bundle?side=other`);
        expect(other.statusCode).toBe(400);
        expect(other.json()).toMatchObject({ code: 'BAD_QUERY' });
    });

    it('a missing bundle chunk is a 500, never a short body', async () => {
        const broken: Omit<BundleStream, 'job' | 'claimSeq'>[] = [
            {
                state: 'complete',
                chunks: [
                    { offset: 0, bytes: [1, 2] },
                    { offset: 2, bytes: [3] },
                ],
                gone: [0],
            },
            {
                state: 'complete',
                chunks: [
                    { offset: 0, bytes: [1, 2] },
                    { offset: 2, bytes: [3] },
                ],
                gone: [2],
            },
            { state: 'complete', chunks: [{ offset: 0, bytes: [1, 2] }], listing: 'empty' },
            {
                state: 'complete',
                chunks: [
                    { offset: 0, bytes: [1, 2] },
                    { offset: 3, bytes: [3] },
                ],
            },
            {
                state: 'complete',
                chunks: [
                    { offset: 0, bytes: [1, 2] },
                    { offset: 2, bytes: [3] },
                ],
                summaryBytes: 4,
            },
        ];
        for (const stream of broken) {
            const { replayId, slice } = bundleWorld();
            const b = await bootSigned(
                slice,
                stubTelemetryClient(),
                bundleStore([{ ...stream, job: replayId, claimSeq: 1 }])
            );
            const response = await get(b, `/api/replays/${replayId}/bundle?side=replay`);
            expect(response.statusCode).toBe(500);
            expect(response.headers['content-type']).toMatch(/^application\/json/);
            expect(response.json()).toHaveProperty('code');
        }
    });

    const verdictOf = (input: ReplayVerdictInput): ReplayVerdict => ({
        verifier: input.verifier,
        status: input.status,
        summary: input.summary,
        detailsUrl: input.detailsUrl,
        reportedBy: input.reportedBy,
        createdAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
    });

    const postVerdict = (b: { instance: FastifyInstance; cookie: string }, url: string, payload: unknown) =>
        b.instance.inject({
            method: 'POST',
            url,
            payload: payload as object,
            ...(b.cookie === '' ? {} : { headers: { cookie: b.cookie } }),
        });

    it('stores a verdict under the signed-in member', async () => {
        const received: ReplayVerdictInput[] = [];
        const b = await bootSigned({
            putReplayVerdict: async (input: ReplayVerdictInput) => {
                received.push(input);
                return verdictOf(input);
            },
        });
        const replayId = randomUUID();
        const response = await postVerdict(b, `/api/replays/${replayId}/verdicts`, {
            verifier: 'tests',
            status: 'diverged',
            summary: '  3 failed  ',
            detailsUrl: 'https://ci.example.test/run/1',
        });
        const expected = {
            replayId,
            verifier: 'tests',
            status: 'diverged',
            summary: '3 failed',
            detailsUrl: 'https://ci.example.test/run/1',
            reportedBy: b.member.user.id,
        };
        expect(response.statusCode).toBe(200);
        expect(received).toEqual([expected]);
        expect(response.json()).toEqual({ verdict: verdictOf(expected as ReplayVerdictInput) });
    });

    it('refuses an invalid verdict body field by field', async () => {
        const received: ReplayVerdictInput[] = [];
        const b = await bootSigned({
            putReplayVerdict: async (input: ReplayVerdictInput) => {
                received.push(input);
                return verdictOf(input);
            },
        });
        const verifier =
            "verifier must be 1 to 64 characters of letters, digits, '.', '_' or '-', starting with a letter or digit";
        const status = 'status must be one of pending, equivalent, diverged, inconclusive';
        const summary = 'summary must be one line of 1 to 500 characters';
        const url = 'detailsUrl must be an http or https URL of at most 2048 characters';
        const valid = { verifier: 'tests', status: 'pending', summary: 'running' };
        const rows: [string, Record<string, unknown>, string][] = [
            ['missing verifier', { ...valid, verifier: undefined }, verifier],
            ['verifier with a space', { ...valid, verifier: 'bad name' }, verifier],
            ['65-character verifier', { ...valid, verifier: 'v'.repeat(65) }, verifier],
            ['unknown status', { ...valid, status: 'done' }, status],
            ['missing summary', { ...valid, summary: undefined }, summary],
            ['501-character summary', { ...valid, summary: 's'.repeat(501) }, summary],
            ['inner newline', { ...valid, summary: 'run\nning' }, summary],
            ['leading newline', { ...valid, summary: '\nrunning' }, summary],
            ['trailing newline', { ...valid, summary: 'running\n' }, summary],
            ['blank summary', { ...valid, summary: '   ' }, summary],
            ['ftp URL', { ...valid, detailsUrl: 'ftp://x.example.test/a' }, url],
            ['2049-character URL', { ...valid, detailsUrl: `https://x.example.test/${'a'.repeat(2026)}` }, url],
            ['not a URL', { ...valid, detailsUrl: 'not a url' }, url],
        ];
        for (const [label, payload, message] of rows) {
            const response = await postVerdict(b, `/api/replays/${randomUUID()}/verdicts`, payload);
            expect(response.statusCode, label).toBe(400);
            expect(response.json(), label).toMatchObject({ code: 'BAD_BODY', error: message });
        }
        expect(received).toEqual([]);
    });

    it('refuses a verdict for a bad id, an unknown replay and no caller', async () => {
        const b = await bootSigned({ putReplayVerdict: async () => null });
        const valid = { verifier: 'tests', status: 'pending', summary: 'running' };
        const badId = await postVerdict(b, '/api/replays/not-a-uuid/verdicts', valid);
        expect(badId.statusCode).toBe(400);
        expect(badId.json()).toMatchObject({ code: 'BAD_ID' });
        const url = `/api/replays/${randomUUID()}/verdicts`;
        const missing = await postVerdict(b, url, valid);
        expect(missing.statusCode).toBe(404);
        expect(missing.json()).toMatchObject({ code: 'NOT_FOUND' });
        const anonymous = await postVerdict({ instance: b.instance, cookie: '' }, url, valid);
        expect(anonymous.statusCode).toBe(401);
    });

    it('answers the verdicts beside the comparison', async () => {
        const replayId = randomUUID();
        const verdicts = ['lint', 'tests'].map((verifier) =>
            verdictOf({
                replayId,
                verifier,
                status: 'equivalent',
                summary: 'clean',
                detailsUrl: null,
                reportedBy: randomUUID(),
            })
        );
        const b = await bootSigned({
            getReplayMeta: async () => metaOf(replayId, null),
            get: async (id: string) => jobOf(id, {}),
            getRunEnvironment: async () => ({ imageId: null, gateConfig: null }),
            listReplayVerdicts: async () => verdicts,
        });
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ replay: { id: replayId }, comparison: {}, verdicts });
    });

    it('answers an error when the verdict read fails', async () => {
        const replayId = randomUUID();
        const calls: string[] = [];
        const b = await bootSigned({
            getReplayMeta: async () => metaOf(replayId, null),
            get: async (id: string) => jobOf(id, {}),
            getRunEnvironment: async () => ({ imageId: null, gateConfig: null }),
            listReplayVerdicts: async (id: string) => {
                calls.push(id);
                throw new Error('read failed');
            },
        });
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(500);
        expect(response.json()).not.toHaveProperty('verdicts');
        expect(calls).toEqual([replayId]);
    });

    it('reads the diff stat from the first summary line', () => {
        const text = [
            '{"replayDiff":1}',
            ' 3 files changed.txt | 4 ++--',
            ' 3 files changed, 10 insertions(+), 2 deletions(-)',
            'diff --git a/x b/x',
            ' 9 files changed, 1 insertion(+)',
        ].join('\n');
        expect(diffStatOf(text)).toEqual({ files: 3, insertions: 10, deletions: 2 });
        expect(diffStatOf('{"replayDiff":1}\nno summary here\n')).toBeNull();
        expect(diffStatOf(' 1 file changed, 4 insertions(+)')).toEqual({ files: 1, insertions: 4, deletions: 0 });
    });

    it('lists replays through the store with the source and limit filters', async () => {
        const seen: unknown[] = [];
        const row = metaOf(randomUUID(), randomUUID());
        const b = await bootSigned({
            listReplays: async (options: unknown) => {
                seen.push(options);
                return [row];
            },
        });
        const source = randomUUID();
        for (const url of ['/api/replays', `/api/replays?source=${source}&limit=5`]) {
            const response = await get(b, url);
            expect(response.statusCode).toBe(200);
            expect(response.json()).toEqual({ replays: [row] });
        }
        expect(seen).toEqual([
            { source: null, limit: 20 },
            { source, limit: 5 },
        ]);
    });

    it('refuses a malformed source or limit and reads nothing', async () => {
        const b = await bootSigned({
            listReplays: async () => {
                throw new Error('must not be called');
            },
        });
        for (const [query, code] of [
            ['?source=nope', 'BAD_ID'],
            ['?limit=0', 'BAD_LIMIT'],
            ['?limit=101', 'BAD_LIMIT'],
            ['?limit=x', 'BAD_LIMIT'],
        ] as const) {
            const response = await get(b, `/api/replays${query}`);
            expect(response.statusCode).toBe(400);
            expect(response.json()).toMatchObject({ code });
        }
    });

    type CreateAnswer =
        | { result: 'created'; id: string; startRevision: string; startExact: boolean }
        | { result: 'missing' }
        | { result: 'refused'; code: string };
    interface CreateCall {
        request: Record<string, unknown>;
        readers: { checkpointBase: unknown; prMergeBase: unknown };
    }
    const SOURCE = randomUUID();
    const created = (startExact: boolean): CreateAnswer => ({
        result: 'created',
        id: randomUUID(),
        startRevision: 'abc123',
        startExact,
    });

    function createSlice(answer: () => Promise<CreateAnswer>) {
        const calls: CreateCall[] = [];
        const slice: Slice = {
            createReplay: async (request: CreateCall['request'], readers: CreateCall['readers']) => {
                calls.push({ request, readers });
                return await answer();
            },
        };
        return { calls, slice };
    }
    const mustNotCall = async (): Promise<CreateAnswer> => {
        throw new Error('must not be called');
    };

    async function bootAnon(slice: Slice) {
        const config = testConfig();
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({ config, jobs: jobStoreSlice<JobStore>(slice), telemetry: stubTelemetryClient() }),
        });
        track(instance);
        return { instance, cookie: '' };
    }

    const post = (b: { instance: FastifyInstance; cookie: string }, payload: unknown) =>
        b.instance.inject({
            method: 'POST',
            url: '/api/replays',
            payload: payload as object,
            ...(b.cookie === '' ? {} : { headers: { cookie: b.cookie } }),
        });

    it('queues a replay with the overrides and answers approximate for an inexact start', async () => {
        const { calls, slice } = createSlice(async () => created(false));
        const b = await bootSigned(slice);
        const response = await post(b, {
            source: SOURCE,
            model: 'm1',
            prompt: 'do x',
            skills: ['a'],
            executor: 'fast',
        });
        expect(response.statusCode).toBe(201);
        expect(response.json()).toEqual({ id: expect.any(String), status: 'queued', approximate: true });
        expect(calls).toHaveLength(1);
        expect(calls[0]!.request).toEqual({
            source: SOURCE,
            requesterId: b.member.user.id,
            overrides: { executor: 'fast', model: 'm1', prompt: 'do x', skills: ['a'] },
        });
        expect(typeof calls[0]!.readers.checkpointBase).toBe('function');
        expect(typeof calls[0]!.readers.prMergeBase).toBe('function');
    });

    it('queues a replay with no overrides as an empty override set', async () => {
        const { calls, slice } = createSlice(async () => created(true));
        const b = await bootSigned(slice);
        const response = await post(b, { source: SOURCE });
        expect(response.statusCode).toBe(201);
        expect(response.json()).toMatchObject({ approximate: false });
        expect(calls[0]!.request).toMatchObject({ overrides: {} });
    });

    it('refuses a malformed body with its code and never calls createReplay', async () => {
        const b = await bootSigned(createSlice(mustNotCall).slice);
        for (const [payload, code] of [
            [{}, 'BAD_ID'],
            [{ source: 'x' }, 'BAD_ID'],
            [{ source: SOURCE, prompt: '  ' }, 'BAD_COMMAND'],
            [{ source: SOURCE, skills: 'a' }, 'BAD_SKILLS'],
            [{ source: SOURCE, executor: 7 }, 'BAD_EXECUTOR'],
            [{ source: SOURCE, model: '' }, 'BAD_BODY'],
        ] as const) {
            const response = await post(b, payload);
            expect(response.statusCode).toBe(400);
            expect(response.json()).toMatchObject({ code });
        }
    });

    it('maps each createReplay answer and thrown refusal to its status and code', async () => {
        let next: () => Promise<CreateAnswer> = async () => created(true);
        const b = await bootSigned(createSlice(() => next()).slice);
        const cases: [() => Promise<CreateAnswer>, number, string][] = [
            [async () => ({ result: 'missing' }), 404, 'NOT_FOUND'],
            [async () => ({ result: 'refused', code: 'REPLAY_SOURCE_UNAVAILABLE' }), 422, 'REPLAY_SOURCE_UNAVAILABLE'],
            [async () => ({ result: 'refused', code: 'REPLAY_SOURCE_INVALID' }), 422, 'REPLAY_SOURCE_INVALID'],
            [async () => ({ result: 'refused', code: 'REPLAY_SOURCE_SUBTASK' }), 422, 'REPLAY_SOURCE_SUBTASK'],
            [
                async () => {
                    throw Object.assign(new Error('replay limit reached: 2 active replays'), { code: 'REPLAY_LIMIT' });
                },
                429,
                'REPLAY_LIMIT',
            ],
            [
                async () => {
                    throw new ReplayReadError('x');
                },
                503,
                'UNAVAILABLE',
            ],
        ];
        for (const [answer, status, code] of cases) {
            next = answer;
            const response = await post(b, { source: SOURCE });
            expect(response.statusCode).toBe(status);
            expect(response.json()).toMatchObject({ code });
        }
    });

    it('passes the executor scope to createReplay and sends none when absent', async () => {
        const { calls, slice } = createSlice(async () => created(true));
        const b = await bootSigned(slice);
        expect((await post(b, { source: SOURCE, executor: 'team-runner', executorScope: 'org' })).statusCode).toBe(201);
        expect((await post(b, { source: SOURCE, executor: 'mine', executorScope: null })).statusCode).toBe(201);
        expect(calls[0]!.request).toMatchObject({ overrides: { executor: 'team-runner' }, executorScope: 'org' });
        expect(calls[1]!.request).toMatchObject({ overrides: { executor: 'mine' } });
        expect('executorScope' in calls[1]!.request).toBe(false);
    });

    it('refuses an unknown executor scope and never calls createReplay', async () => {
        const b = await bootSigned(createSlice(mustNotCall).slice);
        const response = await post(b, { source: SOURCE, executor: 'x', executorScope: 'repo' });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
            code: 'BAD_EXECUTOR_SCOPE',
            error: 'executorScope must be one of: user, org',
        });
    });

    it('refuses a request with no person behind it and never calls createReplay', async () => {
        const b = await bootAnon(createSlice(mustNotCall).slice);
        const response = await post(b, { source: SOURCE });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    });
});
