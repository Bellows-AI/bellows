import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { ReplayLimitError, refuseAtReplayCap } from '../src/db/jobs/job-store-replay-cap.js';
import { replayMethods } from '../src/db/jobs/job-store-replays.js';
import { admissionLockKey, takeAskerSlot, type AdmissionBudgets } from '../src/db/jobs/job-store-admission.js';
import { STAGED_COMMIT_REASON, conclusionMethods } from '../src/db/jobs/job-store-conclusions.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { type CraftShape, craftJob, expireLease, spendInterruptionBudget } from './fixtures-jobs.js';
import { randomUUID } from 'node:crypto';
import type { PlanLimits } from '../src/db/plan-limits.js';
import { expectUnblocked } from './fixtures-locks.js';
import { jobSlices } from './job-slices.js';
import { SHA_A, readersAnswering, recordStart } from './replay-fixtures.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, conclusionMethods, readMethods, runControlMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

const enabled = Boolean(process.env.DATABASE_URL);

const ORG_A = testOrg();
const ORG_B = testOrg();
const LEASE_SECONDS = 300;
const REPO_X = 'acme/x';
const REPO_Y = 'acme/y';

const USER = testUser('replayer');

const db = useTestDb({ max: 12, orgs: [ORG_A, ORG_B], users: [USER] });
let sql: Sql;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
});

const storeFor = (orgId: string, admission?: AdmissionBudgets): JobSlices =>
    jobStoreOf({ sql, orgId, ...(admission ? { admission } : {}) });

/** An authorless row, in whatever state the case needs. */
const craft = (org: string, shape: CraftShape) => craftJob({ sql, org, author: '' }, { author: null, ...shape });

/** A queued root, `olderByMinutes` before now so the queue order is the order of the calls. */
const queued = (org: string, repo: string | null = REPO_X, olderByMinutes = 0) =>
    craft(org, { repo, createdMinutesAgo: olderByMinutes });

/** A worker still holding a running row that took no slot: claimed before any budget existed. */
const runningUnslotted = (org: string, repo: string | null = REPO_X) =>
    craft(org, { repo, status: 'running', lease: 'live', startedMinutesAgo: 1 });

/** Marks a crafted row as a replay. */
const asReplay = async (id: string): Promise<string> => {
    await sql`update job set is_replay = true where id = ${id}`;
    return id;
};

const runningCount = async (where = sql`true`): Promise<number> => {
    const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from job where status = 'running' and review_of is null and ${where}
    `;
    return row!.n;
};

describe.skipIf(!enabled)('shared admission budgets', () => {
    it('refuses new work past the global budget across orgs, and admits it once a slot frees', async () => {
        const a = storeFor(ORG_A, { global: 2 });
        const b = storeFor(ORG_B, { global: 2 });
        await queued(ORG_A, REPO_X, 3);
        await queued(ORG_B, REPO_X, 2);
        const last = await queued(ORG_A, REPO_X, 1);

        const first = await a.claim('w1', LEASE_SECONDS);
        expect(await b.claim('w2', LEASE_SECONDS)).not.toBeNull();
        expect(await a.claim('w3', LEASE_SECONDS)).toBeNull();

        await a.complete(first!.id, first!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        expect((await a.claim('w3', LEASE_SECONDS))?.id).toBe(last);
    });

    it('caps one org without touching another', async () => {
        const a = storeFor(ORG_A, { org: 1 });
        const b = storeFor(ORG_B, { org: 1 });
        await queued(ORG_A, REPO_X, 3);
        await queued(ORG_A, REPO_Y, 2);
        await queued(ORG_B, REPO_X, 1);

        expect(await a.claim('w1', LEASE_SECONDS)).not.toBeNull();
        expect(await a.claim('w2', LEASE_SECONDS)).toBeNull();
        expect(await b.claim('w3', LEASE_SECONDS)).not.toBeNull();
    });

    it('a full repo does not hold up the rest of its org, and its waiting row keeps its place', async () => {
        const a = storeFor(ORG_A, { repo: 1 });
        await queued(ORG_A, REPO_X, 3);
        const waiting = await queued(ORG_A, REPO_X, 2);
        const other = await queued(ORG_A, REPO_Y, 1);

        await a.claim('w1', LEASE_SECONDS);
        expect((await a.claim('w2', LEASE_SECONDS))?.id).toBe(other);
        expect(await a.claim('w3', LEASE_SECONDS)).toBeNull();

        const [row] = await sql<{ claim_deferred_until: Date | null }[]>`
            select claim_deferred_until from job where id = ${waiting}
        `;
        expect(row!.claim_deferred_until).toBeNull();
    });

    it('concurrent claimers across orgs never exceed the global budget', async () => {
        const LIMIT = 3;
        const stores = [ORG_A, ORG_B].map((org) => storeFor(org, { global: LIMIT }));
        for (let i = 0; i < 4; i++) {
            await queued(ORG_A, `acme/a${i}`, 10 - i);
            await queued(ORG_B, `acme/b${i}`, 10 - i);
        }
        const CLAIMERS = 8;
        const claims = await Promise.all(
            Array.from({ length: CLAIMERS }, (_, i) => stores[i % 2]!.claim(`w${i}`, LEASE_SECONDS))
        );
        expect(claims.filter((c) => c !== null)).toHaveLength(LIMIT);
        expect(await runningCount()).toBe(LIMIT);
    });

    it('rows running before the budget existed count against it, even under concurrent claims', async () => {
        const LIMIT = 3;
        await runningUnslotted(ORG_A);
        await runningUnslotted(ORG_B);
        for (let i = 0; i < 4; i++) await queued(i % 2 === 0 ? ORG_A : ORG_B, `acme/r${i}`, 10 - i);
        const stores = [ORG_A, ORG_B].map((org) => storeFor(org, { global: LIMIT }));

        // Racing claimers that meet over moving the unslotted rows may all refuse for one poll, but
        // never admit past the budget; the moves they commit let the next polls fill it exactly.
        const CLAIMERS = 6;
        await Promise.all(Array.from({ length: CLAIMERS }, (_, i) => stores[i % 2]!.claim(`w${i}`, LEASE_SECONDS)));
        expect(await runningCount()).toBeLessThanOrEqual(LIMIT);
        for (let poll = 0; poll < CLAIMERS; poll++) await stores[poll % 2]!.claim(`p${poll}`, LEASE_SECONDS);
        expect(await runningCount()).toBe(LIMIT);
    });

    it('a slot another claimer holds is skipped, never waited on', async () => {
        const a = storeFor(ORG_A, { global: 2 });
        const id = await queued(ORG_A);
        const holder = await sql.reserve();
        try {
            await holder`select pg_advisory_lock(hashtextextended(${admissionLockKey('global', '', 1)}, 0))`;
            expect((await expectUnblocked(a.claim('w1', LEASE_SECONDS)))?.id).toBe(id);
            const [row] = await sql<{ slot: number }[]>`select admission_slot_global as slot from job where id = ${id}`;
            expect(row!.slot).toBe(2);
        } finally {
            await holder`select pg_advisory_unlock_all()`;
            holder.release();
        }
    });

    it('lowering a limit admits nothing until occupancy drains below it', async () => {
        const wide = storeFor(ORG_A, { global: 3 });
        for (let i = 0; i < 3; i++) await queued(ORG_A, `acme/l${i}`, 10 - i);
        const claims: Awaited<ReturnType<JobSlices['claim']>>[] = [];
        for (let i = 0; i < 3; i++) claims.push(await wide.claim(`w${i}`, LEASE_SECONDS));
        // Slot 1 frees; slots 2 and 3 stay held. Under a limit of 2 that is already full.
        await wide.complete(claims[0]!.id, claims[0]!.leaseToken, { status: 'succeeded', exitCode: 0, output: '' });
        await queued(ORG_A, 'acme/l-next');

        const narrow = storeFor(ORG_A, { global: 2 });
        expect(await narrow.claim('w9', LEASE_SECONDS)).toBeNull();
        expect(await runningCount()).toBe(2);
    });

    it('a crashed owner keeps its slot, and its takeover needs no free one', async () => {
        const a = storeFor(ORG_A, { global: 1 });
        const crashed = await queued(ORG_A, REPO_X, 2);
        await queued(ORG_A, REPO_Y, 1);
        await a.claim('w1', LEASE_SECONDS);
        await expireLease(sql, crashed);

        const takeover = await a.claim('w2', LEASE_SECONDS);
        expect(takeover).toMatchObject({ id: crashed, continuesInterrupted: false });
        expect(await a.claim('w3', LEASE_SECONDS)).toBeNull();
    });

    it('a crashed owner still fills the budget for another org until its takeover', async () => {
        const a = storeFor(ORG_A, { global: 1 });
        const b = storeFor(ORG_B, { global: 1 });
        const crashed = await queued(ORG_A, REPO_X, 2);
        await queued(ORG_B, REPO_Y, 1);
        await a.claim('w1', LEASE_SECONDS);
        await expireLease(sql, crashed);

        expect(await b.claim('w2', LEASE_SECONDS)).toBeNull();
        expect(await runningCount()).toBe(1);
        expect(await a.claim('w3', LEASE_SECONDS)).toMatchObject({ id: crashed });
    });

    it('an exhausted crashed row is retired and its slot admits queued work in the same poll', async () => {
        const a = storeFor(ORG_A, { global: 1 });
        const crashed = await queued(ORG_A, REPO_X, 2);
        const next = await queued(ORG_A, REPO_Y, 1);
        await a.claim('w1', LEASE_SECONDS);
        await spendInterruptionBudget(sql, crashed);
        await sql`update job set attempts = max_attempts where id = ${crashed}`;
        await expireLease(sql, crashed);

        expect((await a.claim('w2', LEASE_SECONDS))?.id).toBe(next);
        const [row] = await sql<{ status: string }[]>`select status from job where id = ${crashed}`;
        expect(row!.status).toBe('dead');
    });

    it('a review row is never counted', async () => {
        const a = storeFor(ORG_A, { global: 1 });
        const caller = await craft(ORG_A, { status: 'succeeded' });
        const review = await runningUnslotted(ORG_A);
        await sql`
            update job set review_of = ${caller}, review_key = 'k', review_profile = 'p',
                           review_spec = '{}'::jsonb, review_revision = 'r', review_ref = 'ref'
            where id = ${review}
        `;
        const id = await queued(ORG_A, REPO_Y);

        expect((await a.claim('w1', LEASE_SECONDS))?.id).toBe(id);
    });

    it('a running replay holds an org slot like any other running row', async () => {
        const a = storeFor(ORG_A, { org: 1 });
        await asReplay(await runningUnslotted(ORG_A));
        await queued(ORG_A, REPO_Y);

        expect(await a.claim('w1', LEASE_SECONDS)).toBeNull();
    });

    it('a claimed replay takes a slot and the next claim in the org waits', async () => {
        const a = storeFor(ORG_A, { org: 1 });
        const replayId = await asReplay(await queued(ORG_A, REPO_X, 2));
        await queued(ORG_A, REPO_Y, 1);

        expect((await a.claim('w1', LEASE_SECONDS))?.id).toBe(replayId);
        expect(await a.claim('w2', LEASE_SECONDS)).toBeNull();
    });

    it('a handed-over row frees its slot and is offered ahead of older queued work', async () => {
        const a = storeFor(ORG_A, { global: 1 });
        await queued(ORG_A, REPO_Y, 30);
        const handed = await queued(ORG_A, REPO_X, 60);
        const claim = await a.claim('w1', LEASE_SECONDS);
        expect(claim?.id).toBe(handed);
        await sql`update job set session_id = ${'session-of-the-handed-over-run'} where id = ${handed}`;
        // A newer row queued before the release: oldest-first alone would offer it first.
        await sql`update job set created_at = now() - interval '90 minutes' where id <> ${handed} and org_id = ${ORG_A}`;
        await a.interrupt(handed, claim!.leaseToken, { reason: 'drained', release: true });

        expect((await a.claim('w2', LEASE_SECONDS))?.id).toBe(handed);
    });

    it('without a budget nothing is refused', async () => {
        const a = storeFor(ORG_A);
        for (let i = 0; i < 3; i++) await queued(ORG_A, REPO_X + i, 3 - i);
        for (let i = 0; i < 3; i++) expect(await a.claim(`w${i}`, LEASE_SECONDS)).not.toBeNull();
    });
});

/** A replay thread root in whatever state the case needs: a crafted job with `is_replay` set. */
const replayRow = async (org: string, status: NonNullable<CraftShape['status']> = 'queued'): Promise<string> => {
    const id = await craftJob({ sql, org, author: '' }, { author: null, status });
    await sql`update job set is_replay = true where id = ${id}`;
    return id;
};

/** A later row of a replay thread, as a follow-up or a workflow node is. */
const replayMember = async (org: string, root: string, status: NonNullable<CraftShape['status']>): Promise<string> => {
    const id = await craftJob({ sql, org, author: '' }, { author: null, status, root, parent: root });
    await sql`update job set is_replay = true where id = ${id}`;
    return id;
};

const atCap = (org: string, max: number) => sql.begin((tx) => refuseAtReplayCap(tx, org, max));

describe.skipIf(!enabled)('refuseAtReplayCap', () => {
    it('admits a replay while the org holds fewer than the cap', async () => {
        await replayRow(ORG_A);
        await expect(atCap(ORG_A, 2)).resolves.toBeUndefined();
    });

    it('refuses at the cap with ReplayLimitError carrying code REPLAY_LIMIT and the max', async () => {
        await replayRow(ORG_A, 'queued');
        await replayRow(ORG_A, 'running');
        await expect(atCap(ORG_A, 2)).rejects.toMatchObject({
            name: 'ReplayLimitError',
            code: 'REPLAY_LIMIT',
            max: 2,
            message: 'replay limit reached: 2 active replays',
        });
        await expect(atCap(ORG_A, 2)).rejects.toBeInstanceOf(ReplayLimitError);
    });

    it('counts queued and running replays, never finished ones', async () => {
        await replayRow(ORG_A, 'queued');
        for (const status of ['succeeded', 'failed', 'dead', 'stopped'] as const) await replayRow(ORG_A, status);
        await expect(atCap(ORG_A, 2)).resolves.toBeUndefined();
        await replayRow(ORG_A, 'running');
        await expect(atCap(ORG_A, 2)).rejects.toBeInstanceOf(ReplayLimitError);
    });

    it('counts one organization at a time', async () => {
        await replayRow(ORG_A);
        await replayRow(ORG_A);
        await expect(atCap(ORG_B, 2)).resolves.toBeUndefined();
        await expect(atCap(ORG_A, 2)).rejects.toBeInstanceOf(ReplayLimitError);
    });

    it('never counts ordinary tasks or the reviewer rows of a replay', async () => {
        await replayRow(ORG_A);
        await craftJob({ sql, org: ORG_A, author: '' }, { author: null, status: 'queued' });
        await craftJob({ sql, org: ORG_A, author: '' }, { author: null, status: 'queued' });
        await craftJob({ sql, org: ORG_A, author: '' }, { author: null, status: 'running', lease: 'live' });
        const caller = await replayRow(ORG_A, 'succeeded');
        const review = await replayRow(ORG_A, 'running');
        await sql`
            update job set review_of = ${caller}, review_key = 'k', review_profile = 'p',
                           review_spec = '{}'::jsonb, review_revision = 'r', review_ref = 'ref'
            where id = ${review}
        `;
        await expect(atCap(ORG_A, 2)).resolves.toBeUndefined();
    });

    it('counts a replay thread once, however many of its rows are active', async () => {
        const root = await replayRow(ORG_A, 'queued');
        await replayMember(ORG_A, root, 'running');
        await replayMember(ORG_A, root, 'queued');
        await expect(atCap(ORG_A, 2)).resolves.toBeUndefined();
        await replayRow(ORG_A, 'queued');
        await expect(atCap(ORG_A, 2)).rejects.toBeInstanceOf(ReplayLimitError);
    });
});

/** A succeeded thread root with its start commit recorded: a source `createReplay` accepts without any reader. */
const source = async (org: string): Promise<string> => {
    const id = await craftJob({ sql, org, author: '' }, { author: null, status: 'succeeded' });
    await recordStart(sql, org, id, SHA_A);
    return id;
};

const replayStoreFor = (org: string, cap?: number) =>
    jobSlices(
        { sql, orgId: org, ...(cap === undefined ? {} : { replayMaxActivePerOrg: cap }) } satisfies CreateJobStoreDeps,
        replayMethods
    );

/** The one place that calls `createReplay`: no overrides, the requester is `USER`, the readers answer nothing. */
const makeReplay = (store: ReturnType<typeof replayStoreFor>, sourceId: string) =>
    store.createReplay({ source: sourceId, requesterId: USER.id, overrides: {} }, readersAnswering(null, null));

const replayThreads = async (org: string): Promise<number> => {
    const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from job where org_id = ${org} and is_replay and review_of is null
    `;
    return row!.n;
};

describe.skipIf(!enabled)('createReplay cap', () => {
    it('createReplay refuses at the cap and inserts no row', async () => {
        await replayRow(ORG_A);
        await replayRow(ORG_A);
        const store = replayStoreFor(ORG_A, 2);
        await expect(makeReplay(store, await source(ORG_A))).rejects.toBeInstanceOf(ReplayLimitError);
        expect(await replayThreads(ORG_A)).toBe(2);
    });

    it('concurrent createReplay calls never exceed the cap', async () => {
        const store = replayStoreFor(ORG_A, 2);
        const sourceId = await source(ORG_A);
        const settled = await Promise.allSettled(Array.from({ length: 6 }, () => makeReplay(store, sourceId)));
        const rejected = settled.filter((result) => result.status === 'rejected');
        expect(settled.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
        expect(rejected).toHaveLength(4);
        for (const result of rejected) expect(result.reason).toBeInstanceOf(ReplayLimitError);
        expect(await replayThreads(ORG_A)).toBe(2);
    });

    it('a store built without the cap dependency allows 2 active replays', async () => {
        const store = replayStoreFor(ORG_A);
        const sourceId = await source(ORG_A);
        await makeReplay(store, sourceId);
        await makeReplay(store, sourceId);
        await expect(makeReplay(store, sourceId)).rejects.toMatchObject({ name: 'ReplayLimitError', max: 2 });
    });

    it('a store built with replayMaxActivePerOrg 1 allows 1 active replay', async () => {
        const store = replayStoreFor(ORG_A, 1);
        const sourceId = await source(ORG_A);
        await makeReplay(store, sourceId);
        await expect(makeReplay(store, sourceId)).rejects.toMatchObject({ name: 'ReplayLimitError', max: 1 });
    });
});

/** `base` whose transactions fail the statement that matches `pattern`: a read that did not answer. */
const failingRead = (base: Sql, pattern: RegExp): Sql => {
    const wrap = (tx: Sql): Sql =>
        new Proxy(tx, {
            apply(target, thisArg, args: unknown[]) {
                const strings = args[0];
                if (Array.isArray(strings) && pattern.test(strings.join('?')))
                    return Promise.reject(new Error('read failed'));
                return Reflect.apply(target as never, thisArg, args);
            },
            get: (target, prop) => Reflect.get(target, prop),
        });
    return new Proxy(base, {
        apply: (target, thisArg, args: unknown[]) => Reflect.apply(target as never, thisArg, args),
        get(target, prop) {
            if (prop !== 'begin') return Reflect.get(target, prop);
            return (...args: unknown[]) => {
                const run = args[args.length - 1] as (tx: Sql) => unknown;
                return (target.begin as (...a: unknown[]) => unknown)(...args.slice(0, -1), (tx: Sql) => run(wrap(tx)));
            };
        },
    });
};

/**
 * A subtask uses its asker's slot (212): one at a time per asker, counted by no running limit while the asker runs. Rows
 * are written directly; the claim is the real one, with the capabilities of a driver that knows subtasks.
 */
describe.skipIf(!enabled)('a subtask on its asker’s slot', () => {
    const CAPABLE = { readOnlyRuns: true, subtasks: true } as const;
    const ONE = { global: 1, org: 1, repo: 1 } as const;

    const subStore = (org: string, admission?: AdmissionBudgets, planDefaults?: PlanLimits): JobSlices =>
        jobStoreOf({
            sql,
            orgId: org,
            ...(admission ? { admission } : {}),
            ...(planDefaults ? { planDefaults } : {}),
        });

    /** The run that asks: a running thread root whose lease is live. */
    const asker = (org: string, shape: CraftShape = {}) =>
        craft(org, { repo: REPO_X, status: 'running', lease: 'live', startedMinutesAgo: 1, ...shape });

    /** A subtask root of `askerId`'s thread, asked for by `askedBy`; the database makes it read-only. */
    const subtask = async (
        org: string,
        askerId: string,
        over: {
            askedBy?: string | null;
            source?: string | null;
            status?: 'queued' | 'running';
            lease?: 'live' | 'expired';
            marked?: boolean;
        } = {}
    ): Promise<string> => {
        const id = randomUUID();
        const askedBy = over.askedBy === undefined ? askerId : over.askedBy;
        await sql`
            insert into job (org_id, id, command, status, root_job_id, created_by, execution_user_id, repo,
                             lease_expires_at, source_root_job_id, asked_by_job_id, asker_slot, claimed_by, lease_token)
            values (${org}, ${id}, 'review', ${over.status ?? 'queued'}, ${id}, ${USER.id}, ${USER.id}, ${REPO_X},
                    ${over.lease === 'live' ? sql`now() + interval '5 minutes'` : sql`now() - interval '1 second'`},
                    ${over.source === undefined ? askerId : over.source}, ${askedBy}, ${over.marked === true},
                    ${over.status === 'running' ? 'w0' : null}, ${over.status === 'running' ? randomUUID() : null})
        `;
        return id;
    };

    const markOf = async (id: string) => {
        const [row] = await sql<{ asker_slot: boolean; slot: number | null }[]>`
            select asker_slot, admission_slot_org as slot from job where id = ${id}
        `;
        return row!;
    };

    it.each([
        ['the deployment', { global: 1 }, undefined],
        ['the organization', { org: 1 }, undefined],
        ['the repository', { repo: 1 }, undefined],
        ['the plan', undefined, { running: 1 }],
    ] as const)('is counted by no limit of %s', async (_scope, budgets, plan) => {
        const store = subStore(ORG_A, budgets, plan);
        const askerId = await asker(ORG_A);
        const sub = await subtask(ORG_A, askerId);
        const claim = await store.claim('w1', LEASE_SECONDS, CAPABLE);
        expect(claim).toMatchObject({ id: sub, askerSlotOf: askerId });
        expect((await markOf(sub)).asker_slot).toBe(true);

        // The asker ends; the subtask runs on and holds no place: the one place the limit has is free for ordinary work.
        await sql`update job set status = 'succeeded', finished_at = now() where id = ${askerId}`;
        const ordinary = await queued(ORG_A, REPO_X);
        expect((await store.claim('w2', LEASE_SECONDS, CAPABLE))?.id).toBe(ordinary);
    });

    it('a slot number an older board gave to such a row is not taken twice', async () => {
        const store = subStore(ORG_A, { org: 3 });
        const askerId = await asker(ORG_A);
        const sub = await subtask(ORG_A, askerId, { status: 'running', lease: 'live', marked: true });
        await sql`update job set admission_slot_org = 1 where id = ${sub}`;
        const ordinary = await queued(ORG_A, REPO_X);

        expect((await store.claim('w1', LEASE_SECONDS, CAPABLE))?.id).toBe(ordinary);

        const held = await sql<{ slot: number }[]>`
            select admission_slot_org as slot from job
            where org_id = ${ORG_A} and status = 'running' and admission_slot_org is not null
        `;
        expect(new Set(held.map((row) => row.slot)).size).toBe(held.length);
        expect(await runningCount(sql`org_id = ${ORG_A} and not asker_slot`)).toBe(2);
    });

    it('the deployment’s function leaves such a row out of its count and keeps its slot number taken', async () => {
        const store = subStore(ORG_A, { global: 3 });
        const askerId = await asker(ORG_A);
        const sub = await subtask(ORG_A, askerId, { status: 'running', lease: 'live', marked: true });
        await sql`update job set admission_slot_global = 1 where id = ${sub}`;
        const ordinary = await queued(ORG_A, REPO_X);

        expect((await store.claim('w1', LEASE_SECONDS, CAPABLE))?.id).toBe(ordinary);

        const held = await sql<{ slot: number }[]>`
            select admission_slot_global as slot from job where status = 'running' and admission_slot_global is not null
        `;
        expect(new Set(held.map((row) => row.slot)).size).toBe(held.length);
        expect(await runningCount(sql`org_id = ${ORG_A} and not asker_slot`)).toBe(2);
    });

    it('the limits hold for every other run as before', async () => {
        const store = subStore(ORG_A, ONE);
        const askerId = await asker(ORG_A);
        // Asked by a run, but no subtask: no source, so it takes no slot of its asker.
        await subtask(ORG_A, askerId, { source: null });
        await queued(ORG_A, REPO_X);

        expect(await store.claim('w1', LEASE_SECONDS, CAPABLE)).toBeNull();
        expect(await runningCount(sql`org_id = ${ORG_A}`)).toBe(1);
    });

    it('with every limit at one and the asker running, its first subtask is claimed', async () => {
        const store = subStore(ORG_A, ONE);
        const askerId = await asker(ORG_A);
        const sub = await subtask(ORG_A, askerId);
        expect((await store.claim('w1', LEASE_SECONDS, CAPABLE))?.id).toBe(sub);
        expect(await markOf(sub)).toEqual({ asker_slot: true, slot: null });
    });

    it('the second waits, and is claimed when the first ended', async () => {
        const store = subStore(ORG_A, ONE);
        const askerId = await asker(ORG_A);
        const first = await subtask(ORG_A, askerId);
        const second = await subtask(ORG_A, askerId);
        const claimed = await store.claim('w1', LEASE_SECONDS, CAPABLE);
        expect(claimed?.id).toBe(first);
        expect(await store.claim('w2', LEASE_SECONDS, CAPABLE)).toBeNull();
        expect((await markOf(second)).asker_slot).toBe(false);

        await store.complete(first, claimed!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        expect((await store.claim('w2', LEASE_SECONDS, CAPABLE))?.id).toBe(second);
        expect((await markOf(second)).asker_slot).toBe(true);
    });

    it('two claims at once for two subtasks of one asker: one uses the slot, the other is refused', async () => {
        const store = subStore(ORG_A, ONE);
        const askerId = await asker(ORG_A);
        await subtask(ORG_A, askerId);
        await subtask(ORG_A, askerId);
        const claims = await Promise.all([
            store.claim('w1', LEASE_SECONDS, CAPABLE),
            store.claim('w2', LEASE_SECONDS, CAPABLE),
        ]);
        expect(claims.filter((c) => c !== null)).toHaveLength(1);
        expect(await runningCount(sql`org_id = ${ORG_A} and asker_slot`)).toBe(1);
    });

    it('a person’s follow-up of a subtask is refused at the limit', async () => {
        const store = subStore(ORG_A, ONE);
        const askerId = await asker(ORG_A);
        const followUp = await subtask(ORG_A, askerId, { askedBy: null });
        expect(await store.claim('w1', LEASE_SECONDS, CAPABLE)).toBeNull();
        expect((await markOf(followUp)).asker_slot).toBe(false);
    });

    it('a subtask of an asker that is queued again is an ordinary run', async () => {
        const askerId = await asker(ORG_A, { status: 'queued', lease: 'expired' });
        await sql`update job set claim_deferred_until = now() + interval '1 hour' where id = ${askerId}`;
        const sub = await subtask(ORG_A, askerId);
        await runningUnslotted(ORG_A, REPO_Y);

        expect(await subStore(ORG_A, { org: 1 }).claim('w1', LEASE_SECONDS, CAPABLE)).toBeNull();
        expect((await markOf(sub)).asker_slot).toBe(false);
        const roomy = await subStore(ORG_A, { org: 3 }).claim('w2', LEASE_SECONDS, CAPABLE);
        expect(roomy?.id).toBe(sub);
        expect(roomy).not.toHaveProperty('askerSlotOf');
        expect(await markOf(sub)).toMatchObject({ asker_slot: false, slot: expect.any(Number) });
    });

    it('a takeover keeps the slot of its asker', async () => {
        const store = subStore(ORG_A, ONE);
        const askerId = await asker(ORG_A);
        const sub = await subtask(ORG_A, askerId, { status: 'running', lease: 'expired', marked: true });
        const claim = await store.claim('w1', LEASE_SECONDS, { ...CAPABLE, takeoverOnly: true });
        expect(claim).toMatchObject({ id: sub, askerSlotOf: askerId });
        expect((await markOf(sub)).asker_slot).toBe(true);
    });

    it('a claim whose preparation failed does not hold the slot', async () => {
        const store = subStore(ORG_A, ONE);
        const askerId = await asker(ORG_A);
        // Its source thread is not found, which fails the claim after the slot was taken: it rolls back.
        const broken = await subtask(ORG_A, askerId, { source: randomUUID() });
        const sibling = await subtask(ORG_A, askerId);

        await expect(store.claim('w1', LEASE_SECONDS, CAPABLE)).rejects.toThrow(/was not found/);
        expect((await markOf(broken)).asker_slot).toBe(false);
        expect((await store.claim('w2', LEASE_SECONDS, CAPABLE))?.id).toBe(sibling);
    });

    it('a failed read claims nothing', async () => {
        const askerId = await asker(ORG_A);
        const sub = await subtask(ORG_A, askerId);
        // The statement that reads the asker of the candidate fails, as a dropped connection would.
        const failing = failingRead(sql, /asked_by_job_id as asker/);
        await expect(
            jobStoreOf({ sql: failing, orgId: ORG_A, admission: ONE }).claim('w1', LEASE_SECONDS, CAPABLE)
        ).rejects.toThrow('read failed');
        expect(await markOf(sub)).toEqual({ asker_slot: false, slot: null });
        const [row] = await sql<
            { status: string; attempts: number }[]
        >`select status, attempts from job where id = ${sub}`;
        expect(row).toEqual({ status: 'queued', attempts: 0 });
        await expect(sql.begin((tx) => takeAskerSlot(tx, ORG_A, randomUUID()))).rejects.toThrow(/could not be read/);
        // Nothing was spent: a healthy poll claims it.
        await sql`update job set claim_deferred_until = null where id = ${sub}`;
        expect((await subStore(ORG_A, ONE).claim('w2', LEASE_SECONDS, CAPABLE))?.id).toBe(sub);
    });

    it('an expired asker is offered before its expired subtask, whatever their ages say', async () => {
        const store = subStore(ORG_A, ONE);
        const askerId = await asker(ORG_A, { lease: 'expired', createdMinutesAgo: 1 });
        const sub = await subtask(ORG_A, askerId, { status: 'running', lease: 'expired', marked: true });
        await sql`update job set created_at = now() - interval '1 hour' where id = ${sub}`;
        expect((await store.claim('w1', LEASE_SECONDS, CAPABLE))?.id).toBe(askerId);
        expect(sub).not.toBe(askerId);
    });

    it('handed back and claimed as an older board does: it counts, and nothing fails', async () => {
        const askerId = await asker(ORG_A);
        const sub = await subtask(ORG_A, askerId, { status: 'running', lease: 'live', marked: true });
        await sql`update job set status = 'queued', lease_expires_at = now() - interval '1 second' where id = ${sub}`;
        expect((await markOf(sub)).asker_slot).toBe(false);
        // An older replica claims it as an ordinary run: no column to fail on, and every replica counts it.
        await sql`update job set status = 'running', lease_expires_at = now() + interval '5 minutes' where id = ${sub}`;
        expect((await markOf(sub)).asker_slot).toBe(false);
        expect(await runningCount(sql`org_id = ${ORG_A} and not asker_slot`)).toBe(2);
    });

    describe('the full driver’s route', () => {
        const askersOf = (...ids: string[]) => ({ ...CAPABLE, askers: ids });

        it('answers only for the askers named', async () => {
            const store = subStore(ORG_A, ONE);
            const mine = await asker(ORG_A);
            const other = await asker(ORG_A, { repo: REPO_Y });
            await subtask(ORG_A, other);
            expect(await store.claim('w1', LEASE_SECONDS, askersOf(mine))).toBeNull();
            const sub = await subtask(ORG_A, mine);
            expect((await store.claim('w1', LEASE_SECONDS, askersOf(mine)))?.id).toBe(sub);
        });

        it('never hands out an ordinary run, nor its takeover', async () => {
            const store = subStore(ORG_A);
            const mine = await asker(ORG_A);
            await queued(ORG_A, REPO_X);
            await craft(ORG_A, { repo: REPO_X, status: 'running', lease: 'expired', startedMinutesAgo: 5 });
            expect(await store.claim('w1', LEASE_SECONDS, askersOf(mine))).toBeNull();
            // Nor a second subtask while the first runs.
            const first = await subtask(ORG_A, mine);
            await subtask(ORG_A, mine);
            expect((await store.claim('w1', LEASE_SECONDS, askersOf(mine)))?.id).toBe(first);
            expect(await store.claim('w2', LEASE_SECONDS, askersOf(mine))).toBeNull();
        });

        it('an expired subtask with a staged conclusion is concluded, and its asker reads the result', async () => {
            const store = subStore(ORG_A, ONE);
            const mine = await asker(ORG_A);
            const sub = await subtask(ORG_A, mine);
            const claim = await store.claim('w1', LEASE_SECONDS, askersOf(mine));
            await store.stageConclusion(
                sub,
                claim!.leaseToken,
                { status: 'succeeded', exitCode: 0, output: 'reviewed' },
                LEASE_SECONDS
            );
            await expireLease(sql, sub);

            expect(await store.claim('w1', LEASE_SECONDS, askersOf(mine))).toBeNull();
            const [row] = await sql<{ status: string; output: string | null; interruptions: { reason: string }[] }[]>`
                select status, output, interruptions from job where id = ${sub}
            `;
            expect(row).toMatchObject({ status: 'succeeded', output: 'reviewed' });
            expect(row!.interruptions.at(-1)?.reason).toBe(STAGED_COMMIT_REASON);
            // The asker reads the result through the thread's own read.
            expect(await store.get(sub)).toMatchObject({ status: 'succeeded', output: 'reviewed' });
        });

        it('an expired subtask that ran without the mark is taken over on the asker’s slot once its sibling ended', async () => {
            const store = subStore(ORG_A, ONE);
            const mine = await asker(ORG_A);
            const first = await subtask(ORG_A, mine, { status: 'running', lease: 'live', marked: true });
            // Claimed as an ordinary run by another driver, which was then lost: running, expired, no mark.
            const lost = await subtask(ORG_A, mine, { status: 'running', lease: 'expired' });
            await sql`update job set admission_slot_org = 1 where id = ${lost}`;
            // While the first holds the slot, the lost one is not offered; the poll still settles nothing it should not.
            expect(await store.claim('w1', LEASE_SECONDS, askersOf(mine))).toBeNull();
            await sql`update job set status = 'succeeded', finished_at = now() where id = ${first}`;

            const claim = await store.claim('w1', LEASE_SECONDS, askersOf(mine));
            expect(claim).toMatchObject({ id: lost, askerSlotOf: mine });
            expect(await markOf(lost)).toEqual({ asker_slot: true, slot: null });
        });

        it('an expired subtask that ran without the mark and staged its conclusion is concluded, and its asker reads it', async () => {
            const store = subStore(ORG_A);
            const mine = await asker(ORG_A);
            await subtask(ORG_A, mine, { status: 'running', lease: 'live', marked: true });
            const other = await subtask(ORG_A, mine);
            const claim = await store.claim('w1', LEASE_SECONDS, CAPABLE);
            expect(claim?.id).toBe(other);
            expect((await markOf(other)).asker_slot).toBe(false);
            await store.stageConclusion(
                other,
                claim!.leaseToken,
                { status: 'succeeded', exitCode: 0, output: 'reviewed' },
                LEASE_SECONDS
            );
            await expireLease(sql, other);

            expect(await store.claim('w2', LEASE_SECONDS, askersOf(mine))).toBeNull();
            expect(await store.get(other)).toMatchObject({ status: 'succeeded', output: 'reviewed' });
        });

        it('an expired subtask with nothing left to spend ends, and its sibling starts', async () => {
            const store = subStore(ORG_A, ONE);
            const mine = await asker(ORG_A);
            const first = await subtask(ORG_A, mine);
            const sibling = await subtask(ORG_A, mine);
            await store.claim('w1', LEASE_SECONDS, askersOf(mine));
            await sql`update job set max_attempts = 1 where id = ${first}`;
            await spendInterruptionBudget(sql, first);
            await expireLease(sql, first);

            expect((await store.claim('w2', LEASE_SECONDS, askersOf(mine)))?.id).toBe(sibling);
            const [row] = await sql<{ status: string }[]>`select status from job where id = ${first}`;
            expect(row!.status).toBe('dead');
        });
    });
});
