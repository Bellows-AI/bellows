import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createArtifactStore, type ArtifactStore } from '../src/db/artifact-store.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { BACKENDS } from '../test/artifacts-backends.js';
import { testOrg } from './fixtures-accounts.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, threadActionMethods, titleMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * Issue #775, slice 3: what a live lease may read of its thread when the driver restores — the root
 * row's checkpoint pointer and the thread's job rows, and nothing for a lost, unknown or foreign lease.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const WORKER = 'worker-1';
const db = useTestDb({ orgs: [ORG] });

let sql: Sql;
let jobs: JobSlices;
let artifacts: ArtifactStore;
const filesystem = BACKENDS.find((backend) => backend.name === 'filesystem')!;

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    jobs = jobStoreOf({ sql, orgId: ORG });
    artifacts = createArtifactStore({
        sql,
        orgId: ORG,
        ready: Promise.resolve(),
        objects: await filesystem.make(),
        prefix: filesystem.prefix,
    });
});

const claim = async (): Promise<Claim> => {
    const c = await jobs.claim(WORKER, 60);
    if (!c) throw new Error('nothing was claimable');
    return c;
};

const COMPLETE = {
    producer: 'supervisor',
    schemaVersion: 1,
    startedAt: new Date('2026-01-01T00:00:00Z'),
    finishedAt: new Date('2026-01-01T00:05:00Z'),
    state: 'complete' as const,
};

async function task(command: string) {
    const created = await jobs.create(command, null, { repo: null, executor: null });
    if (typeof created === 'string') throw new Error(created);
    const first = await claim();
    expect(first.id).toBe(created.id);
    return { id: created.id, first };
}

describe.skipIf(!enabled)('restoreScope — database', () => {
    it('answers none for a thread with no checkpoint, naming the root and the thread rows', async () => {
        const t = await task('first');
        const answer = await jobs.restoreScope(t.id, t.first.leaseToken);
        expect(answer).toMatchObject({
            result: 'ok',
            scope: { root: t.id, checkpoint: null, jobs: [{ id: t.id, claimSeq: t.first.claimSeq }] },
        });
    });

    it('returns the pointer the root row holds, as the manifest finalize wrote it', async () => {
        const t = await task('with a checkpoint');
        const scope = (await jobs.artifactScope(t.id))!;
        const ref = {
            member: scope.member ?? 'unattributed',
            root: scope.root,
            job: t.id,
            claimSeq: t.first.claimSeq,
            executor: 'claude-code',
            session: 'sess-1',
            stream: 'checkpoint',
        };
        await artifacts.putChunk(ref, 0, new Uint8Array([1, 2, 3]));
        await artifacts.finalize(ref, COMPLETE);
        const answer = await jobs.restoreScope(t.id, t.first.leaseToken);
        if (answer.result !== 'ok') throw new Error(`expected ok, got ${answer.result}`);
        expect(answer.scope.checkpoint).toMatchObject({
            jobId: t.id,
            claimSeq: t.first.claimSeq,
            executor: 'claude-code',
            session: 'sess-1',
            truncated: false,
            cause: null,
        });
        expect(answer.scope.checkpoint!.finalizedAt).toBeInstanceOf(Date);
    });

    describe('whether an attempt may have run after the checkpoint', () => {
        /** A thread whose first claim stored a checkpoint. */
        const checkpointed = async () => {
            const t = await task('checkpointed');
            const ref = {
                member: 'unattributed',
                root: t.id,
                job: t.id,
                claimSeq: t.first.claimSeq,
                executor: 'claude-code',
                session: 'sess-1',
                stream: 'checkpoint',
            };
            await artifacts.putChunk(ref, 0, new Uint8Array([1, 2, 3]));
            await artifacts.finalize(ref, COMPLETE);
            return t;
        };
        const followUp = async (parent: string) => {
            await sql`update job set status = 'succeeded', lease_token = null where id = ${parent}`;
            const follow = await jobs.createFollowUp(parent, 'more', null);
            if (typeof follow === 'string') throw new Error(follow);
            const claimed = await claim();
            expect(claimed.id).toBe(follow.id);
            return claimed;
        };
        /** The claim's lease lapses with this launch on record, and the row is claimed again. */
        const reclaim = async (held: Claim, launch: string) => {
            await sql`update job_execution set launch = ${launch} where job_id = ${held.id} and claim_seq = ${held.claimSeq}`;
            await sql`update job set lease_expires_at = now() - interval '1 minute' where id = ${held.id}`;
            const next = await claim();
            expect(next.id).toBe(held.id);
            expect(next.claimSeq).toBeGreaterThan(held.claimSeq);
            return next;
        };
        const supersededFor = async (held: Claim) => {
            const answer = await jobs.restoreScope(held.id, held.leaseToken);
            if (answer.result !== 'ok') throw new Error(`expected ok, got ${answer.result}`);
            return answer.scope.checkpoint!.superseded;
        };

        it('is false for the claim that follows the checkpoint', async () => {
            const t = await checkpointed();
            expect(await supersededFor(await followUp(t.id))).toBe(false);
        });

        it('is false when every later claim was refused before its runner started', async () => {
            const t = await checkpointed();
            const refused = await followUp(t.id);
            expect(await supersededFor(await reclaim(refused, 'refused'))).toBe(false);
        });

        it.each(['observed', 'unknown'])('is true when a later claim is on record as %s', async (launch) => {
            const t = await checkpointed();
            const ran = await followUp(t.id);
            const next = await reclaim(ran, launch);
            expect(await supersededFor(next)).toBe(true);
            // A refused claim after it changes nothing: the work is still newer than the checkpoint.
            expect(await supersededFor(await reclaim(next, 'refused'))).toBe(true);
        });

        it('is true for a later claim of the row that stored the checkpoint', async () => {
            const t = await checkpointed();
            const ran = await reclaim(t.first, 'observed');
            expect(await supersededFor(await reclaim(ran, 'observed'))).toBe(true);
        });
    });

    it('lists every row of the thread and none of another thread', async () => {
        const a = await task('thread a');
        const other = await task('thread b');
        await sql`update job set status = 'succeeded', lease_token = null where id = ${a.id}`;
        const follow = await jobs.createFollowUp(a.id, 'more', null);
        if (typeof follow === 'string') throw new Error(follow);
        const second = await claim();
        expect(second.id).toBe(follow.id);
        const answer = await jobs.restoreScope(follow.id, second.leaseToken);
        if (answer.result !== 'ok') throw new Error(`expected ok, got ${answer.result}`);
        expect(answer.scope.root).toBe(a.id);
        expect(answer.scope.jobs.map((j) => j.id).sort()).toEqual([a.id, follow.id].sort());
        expect(answer.scope.jobs.map((j) => j.id)).not.toContain(other.id);
    });

    it('refuses a wrong lease token, a released lease and an unknown job', async () => {
        const t = await task('lease');
        const wrong = randomUUID();
        expect(await jobs.restoreScope(t.id, wrong)).toEqual({ result: 'lost' });
        expect(await jobs.restoreScope(wrong, t.first.leaseToken)).toEqual({ result: 'missing' });
        await sql`update job set status = 'succeeded', lease_token = null where id = ${t.id}`;
        expect(await jobs.restoreScope(t.id, t.first.leaseToken)).toEqual({ result: 'lost' });
    });
});
