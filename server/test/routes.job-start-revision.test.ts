import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildJobFamilyApp } from './harness-job-family.js';
import type { JobStore } from '../src/db/jobs/job-store-types.js';
import type { StartRevisionStore } from '../src/db/jobs/job-store-start-revision.js';
import { trackApps } from './helpers-http.js';
import { testConfig } from './helpers-config.js';
import { staticRegistry, jobStoreSlice } from './helpers-registry.js';
import { stubTelemetryClient } from './helpers-telemetry.js';

/** `POST /api/jobs/:id/start-revision` records a root's start commit and base under the attempt's lease. */
const track = trackApps();
const ID = '11111111-1111-4111-8111-111111111111';
const TOKEN = '22222222-2222-4222-8222-222222222222';
const HEAD = 'a1'.repeat(20);
const BASE = 'b2'.repeat(20);

type Written = Parameters<StartRevisionStore['recordStartRevision']>;
type Answer = 'ok' | 'kept' | 'lost' | 'missing';

function stubStore(answer: Answer = 'ok') {
    const written: Written[] = [];
    const store = jobStoreSlice<StartRevisionStore>({
        async recordStartRevision(...args: Written) {
            written.push(args);
            return { result: answer };
        },
    });
    return { store, written };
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

const post = (instance: FastifyInstance, payload: unknown) =>
    instance.inject({ method: 'POST', url: `/api/jobs/${ID}/start-revision`, payload: payload as object });

const good = { leaseToken: TOKEN, head: HEAD, base: BASE };

describe('POST /api/jobs/:id/start-revision', () => {
    it('records the start commit and base under the lease', async () => {
        const { store, written } = stubStore();
        const res = await post(await harnessWith(store), good);
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ id: ID, recorded: true });
        expect(written).toEqual([[ID, TOKEN, { head: HEAD, base: BASE }]]);
    });

    it('answers recorded false when the store kept an earlier recording', async () => {
        const res = await post(await harnessWith(stubStore('kept').store), good);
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
        const { store, written } = stubStore();
        const res = await post(await harnessWith(store), { ...good, ...patch });
        expect(res.statusCode).toBe(400);
        expect(written).toEqual([]);
    });

    it.each([
        ['missing', 404, 'NOT_FOUND'],
        ['lost', 409, 'LEASE_LOST'],
    ] as const)('answers a lost lease as 409 and an unknown job as 404 (%s)', async (answer, status, code) => {
        const res = await post(await harnessWith(stubStore(answer).store), good);
        expect(res.statusCode).toBe(status);
        expect(res.json()).toMatchObject({ code });
    });
});
