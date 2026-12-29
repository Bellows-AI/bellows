import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql, TransactionSql } from 'postgres';
import {
    IDEMPOTENCY_RETENTION_HOURS,
    IdempotencyKeyReusedError,
    type IdempotencyInput,
    type IdempotentOperation,
} from '../src/db/jobs/job-store-idempotency.js';
import { useTestDb } from './harness.js';
import { randomGithubId, testOrg } from './fixtures-accounts.js';
import { withoutTransitionGuard } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { followUpInTx, insertJobInTx, threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

const enabled = Boolean(process.env.DATABASE_URL);

let sql: Sql;
let store: JobSlices;
let otherOrgStore: JobSlices;

const ORG = testOrg();
const OTHER_ORG = testOrg();
/** A lease long enough that nothing in this suite outlives it by accident. */
const LEASE_SECONDS = 300;
const CONCURRENT_DUPLICATES = 8;

/** Parallel duplicates need real connections; a pool of two would serialise them into a vacuous pass. */
const db = useTestDb({ max: CONCURRENT_DUPLICATES + 2, orgs: [ORG, OTHER_ORG] });

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
    otherOrgStore = jobStoreOf({ sql, orgId: OTHER_ORG });
});

let accounts = 0;
/** A real account for created_by to point at, written directly: this file is about the job table. */
const account = async (): Promise<string> => {
    accounts += 1;
    const [row] = await sql<{ id: string }[]>`
        insert into app_user (github_user_id, github_login)
        values (${randomGithubId()}, ${`idem-user-${accounts}`})
        returning id
    `;
    return row!.id;
};

let keys = 0;
/** A fresh, valid key per call, so no test leans on another's rows. */
const freshKey = (): string => {
    keys += 1;
    return `key-${keys}-${Math.random().toString(36).slice(2, 10)}`;
};

const idem = (operation: IdempotentOperation, key: string, fingerprint = 'fp-a'): IdempotencyInput => ({
    operation,
    key,
    fingerprint,
});

const TARGET = { repo: null, executor: null };

const createdOk = async (
    s: JobSlices,
    command: string,
    by: string | null,
    input?: IdempotencyInput
): Promise<{ id: string; replayed?: boolean }> => {
    const ref = await s.create(command, by, { ...TARGET, ...(input ? { idempotency: input } : {}) });
    if (typeof ref === 'string') throw new Error(`create refused: ${ref}`);
    return ref;
};

const jobCount = async (): Promise<number> => {
    const [row] = await sql<{ n: number }[]>`select count(*)::int as n from job`;
    return row!.n;
};

/** Takes a queued job to a finished run, the state a follow-up and a retry accept. */
const finish = async (id: string): Promise<void> => {
    const claim = await store.claim('w1', LEASE_SECONDS);
    await store.complete(id, claim!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
};

describe.runIf(enabled)('mutation idempotency (#589)', () => {
    describe('create', () => {
        it('answers the first attempt as new and every repeat with the same task', async () => {
            const user = await account();
            const input = idem('create', freshKey());

            const first = await createdOk(store, 'echo hi', user, input);
            const repeat = await createdOk(store, 'echo hi', user, input);

            expect(first.replayed).toBeUndefined();
            expect(repeat).toEqual({ id: first.id, replayed: true });
            expect(await jobCount()).toBe(1);
        });

        it('makes one task when duplicates arrive concurrently', async () => {
            const user = await account();
            const input = idem('create', freshKey());

            const results = await Promise.all(
                Array.from({ length: CONCURRENT_DUPLICATES }, () => createdOk(store, 'echo hi', user, input))
            );

            expect(new Set(results.map((r) => r.id)).size).toBe(1);
            expect(results.filter((r) => r.replayed).length).toBe(CONCURRENT_DUPLICATES - 1);
            expect(await jobCount()).toBe(1);
        });

        it('recovers the result of a write whose response was lost after commit', async () => {
            const user = await account();
            const input = idem('create', freshKey());
            // The first call commits; the caller never sees its answer, so it asks again.
            const lost = await createdOk(store, 'echo hi', user, input);

            const recovered = await createdOk(store, 'echo hi', user, input);

            expect(recovered.id).toBe(lost.id);
        });

        it('refuses the same key with a different payload and creates nothing', async () => {
            const user = await account();
            const key = freshKey();
            await createdOk(store, 'echo hi', user, idem('create', key, 'fp-a'));

            await expect(createdOk(store, 'echo other', user, idem('create', key, 'fp-b'))).rejects.toBeInstanceOf(
                IdempotencyKeyReusedError
            );
            expect(await jobCount()).toBe(1);
        });

        it('keeps a key per caller, per organization and per operation', async () => {
            const alice = await account();
            const bob = await account();
            const key = freshKey();

            // Finished before a and b queue: finish() completes whatever the claim hands out first.
            const finished = await createdOk(store, 'parent', alice);
            await finish(finished.id);
            const a = await createdOk(store, 'echo hi', alice, idem('create', key));
            const b = await createdOk(store, 'echo hi', bob, idem('create', key));
            const elsewhere = await createdOk(otherOrgStore, 'echo hi', alice, idem('create', key));
            const followUp = await store.createFollowUp(finished.id, 'echo hi', alice, idem('follow-up', key));

            expect(new Set([a.id, b.id, elsewhere.id]).size).toBe(3);
            expect([a, b, elsewhere].some((r) => r.replayed)).toBe(false);
            expect(followUp).toMatchObject({ id: expect.any(String) });
            expect(followUp).not.toHaveProperty('replayed');
        });

        it('keys the no-account caller too', async () => {
            const input = idem('create', freshKey());
            const first = await createdOk(store, 'echo hi', null, input);
            const repeat = await createdOk(store, 'echo hi', null, input);
            expect(repeat).toEqual({ id: first.id, replayed: true });
        });

        it('persists across a restart: a fresh store on the same database still replays', async () => {
            const user = await account();
            const input = idem('create', freshKey());
            const first = await createdOk(store, 'echo hi', user, input);

            const restarted = jobStoreOf({ sql, orgId: ORG });

            expect(await createdOk(restarted, 'echo hi', user, input)).toEqual({ id: first.id, replayed: true });
        });

        it('stops replaying once the retention window has passed, and frees the key', async () => {
            const user = await account();
            const key = freshKey();
            const first = await createdOk(store, 'echo hi', user, idem('create', key, 'fp-a'));
            await sql`
                update job set idempotency_at = now() - make_interval(hours => ${IDEMPOTENCY_RETENTION_HOURS + 1})
                where id = ${first.id}
            `;

            // Past retention the key is free again — even for a different request.
            const next = await createdOk(store, 'echo other', user, idem('create', key, 'fp-b'));

            expect(next.id).not.toBe(first.id);
            expect(next.replayed).toBeUndefined();
            const [old] = await sql<{ idempotency_key: string | null }[]>`
                select idempotency_key from job where id = ${first.id}
            `;
            expect(old!.idempotency_key).toBeNull();
        });

        it('still replays just inside the retention window', async () => {
            const user = await account();
            const input = idem('create', freshKey());
            const first = await createdOk(store, 'echo hi', user, input);
            await sql`
                update job set idempotency_at = now() - make_interval(hours => ${IDEMPOTENCY_RETENTION_HOURS - 1})
                where id = ${first.id}
            `;
            expect(await createdOk(store, 'echo hi', user, input)).toEqual({ id: first.id, replayed: true });
        });

        it('forgets the key with the task: removing the thread frees it', async () => {
            const user = await account();
            const input = idem('create', freshKey());
            const first = await createdOk(store, 'echo hi', user, input);
            await store.removeThread(first.id, user);

            const again = await createdOk(store, 'echo hi', user, input);

            expect(again.id).not.toBe(first.id);
            expect(again.replayed).toBeUndefined();
        });

        it('creates without recording anything when no key is sent', async () => {
            const user = await account();
            const first = await createdOk(store, 'echo hi', user);
            const second = await createdOk(store, 'echo hi', user);
            expect(second.id).not.toBe(first.id);
            const [row] = await sql<
                { n: number }[]
            >`select count(*)::int as n from job where idempotency_key is not null`;
            expect(row!.n).toBe(0);
        });
    });

    describe('follow-up', () => {
        it('replays instead of refusing the busy thread as still unfinished', async () => {
            const user = await account();
            const parent = await createdOk(store, 'first', user);
            await finish(parent.id);
            const input = idem('follow-up', freshKey());

            const first = await store.createFollowUp(parent.id, 'again', user, input);
            // Eligibility is the THREAD's, and the follow-up is now queued in it, so a
            // keyless repeat is refused...
            expect(await store.createFollowUp(parent.id, 'again', user)).toBe('not_finished');
            // ...but the keyed repeat finds the row it already made.
            const repeat = await store.createFollowUp(parent.id, 'again', user, input);

            expect(first).toMatchObject({ id: expect.any(String) });
            expect(repeat).toEqual({ id: (first as { id: string }).id, replayed: true });
        });

        it('refuses a changed command under the same key', async () => {
            const user = await account();
            const parent = await createdOk(store, 'first', user);
            await finish(parent.id);
            const key = freshKey();
            await store.createFollowUp(parent.id, 'again', user, idem('follow-up', key, 'fp-a'));

            await expect(
                store.createFollowUp(parent.id, 'different', user, idem('follow-up', key, 'fp-b'))
            ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
        });

        it('stores no key for a follow-up the store refused', async () => {
            const user = await account();
            const queued = await createdOk(store, 'still queued', user);
            const key = freshKey();

            // Not finished: refused, and the refusal must not have claimed the key.
            expect(await store.createFollowUp(queued.id, 'again', user, idem('follow-up', key, 'fp-a'))).toBe(
                'not_finished'
            );
            await finish(queued.id);
            const later = await store.createFollowUp(queued.id, 'other', user, idem('follow-up', key, 'fp-b'));

            expect(later).toMatchObject({ id: expect.any(String) });
        });

        it('does not let a stored result bypass the author check once the parent changed hands', async () => {
            const owner = await account();
            const parent = await createdOk(store, 'first', owner);
            await finish(parent.id);
            const input = idem('follow-up', freshKey());
            await store.createFollowUp(parent.id, 'again', owner, input);
            // The thread's owner is its root's frozen execution user; only deleting the account nulls it, so the
            // setup writes that state without firing the trigger that refuses a direct null.
            await withoutTransitionGuard(
                sql,
                (tx) => tx`update job set execution_user_id = null where id = ${parent.id}`
            );

            expect(await store.createFollowUp(parent.id, 'again', owner, input)).toBe('forbidden');
        });

        it('replays an admin follow-up under the admin’s key', async () => {
            const owner = await account();
            const admin = await account();
            const parent = await createdOk(store, 'first', owner);
            await finish(parent.id);
            const input = idem('follow-up', freshKey());

            const first = await store.createFollowUp(parent.id, 'again', admin, input, undefined, true);
            const repeat = await store.createFollowUp(parent.id, 'again', admin, input, undefined, true);

            expect(first).toMatchObject({ id: expect.any(String) });
            expect(repeat).toEqual({ id: (first as { id: string }).id, replayed: true });
        });

        it('refuses a changed body under an admin’s reused key', async () => {
            const owner = await account();
            const admin = await account();
            const parent = await createdOk(store, 'first', owner);
            await finish(parent.id);
            const key = freshKey();
            await store.createFollowUp(parent.id, 'again', admin, idem('follow-up', key, 'fp-a'), undefined, true);

            await expect(
                store.createFollowUp(parent.id, 'different', admin, idem('follow-up', key, 'fp-b'), undefined, true)
            ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
        });

        it('never replays an admin’s key for the author', async () => {
            const owner = await account();
            const admin = await account();
            const parent = await createdOk(store, 'first', owner);
            await finish(parent.id);
            const key = freshKey();
            await store.createFollowUp(parent.id, 'again', admin, idem('follow-up', key), undefined, true);

            // The key is scoped to its caller: the author has none stored, and the thread is busy with the admin's turn.
            expect(await store.createFollowUp(parent.id, 'again', owner, idem('follow-up', key))).toBe('not_finished');
        });

        it('re-passes the admin check at replay', async () => {
            const owner = await account();
            const admin = await account();
            const parent = await createdOk(store, 'first', owner);
            await finish(parent.id);
            const input = idem('follow-up', freshKey());
            await store.createFollowUp(parent.id, 'again', admin, input, undefined, true);

            expect(await store.createFollowUp(parent.id, 'again', admin, input, undefined, false)).toBe('forbidden');
        });
    });

    describe('retry', () => {
        it('replays a retried retry instead of refusing the head as still unfinished', async () => {
            const user = await account();
            const parent = await createdOk(store, 'first', user);
            await finish(parent.id);
            const input = idem('retry', freshKey());

            const first = await store.createRetry(parent.id, user, input);
            const repeat = await store.createRetry(parent.id, user, input);

            expect(first).toMatchObject({ id: expect.any(String) });
            expect(repeat).toEqual({ id: (first as { id: string }).id, replayed: true });
            expect(await store.createRetry(parent.id, user)).toBe('not_finished');
        });

        it('makes one retry when duplicates arrive concurrently', async () => {
            const user = await account();
            const parent = await createdOk(store, 'first', user);
            await finish(parent.id);
            const input = idem('retry', freshKey());

            const results = await Promise.all(
                Array.from({ length: CONCURRENT_DUPLICATES }, () => store.createRetry(parent.id, user, input))
            );

            const ids = results.map((r) => (typeof r === 'string' ? r : r.id));
            expect(new Set(ids).size).toBe(1);
            expect(await jobCount()).toBe(2);
        });

        it('does not replay to a caller who is not the thread author', async () => {
            const owner = await account();
            const stranger = await account();
            const parent = await createdOk(store, 'first', owner);
            await finish(parent.id);
            const key = freshKey();
            await store.createRetry(parent.id, owner, idem('retry', key));

            // The key is the owner's: the stranger's request is a different scope, so it is not
            // replayed — it meets the thread as it is (a queued head) and is refused.
            const refused = await store.createRetry(parent.id, stranger, idem('retry', key));
            expect(typeof refused).toBe('string');
        });
    });
});

/** A create asked by the task whose thread is `parent`: it runs as `by`, as its owner's own create does. */
const childOf = async (
    parent: string,
    by: string,
    input: IdempotencyInput
): Promise<{ id: string; replayed?: boolean }> => {
    const ref = await store.create('child', by, { ...TARGET, orchestratorRootJobId: parent, idempotency: input });
    if (typeof ref === 'string') throw new Error(`create refused: ${ref}`);
    return ref;
};

const storedKey = async (id: string): Promise<string | null> => {
    const [row] = await sql<{ idempotency_key: string | null }[]>`select idempotency_key from job where id = ${id}`;
    return row!.idempotency_key;
};

describe.runIf(enabled)('per parent task', () => {
    /** Two coordinators that run as one user. */
    const twoParents = async () => {
        const user = await account();
        const [a, b] = [await createdOk(store, 'parent a', user), await createdOk(store, 'parent b', user)];
        return { user, a: a.id, b: b.id };
    };

    it('makes one child per parent for one key', async () => {
        const { user, a, b } = await twoParents();
        const input = idem('create', freshKey());

        const first = await childOf(a, user, input);
        const second = await childOf(b, user, input);

        expect(second.id).not.toBe(first.id);
        expect([first, second].some((r) => r.replayed)).toBe(false);
        expect(await childOf(a, user, input)).toEqual({ id: first.id, replayed: true });
        expect(await childOf(b, user, input)).toEqual({ id: second.id, replayed: true });
    });

    it('does not conflict with another parent’s different request', async () => {
        const { user, a, b } = await twoParents();
        const key = freshKey();
        const first = await childOf(a, user, idem('create', key, 'fp-a'));

        const second = await childOf(b, user, idem('create', key, 'fp-b'));

        expect(second.id).not.toBe(first.id);
    });

    it('keeps a person’s key apart from their coordinator’s', async () => {
        const { user, a } = await twoParents();
        const input = idem('create', freshKey());
        const own = await createdOk(store, 'child', user, input);

        const child = await childOf(a, user, input);

        expect(child.id).not.toBe(own.id);
        expect(child.replayed).toBeUndefined();
        expect(await createdOk(store, 'child', user, input)).toEqual({ id: own.id, replayed: true });
    });

    it('expires one parent’s key and still replays the other’s', async () => {
        const { user, a, b } = await twoParents();
        const input = idem('create', freshKey());
        const ofA = await childOf(a, user, input);
        const ofB = await childOf(b, user, input);
        await sql`
            update job set idempotency_at = now() - make_interval(hours => ${IDEMPOTENCY_RETENTION_HOURS + 1})
            where id = ${ofA.id}
        `;

        const again = await childOf(a, user, input);

        expect(again.replayed).toBeUndefined();
        expect([ofA.id, ofB.id]).not.toContain(again.id);
        expect(await childOf(b, user, input)).toEqual({ id: ofB.id, replayed: true });
    });

    it('stores a person’s key as sent', async () => {
        const user = await account();
        const key = freshKey();
        expect(await storedKey((await createdOk(store, 'mine', user, idem('create', key))).id)).toBe(key);
    });

    it('refuses changed input under one parent, and adds no row', async () => {
        const { user, a } = await twoParents();
        const key = freshKey();
        await childOf(a, user, idem('create', key, 'fp-a'));
        const before = await jobCount();

        await expect(childOf(a, user, idem('create', key, 'fp-b'))).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
        expect(await jobCount()).toBe(before);
    });

    it('keeps two keys apart after both parents are removed', async () => {
        const { user, a, b } = await twoParents();
        const input = idem('create', freshKey());
        const children = [await childOf(a, user, input), await childOf(b, user, input)].map((r) => r.id);

        // A task keeps what it started (201), so the links are cleared first: the state a removal under the earlier
        // rule left behind, which stays valid.
        await sql`update job set orchestrator_root_job_id = null where org_id = ${ORG} and id = any(${children}::uuid[])`;
        expect(await store.removeThread(a, user)).toMatchObject({ result: 'ok' });
        expect(await store.removeThread(b, user)).toMatchObject({ result: 'ok' });

        const left = await sql<{ id: string }[]>`select id from job where org_id = ${ORG}`;
        expect(left.map((row) => row.id).sort()).toEqual([...children].sort());
    });
});

describe.runIf(enabled)('a keyed write that never commits', () => {
    class Aborted extends Error {}
    const createIn = (tx: TransactionSql, user: string, input: IdempotencyInput) =>
        insertJobInTx(
            tx,
            { sql, orgId: ORG },
            { command: 'child', createdBy: user, target: { ...TARGET, idempotency: input } }
        );

    it.each(['create', 'follow-up'] as const)(
        'leaves no key behind when the transaction rolls back after the insert: %s',
        async (operation) => {
            const user = await account();
            const parent = await createdOk(store, 'first', user);
            await finish(parent.id);
            const input = idem(operation, freshKey());
            const write = (tx: TransactionSql) =>
                operation === 'create'
                    ? createIn(tx, user, input)
                    : followUpInTx(tx, {
                          orgId: ORG,
                          parentId: parent.id,
                          command: 'more',
                          createdBy: user,
                          idempotency: input,
                      });
            const before = await jobCount();

            let lost: unknown;
            await expect(
                sql.begin(async (tx) => {
                    lost = await write(tx);
                    throw new Aborted();
                })
            ).rejects.toBeInstanceOf(Aborted);

            expect(lost).toMatchObject({ id: expect.any(String) });
            expect(await jobCount()).toBe(before);
            const next = await sql.begin(write);
            expect(next).toEqual({ id: expect.any(String) });
            expect(await jobCount()).toBe(before + 1);
        }
    );

    it('lets a waiting duplicate create the task when the first rolls back', async () => {
        const user = await account();
        const input = idem('create', freshKey());
        let inserted!: () => void;
        const isInserted = new Promise<void>((resolve) => {
            inserted = resolve;
        });
        let abort!: () => void;
        const isAborted = new Promise<void>((resolve) => {
            abort = resolve;
        });
        const first = sql
            .begin(async (tx) => {
                await createIn(tx, user, input);
                inserted();
                await isAborted;
                throw new Aborted();
            })
            .catch((e: unknown) => e);
        await isInserted;
        const second = createdOk(store, 'child', user, input);
        for (;;) {
            const [row] = await sql<{ n: number }[]>`
                select count(*)::int as n from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'
            `;
            if (row!.n > 0) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        abort();

        expect(await first).toBeInstanceOf(Aborted);
        expect(await second).toEqual({ id: expect.any(String) });
        expect(await jobCount()).toBe(1);
    });

    it('rolls back when the backend is terminated before commit', async () => {
        const user = await account();
        const input = idem('create', freshKey());

        await expect(
            sql.begin(async (tx) => {
                await createIn(tx, user, input);
                const [backend] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
                await sql`select pg_terminate_backend(${backend!.pid})`;
                // The closed connection rejects the transaction; a query of our own would race the closing socket.
                await new Promise(() => {});
            })
        ).rejects.toThrow();

        expect(await jobCount()).toBe(0);
        expect(await createdOk(store, 'child', user, input)).toEqual({ id: expect.any(String) });
        expect(await jobCount()).toBe(1);
    });
});

describe.runIf(enabled)('mutation idempotency with attachments', () => {
    const readyFile = async (uploader: string): Promise<string> => {
        const id = randomUUID();
        await sql`
            insert into input_attachment (org_id, id, uploader_id, name, media_type, size_bytes, sha256, object_key, state)
            values (${ORG}, ${id}, ${uploader}, 'a.txt', 'text/plain', 10, ${randomUUID()}, ${`k/${id}`}, 'ready')
        `;
        return id;
    };
    const boundTo = async (id: string): Promise<string | null> => {
        const [row] = await sql<{ bound_job_id: string | null }[]>`
            select bound_job_id from input_attachment where id = ${id}
        `;
        return row!.bound_job_id;
    };

    it('replays a create with the same files as the same task and binds nothing twice', async () => {
        const user = await account();
        const file = await readyFile(user);
        const input = idem('create', freshKey());
        const target = { ...TARGET, attachmentIds: [file], idempotency: input };

        const first = await store.create('look', user, target);
        const repeat = await store.create('look', user, target);

        if (typeof first === 'string' || typeof repeat === 'string') throw new Error('refused');
        expect(repeat).toEqual({ id: first.id, replayed: true });
        expect(await boundTo(file)).toBe(first.id);
        expect(await jobCount()).toBe(1);
    });

    it('refuses the same key for a different set of files', async () => {
        const user = await account();
        const [a, b] = [await readyFile(user), await readyFile(user)];
        const key = freshKey();
        await store.create('look', user, {
            ...TARGET,
            attachmentIds: [a, b],
            idempotency: idem('create', key, 'fp-ab'),
        });

        await expect(
            store.create('look', user, { ...TARGET, attachmentIds: [b, a], idempotency: idem('create', key, 'fp-ba') })
        ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
        expect(await jobCount()).toBe(1);
    });

    it('replays a follow-up with the same files as the same task', async () => {
        const user = await account();
        const parent = await createdOk(store, 'first', user);
        await finish(parent.id);
        const file = await readyFile(user);
        const input = idem('follow-up', freshKey());

        const first = await store.createFollowUp(parent.id, 'again', user, input, [], undefined, [file]);
        await finish((first as { id: string }).id);
        const repeat = await store.createFollowUp(parent.id, 'again', user, input, [], undefined, [file]);

        expect(repeat).toEqual({ id: (first as { id: string }).id, replayed: true });
        expect(await boundTo(file)).toBe((first as { id: string }).id);
    });
});
