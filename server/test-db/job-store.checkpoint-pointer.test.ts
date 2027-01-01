import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createArtifactStore, type ArtifactStore } from '../src/db/artifact-store.js';
import type { StreamRef } from '../src/artifacts/keys.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { BACKENDS } from '../test/artifacts-backends.js';
import { testOrg } from './fixtures-accounts.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { sourceMethods } from '../src/db/jobs/job-store-source.js';
import { subtaskMethods } from '../src/db/jobs/job-store-subtasks.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        claimMethods,
        readMethods,
        sourceMethods,
        subtaskMethods,
        threadActionMethods,
        titleMethods,
        workerMethods
    );
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * Issue #775: the root row's checkpoint pointer advances in the manifest-finalize transaction, and
 * only for the claim sequence the job row holds now — a superseded claim's manifest is stored
 * and leaves the pointer alone.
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

const MANIFEST = {
    producer: 'supervisor',
    schemaVersion: 1,
    startedAt: new Date('2026-01-01T00:00:00Z'),
    finishedAt: new Date('2026-01-01T00:05:00Z'),
};
const COMPLETE = { ...MANIFEST, state: 'complete' as const };

interface Pointer {
    checkpoint_job_id: string | null;
    checkpoint_claim_seq: string | null;
    checkpoint_session: string | null;
    checkpoint_truncated: boolean | null;
    checkpoint_cause: string | null;
    checkpoint_finalized_at: Date | null;
}
const pointerOf = async (id: string) =>
    (
        await sql<Pointer[]>`
            select checkpoint_job_id, checkpoint_claim_seq, checkpoint_session, checkpoint_truncated, checkpoint_cause,
                   checkpoint_finalized_at
            from job where id = ${id}
        `
    )[0]!;

/** A task with its first claim; `refOf(claim)` files a stream under it. */
async function task() {
    const created = await jobs.create('checkpoint me', null, { repo: null, executor: null });
    if (typeof created === 'string') throw new Error(created);
    const first = await claim();
    const scope = (await jobs.artifactScope(created.id))!;
    const refOf = (claimSeq: number, over: Partial<StreamRef> = {}): StreamRef => ({
        member: scope.member ?? 'unattributed',
        root: scope.root,
        job: created.id,
        claimSeq,
        executor: 'claude-code',
        session: 'none',
        stream: 'checkpoint',
        ...over,
    });
    return { id: created.id, root: scope.root, first, refOf };
}

describe.skipIf(!enabled)('checkpoint pointer — database', () => {
    it('advances the root row when a checkpoint manifest finalizes under the current claim', async () => {
        const t = await task();
        expect(await pointerOf(t.root)).toMatchObject({ checkpoint_job_id: null, checkpoint_finalized_at: null });
        const ref = t.refOf(t.first.claimSeq);
        await artifacts.putChunk(ref, 0, new Uint8Array([0, 255, 128]));
        expect(await artifacts.finalize(ref, COMPLETE)).toEqual({ result: 'stored' });
        expect(await pointerOf(t.root)).toMatchObject({
            checkpoint_job_id: t.id,
            checkpoint_claim_seq: String(t.first.claimSeq),
            checkpoint_session: 'none',
            checkpoint_truncated: false,
            checkpoint_cause: null,
        });
        expect((await pointerOf(t.root)).checkpoint_finalized_at).toBeInstanceOf(Date);
    });

    it('records a checkpoint_cap manifest as a truncated pointer', async () => {
        const t = await task();
        await artifacts.finalize(t.refOf(t.first.claimSeq), {
            ...MANIFEST,
            state: 'truncated',
            terminalCause: 'checkpoint_cap',
        });
        expect(await pointerOf(t.root)).toMatchObject({
            checkpoint_truncated: true,
            checkpoint_cause: 'checkpoint_cap',
        });
    });

    it('tells the producer’s cap from a board 413 after partial bytes: both truncated, each with its own cause', async () => {
        const t = await task();
        await artifacts.finalize(t.refOf(t.first.claimSeq), {
            ...MANIFEST,
            state: 'truncated',
            terminalCause: 'stream_cap',
        });
        expect(await pointerOf(t.root)).toMatchObject({
            checkpoint_truncated: true,
            checkpoint_cause: 'stream_cap',
        });
    });

    it('advances the thread root’s pointer from a follow-up’s manifest, under the child’s current claim only', async () => {
        const t = await task();
        await jobs.complete(t.id, t.first.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        const child = await jobs.createFollowUp(t.id, 'adjust', null);
        if (typeof child === 'string' || !('id' in child))
            throw new Error(`follow-up refused: ${JSON.stringify(child)}`);
        const first = await claim();
        expect(first.id).toBe(child.id);
        await sql`update job set lease_expires_at = now() where id = ${child.id}`;
        const second = await claim();
        expect(second.claimSeq).toBe(first.claimSeq + 1);

        await artifacts.finalize(t.refOf(first.claimSeq, { job: child.id }), COMPLETE);
        expect(await pointerOf(t.root)).toMatchObject({ checkpoint_job_id: null });

        await artifacts.finalize(t.refOf(second.claimSeq, { job: child.id }), COMPLETE);
        expect(await pointerOf(t.root)).toMatchObject({
            checkpoint_job_id: child.id,
            checkpoint_claim_seq: String(second.claimSeq),
        });
        expect(await pointerOf(child.id)).toMatchObject({ checkpoint_job_id: null });
    });

    it('stores a superseded claim’s manifest and leaves the pointer alone', async () => {
        const t = await task();
        await sql`update job set lease_expires_at = now() where id = ${t.id}`;
        const second = await claim();
        expect(second.claimSeq).toBe(t.first.claimSeq + 1);
        const stale = t.refOf(t.first.claimSeq);
        expect(await artifacts.finalize(stale, COMPLETE)).toEqual({ result: 'stored' });
        expect(await artifacts.readManifest(stale)).toMatchObject({ state: 'complete' });
        expect(await pointerOf(t.root)).toMatchObject({ checkpoint_job_id: null, checkpoint_claim_seq: null });
        await artifacts.finalize(t.refOf(second.claimSeq), COMPLETE);
        expect(await pointerOf(t.root)).toMatchObject({ checkpoint_claim_seq: String(second.claimSeq) });
    });

    it('leaves the pointer alone for a partial checkpoint, another stream, and a repeated manifest', async () => {
        const t = await task();
        await artifacts.finalize(t.refOf(t.first.claimSeq), { ...MANIFEST, state: 'partial', terminalCause: 'lost' });
        await artifacts.finalize(t.refOf(t.first.claimSeq, { stream: 'raw' }), COMPLETE);
        expect(await pointerOf(t.root)).toMatchObject({ checkpoint_job_id: null });
        const ref = t.refOf(t.first.claimSeq, { session: 'later' });
        await artifacts.finalize(ref, COMPLETE);
        const before = await pointerOf(t.root);
        expect(await artifacts.finalize(ref, COMPLETE)).toEqual({ result: 'duplicate' });
        expect(await pointerOf(t.root)).toEqual(before);
    });
});

describe.skipIf(!enabled)('checkpoint pointer of a subtask whose source was replaced (204)', () => {
    const SUBTASK_DRIVER = { readOnlyRuns: true, subtasks: true } as const;

    /** A subtask whose first run ended and whose follow-up runs now: `refOf(job, claimSeq)` files a stream under a run. */
    async function subtaskWithFollowUp() {
        const caller = await jobs.create('change it', null, { repo: 'acme/web', executor: null });
        const callerClaim = await claim();
        const sub = await jobs.createSubtask('review it', null, {
            repo: 'acme/web',
            executor: null,
            executorScope: 'user',
            agentModel: null,
            callerClaim: { jobId: callerClaim.id, claimSeq: callerClaim.claimSeq },
        });
        const first = await jobs.claim(WORKER, 60, SUBTASK_DRIVER);
        const scope = (await jobs.artifactScope(sub.id))!;
        const refOf = (job: string, claimSeq: number): StreamRef => ({
            member: scope.member ?? 'unattributed',
            root: scope.root,
            job,
            claimSeq,
            executor: 'claude-code',
            session: 'none',
            stream: 'checkpoint',
        });
        await jobs.session(sub.id, first!.leaseToken, 'session-1');
        await jobs.complete(sub.id, first!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        const followUp = await jobs.createFollowUp(sub.id, 'more', null);
        if (typeof followUp === 'string') throw new Error(followUp);
        const second = await jobs.claim(WORKER, 60, SUBTASK_DRIVER);
        expect(second?.id).toBe(followUp.id);
        return { caller: caller.id, root: sub.id, first: first!, second: second!, refOf };
    }

    it('a replaced source clears the session and the checkpoint in one transaction', async () => {
        const t = await subtaskWithFollowUp();
        const ref = t.refOf(t.root, t.first.claimSeq);
        await artifacts.putChunk(ref, 0, new Uint8Array([1]));
        await artifacts.finalize(ref, COMPLETE);
        expect(await pointerOf(t.root)).toMatchObject({ checkpoint_job_id: t.root });
        expect(await jobs.recordSourceVolume(t.second.id, t.second.leaseToken, 'volume-1')).toEqual({
            result: 'ok',
            state: 'recorded',
        });
        const [before] = await sql`select session_id from job where id = ${t.second.id}`;
        expect(before!.session_id).toBe('session-1');

        expect(await jobs.recordSourceVolume(t.second.id, t.second.leaseToken, 'volume-2')).toEqual({
            result: 'ok',
            state: 'replaced',
        });
        expect(await pointerOf(t.root)).toMatchObject({ checkpoint_job_id: null, checkpoint_finalized_at: null });
        const [after] = await sql`select session_id from job where id = ${t.second.id}`;
        expect(after!.session_id).toBeNull();
    });

    it('a late checkpoint of the old source is not offered, and the replacing run’s own is', async () => {
        const t = await subtaskWithFollowUp();
        await jobs.recordSourceVolume(t.second.id, t.second.leaseToken, 'volume-1');
        await jobs.recordSourceVolume(t.second.id, t.second.leaseToken, 'volume-2');

        // The first run's manifest lands only now: stored, but its files belong to the old volume.
        const late = t.refOf(t.root, t.first.claimSeq);
        await artifacts.putChunk(late, 0, new Uint8Array([1]));
        expect(await artifacts.finalize(late, COMPLETE)).toEqual({ result: 'stored' });
        expect(await pointerOf(t.root)).toMatchObject({ checkpoint_job_id: null });

        const own = t.refOf(t.second.id, t.second.claimSeq);
        await artifacts.putChunk(own, 0, new Uint8Array([2]));
        await artifacts.finalize(own, COMPLETE);
        expect(await pointerOf(t.root)).toMatchObject({ checkpoint_job_id: t.second.id });
    });

    it('a follow-up takes a session only from a run that saw the source the thread has now', async () => {
        const t = await subtaskWithFollowUp();
        const done = (claim: Claim) =>
            jobs.complete(claim.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        const next = async (parent: string): Promise<Claim> => {
            const made = await jobs.createFollowUp(parent, 'more', null);
            if (typeof made === 'string') throw new Error(made);
            const claimed = await jobs.claim(WORKER, 60, SUBTASK_DRIVER);
            expect(claimed?.id).toBe(made.id);
            return claimed!;
        };
        const sessionOf = async (id: string) =>
            ((await sql`select session_id from job where id = ${id}`)[0] as { session_id: string | null }).session_id;
        // Runs: the root (first), its follow-up (second), a third that sees the source replaced.
        await jobs.session(t.second.id, t.second.leaseToken, 'session-2');
        await jobs.recordSourceVolume(t.second.id, t.second.leaseToken, 'volume-1');
        await done(t.second);
        const third = await next(t.second.id);
        await jobs.recordSourceVolume(third.id, third.leaseToken, 'volume-2');
        await jobs.session(third.id, third.leaseToken, 'session-3');
        await done(third);

        for (const old of [t.root, t.second.id]) {
            const made = await jobs.createFollowUp(old, 'again', null);
            if (typeof made === 'string') throw new Error(made);
            expect(
                await sessionOf(made.id),
                `a follow-up of ${old === t.root ? 'the first' : 'the second'}`
            ).toBeNull();
            await sql`update job set status = 'stopped', finished_at = now() where id = ${made.id}`;
        }
        const fromThird = await jobs.createFollowUp(third.id, 'again', null);
        if (typeof fromThird === 'string') throw new Error(fromThird);
        expect(await sessionOf(fromThird.id)).toBe('session-3');
        await sql`update job set status = 'stopped', finished_at = now() where id = ${fromThird.id}`;
        // A retry starts fresh whatever it names.
        const retried = await jobs.createRetry(t.second.id, null);
        if (typeof retried === 'string') throw new Error(retried);
        expect(await sessionOf(retried.id)).toBeNull();
    });
});
