import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildJobFamilyApp } from './harness-job-family.js';
import type { JobStore } from '../src/db/jobs/job-store-types.js';
import type { PhaseCheckpointStore } from '../src/db/jobs/job-store-phase-checkpoints.js';
import type { SourceStore } from '../src/db/jobs/job-store-source.js';
import type { StartRevisionResult, StartRevisionStore } from '../src/db/jobs/job-store-start-revision.js';
import { trackApps } from './helpers-http.js';
import { testConfig } from './helpers-config.js';
import { staticRegistry, jobStoreSlice } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';

/**
 * Issue #829 (G6): `POST /api/jobs/:id/phase-checkpoint` records a post-run phase's outcome under
 * the attempt's lease; `POST /api/jobs/:id/phase-checkpoints` reads the run's back for the driver
 * that adopted or took over.
 */
const track = trackApps();
const ID = '11111111-1111-4111-8111-111111111111';
const TOKEN = '22222222-2222-4222-8222-222222222222';

type Written = Parameters<PhaseCheckpointStore['writePhaseCheckpoint']>;
type Answer = 'ok' | 'lost' | 'missing' | 'conflict';

function stubStore(answer: Answer = 'ok') {
    const written: Written[] = [];
    const read: [string, string, number][] = [];
    const store = jobStoreSlice<PhaseCheckpointStore>({
        async writePhaseCheckpoint(...args: Written) {
            written.push(args);
            return { result: answer };
        },
        async readPhaseCheckpoints(id: string, leaseToken: string, runClaimSeq: number) {
            read.push([id, leaseToken, runClaimSeq]);
            return answer === 'ok'
                ? {
                      result: 'ok' as const,
                      checkpoints: [{ phase: 'gates' as const, claimSeq: 2, tree: 'h:2', result: { v: 1 } }],
                  }
                : { result: answer === 'conflict' ? ('lost' as const) : answer };
        },
    });
    return { store, written, read };
}

async function harnessWith(jobs: JobStore): Promise<FastifyInstance> {
    const config = testConfig();
    const instance = await buildJobFamilyApp({
        config,
        orgs: staticRegistry({ config, jobs, telemetry: stubTelemetryClient() }),
    });
    track(instance);
    return instance;
}

const post = (instance: FastifyInstance, url: string, payload: unknown) =>
    instance.inject({ method: 'POST', url, payload: payload as object });

const good = { leaseToken: TOKEN, runClaimSeq: 2, phase: 'gates', tree: 'h:2', result: { verdict: 'passed' } };

describe('POST /api/jobs/:id/phase-checkpoint', () => {
    it('stores the checkpoint under the lease', async () => {
        const { store, written } = stubStore();
        const res = await post(await harnessWith(store), `/api/jobs/${ID}/phase-checkpoint`, good);
        expect(res.statusCode).toBe(200);
        expect(written).toEqual([
            [ID, TOKEN, { runClaimSeq: 2, phase: 'gates', tree: 'h:2', result: { verdict: 'passed' } }],
        ]);
    });

    it('takes the pre-agent setup phase (issue #917)', async () => {
        const { store, written } = stubStore();
        const result = { failure: { exitCode: 7, output: 'npm ERR!' } };
        const res = await post(await harnessWith(store), `/api/jobs/${ID}/phase-checkpoint`, {
            ...good,
            phase: 'setup',
            tree: null,
            result,
        });
        expect(res.statusCode).toBe(200);
        expect(written[0]![2]).toMatchObject({ phase: 'setup', result });
    });

    it('takes a null tree and a null result', async () => {
        const { store, written } = stubStore();
        const res = await post(await harnessWith(store), `/api/jobs/${ID}/phase-checkpoint`, {
            ...good,
            phase: 'publish',
            tree: null,
            result: null,
        });
        expect(res.statusCode).toBe(200);
        expect(written[0]![2]).toMatchObject({ tree: null, result: null });
    });

    it.each([
        ['a bad token', { leaseToken: 'nope' }],
        ['an unknown phase', { phase: 'merge' }],
        ['a fractional run claim', { runClaimSeq: 1.5 }],
        ['a zero run claim', { runClaimSeq: 0 }],
        ['a string run claim', { runClaimSeq: '2' }],
        ['a numeric tree', { tree: 7 }],
        ['a missing result', { result: undefined }],
    ])('refuses %s with 400 and stores nothing', async (_label, patch) => {
        const { store, written } = stubStore();
        const res = await post(await harnessWith(store), `/api/jobs/${ID}/phase-checkpoint`, { ...good, ...patch });
        expect(res.statusCode).toBe(400);
        expect(written).toEqual([]);
    });

    it.each([
        ['missing', 404, 'NOT_FOUND'],
        ['lost', 409, 'LEASE_LOST'],
        ['conflict', 409, 'PHASE_CHECKPOINT_CONFLICT'],
    ] as const)('answers %s as %i with code %s', async (answer, status, code) => {
        const res = await post(await harnessWith(stubStore(answer).store), `/api/jobs/${ID}/phase-checkpoint`, good);
        expect(res.statusCode).toBe(status);
        expect(res.json()).toMatchObject({ code });
    });
});

describe('POST /api/jobs/:id/phase-checkpoints', () => {
    it('answers the run checkpoints', async () => {
        const { store, read } = stubStore();
        const res = await post(await harnessWith(store), `/api/jobs/${ID}/phase-checkpoints`, {
            leaseToken: TOKEN,
            runClaimSeq: 2,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ checkpoints: [{ phase: 'gates', claimSeq: 2, tree: 'h:2', result: { v: 1 } }] });
        expect(read).toEqual([[ID, TOKEN, 2]]);
    });

    it('refuses a bad token or run claim with 400', async () => {
        const instance = await harnessWith(stubStore().store);
        for (const payload of [
            { leaseToken: 'x', runClaimSeq: 2 },
            { leaseToken: TOKEN, runClaimSeq: 0 },
        ]) {
            expect((await post(instance, `/api/jobs/${ID}/phase-checkpoints`, payload)).statusCode).toBe(400);
        }
    });

    it('answers a lost lease as 409 and an unknown job as 404', async () => {
        const body = { leaseToken: TOKEN, runClaimSeq: 2 };
        expect(
            (await post(await harnessWith(stubStore('lost').store), `/api/jobs/${ID}/phase-checkpoints`, body))
                .statusCode
        ).toBe(409);
        expect(
            (await post(await harnessWith(stubStore('missing').store), `/api/jobs/${ID}/phase-checkpoints`, body))
                .statusCode
        ).toBe(404);
    });
});

/** `POST /api/jobs/:id/start-revision` records a root's start commit and base under the attempt's lease. */
const HEAD = 'a1'.repeat(20);
const BASE = 'b2'.repeat(20);
type RevisionWritten = Parameters<StartRevisionStore['recordStartRevision']>;
type RevisionAnswer = 'ok' | 'kept' | 'lost' | 'missing';

function stubRevisionStore(answer: RevisionAnswer = 'ok', startRevision?: string) {
    const written: RevisionWritten[] = [];
    const store = jobStoreSlice<StartRevisionStore>({
        async recordStartRevision(...args: RevisionWritten) {
            written.push(args);
            return { result: answer, ...(startRevision ? { startRevision } : {}) } as StartRevisionResult;
        },
    });
    return { store, written };
}

const postRevision = (instance: FastifyInstance, payload: unknown) =>
    instance.inject({ method: 'POST', url: `/api/jobs/${ID}/start-revision`, payload: payload as object });

const goodRevision = { leaseToken: TOKEN, head: HEAD, base: BASE };

describe('POST /api/jobs/:id/start-revision', () => {
    it('records the start commit and base under the lease', async () => {
        const { store, written } = stubRevisionStore();
        const res = await postRevision(await harnessWith(store), goodRevision);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ id: ID, recorded: true });
        expect(written).toEqual([[ID, TOKEN, { head: HEAD, base: BASE }]]);
    });

    it('answers the commit the thread holds where the store names it, recorded now or before', async () => {
        for (const [answer, recorded] of [
            ['ok', true],
            ['kept', false],
        ] as const) {
            const res = await postRevision(await harnessWith(stubRevisionStore(answer, BASE).store), goodRevision);
            expect(res.json()).toEqual({ id: ID, recorded, startRevision: BASE });
        }
    });

    it('answers recorded false when the store kept an earlier recording', async () => {
        const res = await postRevision(await harnessWith(stubRevisionStore('kept').store), goodRevision);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ id: ID, recorded: false });
    });

    it.each([
        ['a branch name as head', { head: 'main' }],
        ['an uppercase head', { head: 'A1'.repeat(20) }],
        ['a 39-digit base', { base: 'b2'.repeat(19) + 'b' }],
        ['a missing base', { base: undefined }],
        ['a numeric head', { head: 7 }],
        ['a bad lease token', { leaseToken: 'nope' }],
    ])('refuses a head or base that is not a full lowercase git object name (%s)', async (_label, patch) => {
        const { store, written } = stubRevisionStore();
        const res = await postRevision(await harnessWith(store), { ...goodRevision, ...patch });
        expect(res.statusCode).toBe(400);
        expect(written).toEqual([]);
    });

    it.each([
        ['missing', 404, 'NOT_FOUND'],
        ['lost', 409, 'LEASE_LOST'],
    ] as const)('answers a lost lease as 409 and an unknown job as 404 (%s)', async (answer, status, code) => {
        const res = await postRevision(await harnessWith(stubRevisionStore(answer).store), goodRevision);
        expect(res.statusCode).toBe(status);
        expect(res.json()).toMatchObject({ code });
    });
});

/** The worker routes of a subtask's source (204): the identity of its volume and the digest of its files. */
describe('POST /api/jobs/:id/source-volume and /source-fingerprint', () => {
    const volume = (instance: FastifyInstance, payload: unknown) =>
        instance.inject({ method: 'POST', url: `/api/jobs/${ID}/source-volume`, payload: payload as object });
    const fingerprint = (instance: FastifyInstance, payload: unknown) =>
        instance.inject({ method: 'POST', url: `/api/jobs/${ID}/source-fingerprint`, payload: payload as object });
    const stubSource = (answer: 'ok' | 'lost' | 'missing' = 'ok', state: 'recorded' | 'replaced' = 'recorded') => {
        const written: unknown[][] = [];
        const store = jobStoreSlice<SourceStore>({
            async recordSourceVolume(...args: unknown[]) {
                written.push(args);
                return answer === 'ok' ? { result: 'ok', state } : { result: answer };
            },
            async recordSourceFingerprint(id: string, lease: string, value: string) {
                written.push([id, lease, value]);
                return answer === 'ok' ? { result: 'ok', fingerprint: 'first-value' } : { result: answer };
            },
        });
        return { store, written };
    };

    it.each(['recorded', 'replaced'] as const)('answers %s as the store says', async (state) => {
        const { store, written } = stubSource('ok', state);
        const res = await volume(await harnessWith(store), { leaseToken: TOKEN, identity: 'uid-1' });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ state });
        expect(written).toEqual([[ID, TOKEN, 'uid-1']]);
    });

    it('answers the fingerprint the run holds, not the one it sent', async () => {
        const res = await fingerprint(await harnessWith(stubSource().store), { leaseToken: TOKEN, fingerprint: 'abc' });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ fingerprint: 'first-value' });
    });

    it.each([
        ['an empty identity', { identity: '' }],
        ['a numeric identity', { identity: 7 }],
        ['an identity of 513 characters', { identity: 'x'.repeat(513) }],
        ['no identity', { identity: undefined }],
    ])('refuses %s', async (_label, patch) => {
        const { store, written } = stubSource();
        const res = await volume(await harnessWith(store), { leaseToken: TOKEN, ...patch });
        expect(res.statusCode).toBe(400);
        expect(written).toEqual([]);
    });

    it('refuses an empty or over-long fingerprint', async () => {
        const instance = await harnessWith(stubSource().store);
        for (const value of ['', 'x'.repeat(513), 3]) {
            expect((await fingerprint(instance, { leaseToken: TOKEN, fingerprint: value })).statusCode).toBe(400);
        }
    });

    it.each([
        ['missing', 404, 'NOT_FOUND'],
        ['lost', 409, 'LEASE_LOST'],
    ] as const)('answers a lost lease as 409 and an unknown run as 404 (%s)', async (answer, status, code) => {
        const instance = await harnessWith(stubSource(answer).store);
        for (const res of [
            await volume(instance, { leaseToken: TOKEN, identity: 'uid-1' }),
            await fingerprint(instance, { leaseToken: TOKEN, fingerprint: 'abc' }),
        ]) {
            expect(res.statusCode).toBe(status);
            expect(res.json()).toMatchObject({ code });
        }
    });
});
