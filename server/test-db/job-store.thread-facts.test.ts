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
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { withoutTransitionGuard } from './fixtures-jobs.js';
import { createAskerCascadeStore } from '../src/orchestration/asker-cascade.js';
import { subtaskMethods } from '../src/db/jobs/job-store-subtasks.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        claimMethods,
        readMethods,
        runControlMethods,
        subtaskMethods,
        threadActionMethods,
        titleMethods,
        workerMethods
    );
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * Issue #775: the lease lookup answers a thread's ROOT row with the facts the reaper decides its task
 * volume on — live, when the newest attempt finalized, whether that attempt's artifacts are all
 * terminal, and whether the root's checkpoint pointer names it whole.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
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
    const c = await jobs.claim('worker-1', 60);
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

async function task() {
    const created = await jobs.create('thread facts', null, { repo: null, executor: null });
    if (typeof created === 'string') throw new Error(created);
    const first = await claim();
    const scope = (await jobs.artifactScope(created.id))!;
    const refOf = (job: string, claimSeq: number, stream = 'checkpoint'): StreamRef => ({
        member: scope.member ?? 'unattributed',
        root: scope.root,
        job,
        claimSeq,
        executor: 'claude-code',
        session: 'none',
        stream,
    });
    const threadOf = async (root = created.id) => (await jobs.leases([root], true))[0]!.thread;
    const succeed = (id: string, leaseToken: string) =>
        jobs.complete(id, leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
    return { id: created.id, first, refOf, threadOf, succeed };
}

describe.skipIf(!enabled)('lease lookup thread facts — database', () => {
    it('answers a live thread as live, with nothing finalized', async () => {
        const t = await task();
        expect(await t.threadOf()).toEqual({
            live: true,
            lastFinalizedAt: null,
            artifactsComplete: true,
            checkpoint: 'none',
            checkpointFinalizedAt: null,
            lastJobId: t.id,
            lastClaimSeq: t.first.claimSeq,
        });
    });

    it('a pending wait keeps the volume', async () => {
        const t = await task();
        await t.succeed(t.id, t.first.leaseToken);
        expect(await t.threadOf()).toMatchObject({ live: false });
        await sql`
            insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
            values (${ORG}, ${t.id}, ${t.id}, ${t.id}, array[gen_random_uuid()], 'all', now() + interval '7 days')`;
        // The driver deletes the volume of an idle thread after a day, and a wait may last seven.
        expect(await t.threadOf()).toMatchObject({ live: true });
        await sql`
            update task_wait set state = 'cancelled', cancel_reason = 'closed', settled_at = now()
            where org_id = ${ORG} and parent_root_job_id = ${t.id}`;
        expect(await t.threadOf()).toMatchObject({ live: false });
    });

    it('answers a finalized attempt with a complete checkpoint as complete', async () => {
        const t = await task();
        const ref = t.refOf(t.id, t.first.claimSeq);
        await artifacts.putChunk(ref, 0, new Uint8Array([1]));
        await artifacts.finalize(ref, COMPLETE);
        await t.succeed(t.id, t.first.leaseToken);
        const thread = (await t.threadOf())!;
        expect(thread).toMatchObject({ live: false, artifactsComplete: true, checkpoint: 'complete' });
        expect(Date.parse(thread.lastFinalizedAt!)).not.toBeNaN();
        expect(Date.parse(thread.checkpointFinalizedAt!)).not.toBeNaN();
    });

    it('answers a truncated checkpoint as truncated', async () => {
        const t = await task();
        const ref = t.refOf(t.id, t.first.claimSeq);
        await artifacts.finalize(ref, { ...MANIFEST, state: 'truncated', terminalCause: 'checkpoint_cap' });
        await t.succeed(t.id, t.first.leaseToken);
        expect(await t.threadOf()).toMatchObject({ live: false, artifactsComplete: true, checkpoint: 'truncated' });
    });

    it('measures idle from the newest finalize: a manifest that lands after the attempt moves it', async () => {
        const t = await task();
        await artifacts.finalize(t.refOf(t.id, t.first.claimSeq), COMPLETE);
        await t.succeed(t.id, t.first.leaseToken);
        const before = Date.parse((await t.threadOf())!.lastFinalizedAt!);
        await new Promise((resolve) => setTimeout(resolve, 25));
        await artifacts.finalize(t.refOf(t.id, t.first.claimSeq, 'transcript'), COMPLETE);
        expect(Date.parse((await t.threadOf())!.lastFinalizedAt!)).toBeGreaterThan(before);
    });

    it('answers no thread facts unless the caller asks for them', async () => {
        const t = await task();
        const [row] = await jobs.leases([t.id]);
        expect(row).toBeDefined();
        expect(row).not.toHaveProperty('thread');
    });

    it('holds artifacts pending while a stream of the last attempt has chunks and no manifest', async () => {
        const t = await task();
        const ref = t.refOf(t.id, t.first.claimSeq);
        await artifacts.finalize(ref, COMPLETE);
        await artifacts.putChunk(t.refOf(t.id, t.first.claimSeq, 'transcript'), 0, new Uint8Array([1]));
        await t.succeed(t.id, t.first.leaseToken);
        expect(await t.threadOf()).toMatchObject({ artifactsComplete: false, checkpoint: 'complete' });
        await artifacts.finalize(t.refOf(t.id, t.first.claimSeq, 'transcript'), COMPLETE);
        expect(await t.threadOf()).toMatchObject({ artifactsComplete: true });
    });

    it('holds artifacts pending on a partial manifest', async () => {
        const t = await task();
        await artifacts.finalize(t.refOf(t.id, t.first.claimSeq, 'transcript'), {
            ...MANIFEST,
            state: 'partial',
            terminalCause: 'lost_unacknowledged',
        });
        await t.succeed(t.id, t.first.leaseToken);
        expect(await t.threadOf()).toMatchObject({ artifactsComplete: false });
    });

    it('reads the newest attempt: a follow-up with no checkpoint of its own is not complete', async () => {
        const t = await task();
        await artifacts.finalize(t.refOf(t.id, t.first.claimSeq), COMPLETE);
        await t.succeed(t.id, t.first.leaseToken);
        const child = await jobs.createFollowUp(t.id, 'adjust', null);
        if (typeof child === 'string' || !('id' in child)) throw new Error(`refused: ${JSON.stringify(child)}`);
        expect(await t.threadOf()).toMatchObject({ live: true, lastFinalizedAt: null });
        const second = await claim();
        await t.succeed(child.id, second.leaseToken);
        expect(await t.threadOf()).toMatchObject({ live: false, checkpoint: 'none' });
        await artifacts.finalize(t.refOf(child.id, second.claimSeq), COMPLETE);
        expect(await t.threadOf()).toMatchObject({ checkpoint: 'complete' });
    });

    it('names the newest attempt by id and claim sequence, whether it is live or finalized', async () => {
        const t = await task();
        expect(await t.threadOf()).toMatchObject({ lastJobId: t.id, lastClaimSeq: t.first.claimSeq });
        await t.succeed(t.id, t.first.leaseToken);
        const child = await jobs.createFollowUp(t.id, 'adjust', null);
        if (typeof child === 'string' || !('id' in child)) throw new Error(`refused: ${JSON.stringify(child)}`);
        const second = await claim();
        await t.succeed(child.id, second.leaseToken);
        expect(await t.threadOf()).toMatchObject({ lastJobId: child.id, lastClaimSeq: second.claimSeq });
    });

    it('names the newest attempt that was ever claimed when a later follow-up was stopped before its claim', async () => {
        const t = await task();
        await t.succeed(t.id, t.first.leaseToken);
        const child = await jobs.createFollowUp(t.id, 'adjust', null);
        if (typeof child === 'string' || !('id' in child)) throw new Error(`refused: ${JSON.stringify(child)}`);
        await jobs.stop(child.id, null);
        const facts = await t.threadOf();
        expect(facts).toMatchObject({ lastJobId: t.id, lastClaimSeq: t.first.claimSeq });
        expect(facts!.lastClaimSeq).toBeGreaterThanOrEqual(1);
    });

    it('names no attempt for a thread nothing ever claimed', async () => {
        const created = await jobs.create('never claimed', null, { repo: null, executor: null });
        if (typeof created === 'string') throw new Error(created);
        await jobs.stop(created.id, null);
        const [lease] = await jobs.leases([created.id], true);
        expect(lease!.thread).toMatchObject({ lastJobId: null, lastClaimSeq: null });
    });

    it('answers no thread for a row that is not a root', async () => {
        const t = await task();
        await t.succeed(t.id, t.first.leaseToken);
        const child = await jobs.createFollowUp(t.id, 'adjust', null);
        if (typeof child === 'string' || !('id' in child)) throw new Error(`refused: ${JSON.stringify(child)}`);
        const [row] = await jobs.leases([child.id], true);
        expect(row).toBeDefined();
        expect(row).not.toHaveProperty('thread');
        await claim();
    });
});

describe.skipIf(!enabled)('the volume of a thread that a subtask reads (204)', () => {
    const SUBTASK_DRIVER = { readOnlyRuns: true, subtasks: true } as const;

    /** A repository task, running, that asked for one subtask. */
    async function withSubtask() {
        const created = await jobs.create('thread with a subtask', null, { repo: 'acme/web', executor: null });
        const source = await jobs.claim('worker-1', 60);
        if (source?.id !== created.id) throw new Error('the source was not claimed');
        const sub = await jobs.createSubtask('review it', null, {
            repo: 'acme/web',
            executor: null,
            executorScope: 'user',
            agentModel: null,
            callerClaim: { jobId: source.id, claimSeq: source.claimSeq },
        });
        await jobs.complete(source.id, source.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        return { root: created.id, sub: sub.id };
    }
    const liveOf = async (root: string) => (await jobs.leases([root], true))[0]!.thread!.live;
    const reclaimsOf = async (root: string) =>
        (await sql`select 1 from task_reclaim where org_id = ${ORG} and root_job_id = ${root}`).length;

    it('is kept while a subtask is queued or running', async () => {
        const { root, sub } = await withSubtask();
        // The thread itself is idle: only the queued subtask keeps its volume.
        expect(await liveOf(root)).toBe(true);
        const claimed = await jobs.claim('worker-2', 60, SUBTASK_DRIVER);
        expect(claimed?.id).toBe(sub);
        expect(await liveOf(root)).toBe(true);
        await jobs.complete(sub, claimed!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        expect(await liveOf(root)).toBe(false);
    });

    it('is reclaimed, once the thread is done, when the last subtask ends', async () => {
        const { root, sub } = await withSubtask();
        // Done while the subtask is queued: no reclaim is queued for a tree it reads.
        expect(await jobs.markDone(root, null)).toMatchObject({ status: 'succeeded' });
        expect(await reclaimsOf(root)).toBe(0);
        const claimed = await jobs.claim('worker-2', 60, SUBTASK_DRIVER);
        await jobs.complete(sub, claimed!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        expect(await reclaimsOf(root)).toBe(1);
    });

    describe('is reclaimed, once the thread is done, whichever way the last subtask ends', () => {
        const passOf = () =>
            createAskerCascadeStore({ sql, orgId: ORG, stopBelow: (id, by) => jobs.stopBelow(id, by) });
        const ENDS: [string, (sub: string) => Promise<unknown>][] = [
            ['stopped while queued by a person', (sub) => jobs.stop(sub, null)],
            ['stopped by the asker cascade', async () => passOf().run()],
            ['archived', (sub) => jobs.archiveThread(sub, null)],
            [
                'retired dead',
                (sub) =>
                    withoutTransitionGuard(
                        sql,
                        (tx) => tx`update job set status = 'dead', finished_at = now() where id = ${sub}`
                    ),
            ],
            ['removed', (sub) => jobs.removeThread(sub, null)],
            [
                'suspended and stopped',
                (sub) => sql`update job set status = 'stopped', finished_at = now() where id = ${sub}`,
            ],
        ];
        it.each(ENDS)('%s', async (_name, end) => {
            const { root, sub } = await withSubtask();
            expect(await jobs.markDone(root, null)).toMatchObject({ status: 'succeeded' });
            expect(await reclaimsOf(root)).toBe(0);
            // The asker ended (the source's run finished), so the cascade has a subtask to stop.
            await end(sub);
            expect(await passOf().run()).toMatchObject({ failed: 0 });
            expect(await reclaimsOf(root)).toBe(1);
            // A second pass queues nothing more, and one after the ack queues nothing at all.
            await passOf().run();
            expect(await reclaimsOf(root)).toBe(1);
            await sql`update job set worktree_reclaimed_at = now() where id = ${root}`;
            await sql`delete from task_reclaim where org_id = ${ORG} and root_job_id = ${root}`;
            await passOf().run();
            expect(await reclaimsOf(root)).toBe(0);
        });

        it('waits while a subtask is unfinished', async () => {
            const { root } = await withSubtask();
            await jobs.markDone(root, null);
            // A pass whose stop does nothing leaves the subtask queued: the volume is still read.
            await createAskerCascadeStore({ sql, orgId: ORG, stopBelow: async () => undefined }).run();
            expect(await reclaimsOf(root)).toBe(0);
        });
    });
});
