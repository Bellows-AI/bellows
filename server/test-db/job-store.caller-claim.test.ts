import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { CallerClaimError, type TaskClaim } from '../src/db/jobs/caller-claim.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { waitAdvisoryXactLock } from '../src/db/pool.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { expireLease } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);

const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const USER = testUser('coordinator-owner');
const LEASE_SECONDS = 60;
const SHORT_LEASE_MS = 600;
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
    const db = useTestDb({ orgs: [ORG], users: [USER] });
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
});
