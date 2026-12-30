import { randomUUID } from 'node:crypto';
import { USER_SCOPE } from '@factory-ai/core/contract';
import type { Sql, TransactionSql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { CallerClaimError, callerRootOf, type TaskClaim } from '../src/db/jobs/caller-claim.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import type { IdempotencyInput, IdempotentOperation } from '../src/db/jobs/job-store-idempotency.js';
import { insertWorkflowSuccessor } from '../src/db/jobs/job-store-rows.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { waitAdvisoryXactLock } from '../src/db/pool.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { createStopCascadeStore } from '../src/orchestration/stop-cascade.js';
import { archiveAct, uncommittedArchive } from './fixtures-stop.js';
import { craftJob, expireLease } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);

const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const USER = testUser('coordinator-owner');
const LEASE_SECONDS = 60;
const SHORT_LEASE_MS = 600;
/** Parallel repeats of one keyed write; each needs a connection of its own. */
const REPEATS = 8;
const OK = { status: 'succeeded', exitCode: 0, output: 'ok' } as const;

/** Resolves once some backend of this database waits on a lock held by another. */
async function untilBlocked(sql: Sql): Promise<void> {
    for (;;) {
        const [row] = await sql<{ n: number }[]>`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
        `;
        if (row!.n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

/** A transaction that has run `first` and stays open until `release`, which may run more in it. */
async function holding(sql: Sql, first: (tx: TransactionSql) => Promise<unknown>) {
    let go!: (then: (tx: TransactionSql) => Promise<unknown>) => void;
    const next = new Promise<(tx: TransactionSql) => Promise<unknown>>((resolve) => {
        go = resolve;
    });
    let begun!: () => void;
    const started = new Promise<void>((resolve) => {
        begun = resolve;
    });
    const done = sql.begin(async (tx) => {
        await first(tx);
        begun();
        await (await next)(tx);
    });
    await Promise.race([started, done]);
    return {
        release: async (then: (tx: TransactionSql) => Promise<unknown> = async () => undefined) => {
            go(then);
            await done;
        },
    };
}

describe.skipIf(!enabled)('a task caller’s write holds its own claim — database', () => {
    const db = useTestDb({ max: REPEATS + 2, orgs: [ORG], users: [USER] });
    let store: ReturnType<typeof jobStoreOf>;
    beforeAll(() => {
        store = jobStoreOf({ sql: db.sql, orgId: ORG, orchestration: { maxDepth: 2, maxChildren: 10 } });
    });

    async function make(target: { orchestratorRootJobId?: string; callerClaim?: TaskClaim } = {}): Promise<string> {
        const created = await store.create('do the work', USER.id, { repo: null, executor: null, ...target });
        return created.id;
    }

    /** A running coordinator, and a finished task it started. */
    async function family() {
        const parent = await make();
        const run = (await store.claim('worker-1', LEASE_SECONDS))!;
        expect(run.id).toBe(parent);
        const claim: TaskClaim = { jobId: parent, claimSeq: run.claimSeq };
        const child = await make({ orchestratorRootJobId: parent, callerClaim: claim });
        const childRun = (await store.claim('worker-2', LEASE_SECONDS))!;
        expect(childRun.id).toBe(child);
        await store.session(child, childRun.leaseToken, randomUUID());
        return { parent, run, claim, child, childRun };
    }
    const finished = async () => {
        const made = await family();
        await store.complete(made.child, made.childRun.leaseToken, OK);
        return made;
    };

    const rows = async (): Promise<unknown> =>
        db.sql`select id, status, cancel_requested_at from job where org_id = ${ORG} order by id`;

    /** Each write a task caller may make, on a family whose child is in the state the write needs. */
    const WRITES = {
        create: {
            family: finished,
            run: (f: Family, claim: TaskClaim) => make({ orchestratorRootJobId: f.parent, callerClaim: claim }),
        },
        'follow-up': {
            family: finished,
            run: (f: Family, claim: TaskClaim) =>
                store.createFollowUp(f.child, 'more', USER.id, undefined, undefined, false, undefined, null, claim),
        },
        retry: {
            family: finished,
            run: (f: Family, claim: TaskClaim) => store.createRetry(f.child, USER.id, undefined, false, claim),
        },
        stop: { family, run: (f: Family, claim: TaskClaim) => store.stop(f.child, USER.id, claim) },
    } as const;
    type Family = Awaited<ReturnType<typeof family>>;
    const each = Object.entries(WRITES);
    const refusedWith = async (write: Promise<unknown>, retryable: boolean) => {
        const error = await write.then(
            () => null,
            (e: unknown) => e
        );
        expect(error).toBeInstanceOf(CallerClaimError);
        expect((error as CallerClaimError).retryable).toBe(retryable);
    };

    it.each(each)('%s goes through on a live claim', async (_, write) => {
        const f = await write.family();
        const before = await rows();
        // A store refusal is a string of its own.
        const answer = await write.run(f, f.claim);
        expect(['missing', 'not_finished', 'forbidden', 'task_done', 'task_archived']).not.toContain(answer);
        expect(await rows()).not.toEqual(before);
        await store.stop(f.parent, null);
    });

    const LOST: [string, boolean, (f: Family) => Promise<unknown>][] = [
        ['asked to stop', false, (f) => store.stop(f.parent, USER.id)],
        ['finished', false, (f) => store.complete(f.parent, f.run.leaseToken, OK)],
        [
            'taken over',
            false,
            async (f) => {
                await expireLease(db.sql, f.parent);
                expect((await store.claim('worker-3', LEASE_SECONDS))!.id).toBe(f.parent);
            },
        ],
        ['past its lease', true, (f) => expireLease(db.sql, f.parent)],
    ];
    for (const [state, retryable, lose] of LOST) {
        it.each(each)(`%s writes nothing for a caller ${state}`, async (_, write) => {
            const f = await write.family();
            await lose(f);
            const before = await rows();
            await refusedWith(write.run(f, f.claim), retryable);
            expect(await rows()).toEqual(before);
        });
    }

    it.each(each)('%s that meets a stop in flight waits for it, and writes nothing', async (_, write) => {
        const f = await write.family();
        const stopping = await holding(
            db.sql,
            (tx) => tx`update job set cancel_requested_at = now() where org_id = ${ORG} and id = ${f.parent}`
        );
        const writing = refusedWith(write.run(f, f.claim), false);
        await untilBlocked(db.sql);
        await stopping.release();
        await writing;
    });

    /** A create past its claim check, held at the lock that serializes one parent's children. */
    async function heldCreate(f: Family) {
        const gate = await holding(db.sql, (tx) =>
            waitAdvisoryXactLock(tx, `orchestration:children:${ORG}:${f.parent}`)
        );
        const creating = WRITES.create.run(f, f.claim);
        await untilBlocked(db.sql);
        return { gate, creating };
    }
    const settledWithin = (work: Promise<unknown>, ms: number): Promise<boolean> =>
        Promise.race([work.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), ms))]);

    it('makes a stop wait for a create that already holds the claim: the child exists first', async () => {
        const f = await finished();
        const { gate, creating } = await heldCreate(f);
        const stopping = store.stop(f.parent, USER.id);
        expect(await settledWithin(stopping, 200)).toBe(false);
        await gate.release();
        expect(await store.get(await creating)).not.toBeNull();
        expect(await stopping).toMatchObject({ result: 'requested' });
    });

    it('never holds back a child that settles, nor another call of the same task', async () => {
        const f = await family();
        const { gate, creating } = await heldCreate(f);
        expect(await settledWithin(store.complete(f.child, f.childRun.leaseToken, OK), 5000)).toBe(true);
        expect(await settledWithin(WRITES['follow-up'].run(f, f.claim), 5000)).toBe(true);
        await gate.release();
        await creating;
    });

    // A disconnect locks the roots bound to one connection by ascending id, the caller's and its child's included.
    it.each(['below', 'above'])(
        'never deadlocks with a transaction locking both roots, the child’s id %s',
        async (side) => {
            let f = await finished();
            while (f.child < f.parent !== (side === 'below')) {
                await store.complete(f.parent, f.run.leaseToken, OK);
                f = await finished();
            }
            const [first, second] = [f.parent, f.child].sort() as [string, string];
            const lock = (id: string) => (tx: TransactionSql) =>
                tx`select id from job where org_id = ${ORG} and id = ${id} for no key update`;
            const disconnect = await holding(db.sql, lock(first));
            const following = WRITES['follow-up'].run(f, f.claim);
            await new Promise((resolve) => setTimeout(resolve, 50));
            await disconnect.release(lock(second));
            expect(await following).toMatchObject({ id: expect.any(String) });
        }
    );

    it('judges the lease after the wait for its row, not before', async () => {
        const f = await finished();
        await db.sql`
            update job set lease_expires_at = now() + ${SHORT_LEASE_MS / 2} * interval '1 millisecond'
            where org_id = ${ORG} and id = ${f.parent}
        `;
        // A lock that changes nothing on the row, as a disconnect's: the waiting statement reads no new version.
        const disconnect = await holding(
            db.sql,
            (tx) => tx`select id from job where org_id = ${ORG} and id = ${f.parent} for no key update`
        );
        const before = await rows();
        const writing = refusedWith(WRITES.create.run(f, f.claim), true);
        await untilBlocked(db.sql);
        await new Promise((resolve) => setTimeout(resolve, SHORT_LEASE_MS));
        await disconnect.release();
        await writing;
        expect(await rows()).toEqual(before);
    });

    // A settle takes its own row, then its thread's root; the caller's stop holds that root when its id is lower.
    it('never deadlocks with the settle of the follow-up it stops', async () => {
        let f = await finished();
        while (f.child > f.parent) {
            await store.complete(f.parent, f.run.leaseToken, OK);
            f = await finished();
        }
        const next = await store.createFollowUp(f.child, 'more', USER.id);
        if (typeof next === 'string') throw new Error(next);
        expect((await store.claim('worker-4', LEASE_SECONDS))!.id).toBe(next.id);
        const lock = (id: string) => (tx: TransactionSql) =>
            tx`select id from job where org_id = ${ORG} and id = ${id} for no key update`;
        const settle = await holding(db.sql, lock(next.id));
        const stopping = store.stop(next.id, USER.id, f.claim);
        await new Promise((resolve) => setTimeout(resolve, 50));
        await settle.release(lock(f.child));
        expect(await stopping).toMatchObject({ result: 'requested' });
    });

    // What rules out every cycle, however many transactions are in it.
    it.each(each)('%s holds no other row while it waits for its own', async (_, write) => {
        const f = await write.family();
        const settle = await holding(
            db.sql,
            (tx) => tx`select id from job where org_id = ${ORG} and id = ${f.parent} for no key update`
        );
        const writing = write.run(f, f.claim);
        await untilBlocked(db.sql);
        await db.sql`select id from job where org_id = ${ORG} and id = ${f.child} for update nowait`;
        await settle.release();
        await writing;
    });

    // The caller is a follow-up itself: its own settle takes its row, then its root.
    it.each(['stop', 'follow-up'] as const)(
        'never deadlocks with its own settle on a %s of its own thread',
        async (kind) => {
            let root = '';
            let own = { id: '', leaseToken: '', claimSeq: 0 };
            do {
                if (own.id) await store.complete(own.id, own.leaseToken, OK);
                root = await make();
                const first = (await store.claim('worker-1', LEASE_SECONDS))!;
                await store.session(root, first.leaseToken, randomUUID());
                await store.complete(root, first.leaseToken, OK);
                const next = await store.createFollowUp(root, 'more', USER.id);
                if (typeof next === 'string') throw new Error(next);
                own = (await store.claim('worker-1', LEASE_SECONDS))!;
                expect(own.id).toBe(next.id);
            } while (root > own.id);
            const claim = { jobId: own.id, claimSeq: own.claimSeq };
            const lock = (id: string) => (tx: TransactionSql) =>
                tx`select id from job where org_id = ${ORG} and id = ${id} for no key update`;
            const settle = await holding(db.sql, lock(own.id));
            const write =
                kind === 'stop'
                    ? store.stop(own.id, USER.id, claim)
                    : store.createFollowUp(own.id, 'x', USER.id, undefined, undefined, false, undefined, null, claim);
            await untilBlocked(db.sql);
            await settle.release(lock(root));
            expect(await write).toEqual(
                kind === 'stop' ? expect.objectContaining({ result: 'requested' }) : 'not_finished'
            );
        }
    );

    it('answers a stop whose target stays locked as retryable', async () => {
        const f = await family();
        const settle = await holding(
            db.sql,
            (tx) => tx`select id from job where org_id = ${ORG} and id = ${f.child} for no key update`
        );
        await refusedWith(store.stop(f.child, USER.id, f.claim), true);
        await settle.release();
    });

    it('answers a claim it could not read as retryable', async () => {
        const f = await finished();
        const before = await rows();
        await refusedWith(WRITES.create.run(f, { ...f.claim, claimSeq: Number.NaN }), true);
        expect(await rows()).toEqual(before);
    });

    it('asks nothing of a person’s write', async () => {
        const f = await finished();
        await store.complete(f.parent, f.run.leaseToken, OK);
        expect(await store.createFollowUp(f.child, 'more', USER.id)).toMatchObject({ id: expect.any(String) });
    });

    describe('below a stopped task', () => {
        /** A running top, its running middle task and a finished task below the middle: the middle writes below it. */
        async function tree() {
            const top = await make();
            const topRun = (await store.claim('worker-1', LEASE_SECONDS))!;
            const topClaim: TaskClaim = { jobId: top, claimSeq: topRun.claimSeq };
            const middle = await make({ orchestratorRootJobId: top, callerClaim: topClaim });
            const middleRun = (await store.claim('worker-2', LEASE_SECONDS))!;
            expect(middleRun.id).toBe(middle);
            await store.session(middle, middleRun.leaseToken, randomUUID());
            const claim: TaskClaim = { jobId: middle, claimSeq: middleRun.claimSeq };
            const leaf = await make({ orchestratorRootJobId: middle, callerClaim: claim });
            const leafRun = (await store.claim('worker-3', LEASE_SECONDS))!;
            expect(leafRun.id).toBe(leaf);
            await store.session(leaf, leafRun.leaseToken, randomUUID());
            await store.complete(leaf, leafRun.leaseToken, OK);
            return { top, topRun, middle, middleRun, claim, leaf };
        }
        type Tree = Awaited<ReturnType<typeof tree>>;
        const BELOW = {
            create: (t: Tree) => make({ orchestratorRootJobId: t.middle, callerClaim: t.claim }),
            'follow-up': (t: Tree) =>
                store.createFollowUp(t.leaf, 'more', USER.id, undefined, undefined, false, undefined, null, t.claim),
            retry: (t: Tree) => store.createRetry(t.leaf, USER.id, undefined, false, t.claim),
            stop: async (t: Tree) => {
                const next = await store.createFollowUp(t.leaf, 'more', USER.id);
                if (typeof next === 'string') throw new Error(next);
                return store.stop(next.id, USER.id, t.claim);
            },
        };

        it.each(Object.entries(BELOW))(
            '%s: a caller two levels below a stopped task writes nothing',
            async (kind, run) => {
                const t = await tree();
                await store.stop(t.top, USER.id);
                const before = await rows();
                await refusedWith(run(t), false);
                if (kind !== 'stop') expect(await rows()).toEqual(before);
            }
        );

        it.each(Object.entries(BELOW))('%s: a caller run started after the stop may write', async (_, run) => {
            const t = await tree();
            await store.stop(t.top, USER.id);
            // The person's follow-up on the middle task is a run of its own, created after the stop.
            await store.complete(t.middle, t.middleRun.leaseToken, OK);
            const next = await store.createFollowUp(t.middle, 'again', USER.id);
            if (typeof next === 'string') throw new Error(next);
            const nextRun = (await store.claim('worker-6', LEASE_SECONDS))!;
            expect(nextRun.id).toBe(next.id);
            const claim: TaskClaim = { jobId: next.id, claimSeq: nextRun.claimSeq };
            const answer = await run({ ...t, claim });
            expect(['missing', 'not_finished', 'forbidden', 'task_done', 'task_archived']).not.toContain(answer);
        });

        it('a create in flight commits first and the cascade then reaches the child', async () => {
            const t = await tree();
            const { gate, creating } = await heldCreateOf(t.middle, t.claim);
            const stopping = store.stop(t.top, USER.id);
            expect(await settledWithin(stopping, 200)).toBe(false);
            await gate.release();
            const child = await creating;
            await stopping;
            const [row] = await db.sql<{ covered: boolean }[]>`
                select s.stopped_at >= c.created_at as covered
                from task_stop s, job c
                where s.org_id = ${ORG} and s.root_job_id = ${t.top} and c.org_id = ${ORG} and c.id = ${child}
            `;
            expect(row).toEqual({ covered: true });
        });

        it('a locked root above is retried, then 503', async () => {
            const t = await tree();
            const lock = (tx: TransactionSql) =>
                tx`select id from job where org_id = ${ORG} and id = ${t.top} for no key update`;
            const busy = await holding(db.sql, lock);
            await refusedWith(BELOW.create(t), true);
            await busy.release();
            // Released within the retries, the write goes through.
            const again = await holding(db.sql, lock);
            const writing = BELOW.create(t);
            await new Promise((resolve) => setTimeout(resolve, 60));
            await again.release();
            expect(await writing).toEqual(expect.any(String));
        });

        /** A create past its claim check, held at the lock that serializes one parent's children. */
        async function heldCreateOf(parent: string, claim: TaskClaim) {
            const gate = await holding(db.sql, (tx) =>
                waitAdvisoryXactLock(tx, `orchestration:children:${ORG}:${parent}`)
            );
            const creating = make({ orchestratorRootJobId: parent, callerClaim: claim });
            await untilBlocked(db.sql);
            return { gate, creating };
        }
    });

    describe('below an archived task', () => {
        /** A running top, its running middle task and a finished task below the middle, as `tree()` below a stop. */
        async function archivedTree() {
            const top = await make();
            const topRun = (await store.claim('worker-1', LEASE_SECONDS))!;
            const topClaim: TaskClaim = { jobId: top, claimSeq: topRun.claimSeq };
            const middle = await make({ orchestratorRootJobId: top, callerClaim: topClaim });
            const middleRun = (await store.claim('worker-2', LEASE_SECONDS))!;
            const claim: TaskClaim = { jobId: middle, claimSeq: middleRun.claimSeq };
            const leaf = await make({ orchestratorRootJobId: middle, callerClaim: claim });
            const leafRun = (await store.claim('worker-3', LEASE_SECONDS))!;
            await store.session(leaf, leafRun.leaseToken, randomUUID());
            await store.complete(leaf, leafRun.leaseToken, OK);
            return { top, middle, claim, leaf };
        }
        type Archived = Awaited<ReturnType<typeof archivedTree>>;
        const WRITES = {
            create: (t: Archived) => make({ orchestratorRootJobId: t.middle, callerClaim: t.claim }),
            'follow-up': (t: Archived) =>
                store.createFollowUp(t.leaf, 'more', USER.id, undefined, undefined, false, undefined, null, t.claim),
            retry: (t: Archived) => store.createRetry(t.leaf, USER.id, undefined, false, t.claim),
            stop: async (t: Archived) => {
                const next = await store.createFollowUp(t.leaf, 'more', USER.id);
                if (typeof next === 'string') throw new Error(next);
                return store.stop(next.id, USER.id, t.claim);
            },
        };

        it.each(Object.entries(WRITES))('%s: a task below an archived one writes nothing', async (kind, run) => {
            const t = await archivedTree();
            await archiveAct(db.sql, ORG, t.top);
            const before = await rows();
            await refusedWith(run(t), false);
            if (kind !== 'stop') expect(await rows()).toEqual(before);
        });

        it.each(Object.entries(WRITES))('%s: writes again once the archive above is undone', async (_, run) => {
            const t = await archivedTree();
            await archiveAct(db.sql, ORG, t.top);
            await archiveAct(db.sql, ORG, t.top, false);
            const answer = await run(t);
            expect(['missing', 'not_finished', 'forbidden', 'task_done', 'task_archived']).not.toContain(answer);
        });

        it('the archive is not committed yet: the write waits and then refuses', async () => {
            const t = await archivedTree();
            const archiving = await uncommittedArchive(db.sql, ORG, t.top);
            const writing = WRITES.create(t);
            await new Promise((resolve) => setTimeout(resolve, 60));
            await archiving.commit();
            await refusedWith(writing, false);
        });

        it('a follow-up that slipped in is settled at the claim', async () => {
            const top = await craftJob({ sql: db.sql, org: ORG, author: USER.id }, { status: 'succeeded' });
            await archiveAct(db.sql, ORG, top);
            const child = await craftJob({ sql: db.sql, org: ORG, author: USER.id }, {});
            await db.sql`update job set orchestrator_root_job_id = ${top} where org_id = ${ORG} and id = ${child}`;

            expect(await store.claim('worker', 60)).toBeNull();

            const [row] = await db.sql<{ status: string; attempts: number }[]>`
                select status, attempts from job where org_id = ${ORG} and id = ${child}`;
            expect(row).toEqual({ status: 'stopped', attempts: 0 });
        });
    });

    describe('the claim below a stopped task', () => {
        /** A stopped top, and a task below it created before the stop (`before`) or after it. */
        async function below(shape: Parameters<typeof craftJob>[1], when: 'before' | 'after' = 'before') {
            const top = await craftJob(
                { sql: db.sql, org: ORG, author: USER.id },
                { status: 'running', lease: 'live' }
            );
            const make = async () => {
                const id = await craftJob({ sql: db.sql, org: ORG, author: USER.id }, shape);
                await db.sql`update job set orchestrator_root_job_id = ${top} where org_id = ${ORG} and id = ${id}`;
                return id;
            };
            const early = when === 'before' ? await make() : null;
            await store.stop(top, USER.id);
            return { top, child: early ?? (await make()) };
        }
        const claimStatusOf = async (id: string) =>
            (
                await db.sql<{ status: string; attempts: number }[]>`
                select status, attempts from job where org_id = ${ORG} and id = ${id}`
            )[0];

        it('settles a queued run below a stopped task at the claim, never handing it out', async () => {
            const { child } = await below({});
            expect(await store.claim('worker', 60)).toBeNull();
            expect(await claimStatusOf(child)).toEqual({ status: 'stopped', attempts: 0 });
        });

        it('does not take over an expired run below', async () => {
            const { child } = await below({ status: 'running', lease: 'expired' });
            expect(await store.claim('worker', 60)).toBeNull();
            expect((await claimStatusOf(child))?.status).toBe('stopped');
        });

        it('claims a run started after the stop', async () => {
            const { child } = await below({}, 'after');
            expect(await store.claim('worker', 60)).toMatchObject({ id: child });
        });

        // The claim does not hold the roots above until it commits, on purpose: children of one busy coordinator
        // would wait for each other on every claim. A claim that read "not stopped" and commits just after the stop is
        // the same as one that came just before it: the run is covered, the fence stays open until no covered run is
        // left, and the cascade stops it while it runs.
        it('stops a run claimed while the stop committed between the check and the commit of the claim', async () => {
            const author = { sql: db.sql, org: ORG, author: USER.id };
            const top = await craftJob(author, { status: 'running', lease: 'live' });
            const child = await craftJob(author, {});
            await db.sql`
                update job set orchestrator_root_job_id = ${top}, session_id = 'race-session'
                where org_id = ${ORG} and id = ${child}`;
            // The claim waits on this owner row after its check, in the step that records the execution.
            const blocker = await holding(
                db.sql,
                (tx) => tx`insert into telemetry_session_owner (session_id, org_id) values ('race-session', ${ORG})`
            );
            const claiming = store.claim('worker', 60);
            await untilBlocked(db.sql);
            await store.stop(top, USER.id);
            await blocker.release();
            expect(await claiming).toMatchObject({ id: child });

            const fence = async () =>
                (
                    await db.sql<{ cascaded_at: Date | null }[]>`
                        select cascaded_at from task_stop where org_id = ${ORG} and root_job_id = ${top}`
                )[0]!.cascaded_at;
            expect(await fence()).toBeNull();
            const cascade = createStopCascadeStore({
                sql: db.sql,
                orgId: ORG,
                stopBelow: (id, by) => store.stopBelow(id, by),
            });
            await cascade.run();

            expect((await claimStatusOf(child))?.status).toBe('running');
            const [row] = await db.sql<{ cancel_requested_at: Date | null }[]>`
                select cancel_requested_at from job where org_id = ${ORG} and id = ${child}`;
            expect(row!.cancel_requested_at).not.toBeNull();
            expect(await fence()).not.toBeNull();
        });
    });

    describe('with a key', () => {
        type Ref = { id: string; replayed?: boolean };
        const KEYED: [IdempotentOperation, (f: Family, claim: TaskClaim, key: string) => Promise<Ref | string>][] = [
            [
                'create',
                (f, callerClaim, key) =>
                    store.create('do the work', USER.id, {
                        repo: null,
                        executor: null,
                        orchestratorRootJobId: f.parent,
                        callerClaim,
                        idempotency: idem('create', key),
                    }),
            ],
            [
                'follow-up',
                (f, claim, key) =>
                    store.createFollowUp(
                        f.child,
                        'more',
                        USER.id,
                        idem('follow-up', key),
                        undefined,
                        false,
                        undefined,
                        null,
                        claim
                    ),
            ],
            ['retry', (f, claim, key) => store.createRetry(f.child, USER.id, idem('retry', key), false, claim)],
        ];
        const idem = (operation: IdempotentOperation, key: string): IdempotencyInput => ({
            operation,
            key,
            fingerprint: 'fp',
        });
        const made = async (write: Promise<Ref | string>): Promise<Ref> => {
            const answer = await write;
            if (typeof answer === 'string') throw new Error(answer);
            return answer;
        };
        const count = async (): Promise<number> => {
            const [row] = await db.sql<{ n: number }[]>`select count(*)::int as n from job where org_id = ${ORG}`;
            return row!.n;
        };
        /** Claims whatever is queued until `id` is handed out, and answers its claim. */
        const claimOf = async (id: string) => {
            for (;;) {
                const run = await store.claim('worker-5', LEASE_SECONDS);
                if (!run) throw new Error(`could not claim ${id}`);
                if (run.id === id) return { run, claim: { jobId: id, claimSeq: run.claimSeq } };
            }
        };
        const askedBy = async (id: string): Promise<string | null> => {
            const [row] = await db.sql<{ asked_by: string | null }[]>`
                select request_parent_root_job_id as asked_by from job where org_id = ${ORG} and id = ${id}
            `;
            return row!.asked_by;
        };

        it.each(KEYED)('refuses a keyed %s once the caller’s thread is deleted', async (_, write) => {
            const f = await finished();
            const key = randomUUID();
            await made(write(f, f.claim, key));
            await store.complete(f.parent, f.run.leaseToken, OK);
            // A task keeps what it started (201), so the link is cleared first: the state a removal under the
            // earlier rule left behind, which stays valid.
            await db.sql`update job set orchestrator_root_job_id = null
                         where org_id = ${ORG} and orchestrator_root_job_id = ${f.parent}`;
            expect(await store.removeThread(f.parent, USER.id)).toMatchObject({ result: 'ok' });
            const before = await rows();
            await refusedWith(write(f, f.claim, key), false);
            await refusedWith(write(f, f.claim, randomUUID()), false);
            expect(await rows()).toEqual(before);
        });

        it.each(KEYED)('records the caller’s thread as the parent of a %s', async (_, write) => {
            const f = await finished();
            expect(await askedBy((await made(write(f, f.claim, randomUUID()))).id)).toBe(f.parent);
        });

        it('records none for a person', async () => {
            const f = await finished();
            expect(await askedBy(f.parent)).toBeNull();
            const next = await made(store.createFollowUp(f.child, 'more', USER.id));
            expect(await askedBy(next.id)).toBeNull();
            const { run } = await claimOf(next.id);
            await store.complete(next.id, run.leaseToken, OK);
            expect(await askedBy((await made(store.createRetry(next.id, USER.id))).id)).toBeNull();
        });

        it('returns one child to concurrent keyed creates of one claim', async () => {
            const f = await finished();
            const [, create] = KEYED[0]!;
            const key = randomUUID();
            const before = await count();
            const answers = await Promise.all(Array.from({ length: REPEATS }, () => made(create(f, f.claim, key))));
            expect(new Set(answers.map((answer) => answer.id)).size).toBe(1);
            expect(await count()).toBe(before + 1);
        });

        it.each(KEYED.slice(1))('makes one run from concurrent keyed %s', async (_, write) => {
            const f = await finished();
            const key = randomUUID();
            const before = await count();
            const answers = await Promise.all(
                Array.from({ length: REPEATS }, () => made(write(f, f.claim, key)).catch((e: unknown) => e))
            );
            const ids = new Set<string>();
            for (const answer of answers) {
                if (answer instanceof CallerClaimError) expect(answer.retryable).toBe(true);
                else ids.add((answer as Ref).id);
            }
            expect(ids.size).toBe(1);
            expect(await count()).toBe(before + 1);
            expect(await write(f, f.claim, key)).toEqual({ id: [...ids][0], replayed: true });
        });

        it.each(KEYED)('returns the %s to the next claim after a lost response', async (_, write) => {
            const f = await finished();
            const key = randomUUID();
            const lost = await made(write(f, f.claim, key));
            await expireLease(db.sql, f.parent);
            const { claim } = await claimOf(f.parent);
            expect(claim.claimSeq).toBeGreaterThan(f.claim.claimSeq);
            expect(await write(f, claim, key)).toEqual({ id: lost.id, replayed: true });
        });

        const LATER: [string, (f: Family) => Promise<string>][] = [
            ['a follow-up', async (f) => (await made(store.createFollowUp(f.parent, 'go on', USER.id))).id],
            [
                'a workflow successor',
                (f) =>
                    db.sql.begin((tx) =>
                        insertWorkflowSuccessor(tx, {
                            orgId: ORG,
                            command: 'next step',
                            createdBy: USER.id,
                            repo: null,
                            executor: null,
                            executorScope: USER_SCOPE,
                            parentJobId: f.parent,
                            sessionId: null,
                            rootJobId: f.parent,
                            workflowId: null,
                            workflowName: null,
                            workflowNode: 'next',
                        })
                    ),
            ],
        ];
        for (const [later, next] of LATER) {
            it.each(KEYED.slice(0, 2))(
                `returns the %s to a later run of the caller’s thread: ${later}`,
                async (_, write) => {
                    const f = await finished();
                    const key = randomUUID();
                    const first = await made(write(f, f.claim, key));
                    await store.complete(f.parent, f.run.leaseToken, OK);
                    const { claim } = await claimOf(await next(f));
                    expect(claim.jobId).not.toBe(f.parent);
                    expect(await write(f, claim, key)).toEqual({ id: first.id, replayed: true });
                }
            );
        }

        it.each(KEYED)('writes nothing for a keyed %s repeated by a stopped caller', async (_, write) => {
            const f = await finished();
            const key = randomUUID();
            await made(write(f, f.claim, key));
            await store.stop(f.parent, USER.id);
            const before = await rows();
            await refusedWith(write(f, f.claim, key), false);
            expect(await rows()).toEqual(before);
        });

        it('isolates one key on a follow-up asked by two callers of one user', async () => {
            const grandparent = await make();
            const above = (await claimOf(grandparent)).claim;
            const parent = await make({ orchestratorRootJobId: grandparent, callerClaim: above });
            const own = (await claimOf(parent)).claim;
            const child = await make({ orchestratorRootJobId: parent, callerClaim: own });
            await store.complete(child, (await claimOf(child)).run.leaseToken, OK);
            const key = randomUUID();
            const ask = (claim: TaskClaim) =>
                made(
                    store.createFollowUp(
                        child,
                        'more',
                        USER.id,
                        idem('follow-up', key),
                        undefined,
                        false,
                        undefined,
                        null,
                        claim
                    )
                );

            const first = await ask(above);
            await store.complete(first.id, (await claimOf(first.id)).run.leaseToken, OK);
            const second = await ask(own);

            expect(second.replayed).toBeUndefined();
            expect(second.id).not.toBe(first.id);
            expect(await ask(above)).toEqual({ id: first.id, replayed: true });
        });

        it('answers a caller root it could not read as retryable', async () => {
            const rootOf = (claim: TaskClaim | undefined) => db.sql.begin((tx) => callerRootOf(tx, ORG, claim));
            await refusedWith(rootOf({ jobId: randomUUID(), claimSeq: 1 }), true);
            await refusedWith(rootOf({ jobId: 'not a uuid', claimSeq: 1 }), true);
            expect(await rootOf(undefined)).toBeNull();
        });
    });
});
