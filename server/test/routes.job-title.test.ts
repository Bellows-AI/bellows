import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildJobFamilyApp } from './harness-job-family.js';
import type { JobStore } from '../src/db/jobs/job-store-types.js';
import type { RenameTaskResult } from '../src/db/jobs/job-store-title.js';
import { trackApps } from './helpers-http.js';
import { testConfig } from './helpers-config.js';
import { jobStoreSlice, staticRegistry } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';
import { randomUUID } from 'node:crypto';
import type { Job } from '../src/db/jobs/job-store-job-types.js';
import type { ReplayMeta } from '../src/db/jobs/job-store-replay-reads.js';
import { diffStatOf } from '../src/routes/replays.js';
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

    async function bootSigned(slice: Slice, telemetry = stubTelemetryClient()) {
        const auth = memoryAuthStore();
        const member = auth.seedMember('test-org', 'octocat');
        const config = testConfig({ auth: githubAuth() });
        const instance = await buildJobsApp({
            config,
            orgs: staticRegistry({ config, jobs: jobStoreSlice<JobStore>(slice), telemetry }),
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

    it('answers the replay beside its source with each run\'s own tokens', async () => {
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
            get: async (id: string) => jobOf(id, {}),
        });
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ replay: { sourceId: null }, comparison: { source: null } });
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
            get: async (id: string) => jobOf(id, {}),
        });
        const response = await get(b, `/api/replays/${replayId}`);
        expect(response.statusCode).toBe(200);
        expect(response.json().comparison).toMatchObject({
            source: { tokens: null, tokenState: 'unmeasured' },
            replay: { tokens: null, tokenState: 'unmeasured' },
        });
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
});
