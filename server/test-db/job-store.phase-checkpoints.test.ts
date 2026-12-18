import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { SHA_A, unwrap as unwrapRef } from './replay-fixtures.js';
import { craftJob, expireLease } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { phaseCheckpointMethods } from '../src/db/jobs/job-store-phase-checkpoints.js';
import { startRevisionMethods } from '../src/db/jobs/job-store-start-revision.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        claimMethods,
        phaseCheckpointMethods,
        startRevisionMethods,
        threadActionMethods,
        titleMethods,
        workerMethods
    );
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * Issue #829 (G6): the post-run phases of an attempt — gates, post-run helpers, publish — leave a
 * phase checkpoint on the board under the attempt's lease, so the driver that adopts or takes over
 * the run resumes after the last phase that finished instead of re-running every one.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER_ORG = testOrg();
const WORKER = 'driver-1';
const LEASE_SECONDS = 300;
const REPLAY_ORG = testOrg();
const SUSPENDED = testOrg();
const ALICE = testUser('replay-alice');
const BOB = testUser('replay-bob');
const db = useTestDb({ max: 8, orgs: [ORG, OTHER_ORG, REPLAY_ORG, SUSPENDED], users: [ALICE, BOB] });

let sql: Sql;
let store: JobSlices;
let other: JobSlices;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
    other = jobStoreOf({ sql, orgId: OTHER_ORG });
});

async function claimed(on: JobSlices = store): Promise<Claim> {
    const job = await on.create('do the thing', null, { repo: null, executor: null });
    if (typeof job === 'string') throw new Error(job);
    const c = await on.claim(WORKER, LEASE_SECONDS);
    if (!c) throw new Error('nothing was claimable');
    return c;
}

const phasesOf = async (id: string): Promise<string[]> =>
    (await sql<{ phase: string }[]>`select phase from job_phase_checkpoint where job_id = ${id} order by phase`).map(
        (r) => r.phase
    );

describe.skipIf(!enabled)('phase checkpoints', () => {
    it('round-trips a checkpoint under the lease', async () => {
        const c = await claimed();
        const result = { verdict: 'passed', output: 'ok' };
        expect(
            await store.writePhaseCheckpoint(c.id, c.leaseToken, {
                runClaimSeq: c.claimSeq,
                phase: 'gates',
                tree: 'h:2',
                result,
            })
        ).toEqual({ result: 'ok' });
        expect(await store.readPhaseCheckpoints(c.id, c.leaseToken, c.claimSeq)).toEqual({
            result: 'ok',
            checkpoints: [{ phase: 'gates', claimSeq: c.claimSeq, tree: 'h:2', result }],
        });
    });

    it('stores a null tree', async () => {
        const c = await claimed();
        await store.writePhaseCheckpoint(c.id, c.leaseToken, {
            runClaimSeq: c.claimSeq,
            phase: 'post',
            tree: null,
            result: null,
        });
        expect(await store.readPhaseCheckpoints(c.id, c.leaseToken, c.claimSeq)).toEqual({
            result: 'ok',
            checkpoints: [{ phase: 'post', claimSeq: c.claimSeq, tree: null, result: null }],
        });
    });

    it('refuses a stale lease token and stores nothing', async () => {
        const c = await claimed();
        expect(
            await store.writePhaseCheckpoint(c.id, randomUUID(), {
                runClaimSeq: c.claimSeq,
                phase: 'gates',
                tree: 'h:2',
                result: {},
            })
        ).toEqual({ result: 'lost' });
        expect(await phasesOf(c.id)).toEqual([]);
    });

    it('answers missing for an unknown job', async () => {
        expect(
            await store.writePhaseCheckpoint(randomUUID(), randomUUID(), {
                runClaimSeq: 1,
                phase: 'gates',
                tree: null,
                result: {},
            })
        ).toEqual({ result: 'missing' });
        expect(await store.readPhaseCheckpoints(randomUUID(), randomUUID(), 1)).toEqual({ result: 'missing' });
    });

    it('rewriting an earlier phase replaces it and drops the later phases of the same run', async () => {
        const c = await claimed();
        const write = (phase: 'gates' | 'post' | 'publish', result: unknown) =>
            store.writePhaseCheckpoint(c.id, c.leaseToken, { runClaimSeq: c.claimSeq, phase, tree: 'h:2', result });
        await write('gates', { n: 1 });
        await write('post', { n: 1 });
        await write('publish', { n: 1 });
        await write('gates', { n: 2 });
        expect(await store.readPhaseCheckpoints(c.id, c.leaseToken, c.claimSeq)).toEqual({
            result: 'ok',
            checkpoints: [{ phase: 'gates', claimSeq: c.claimSeq, tree: 'h:2', result: { n: 2 } }],
        });
    });

    it('keeps the setup checkpoint when a later phase is written, and reads it first (issue #917)', async () => {
        const c = await claimed();
        const write = (phase: 'setup' | 'gates', result: unknown) =>
            store.writePhaseCheckpoint(c.id, c.leaseToken, { runClaimSeq: c.claimSeq, phase, tree: null, result });
        const failure = { exitCode: 7, output: 'npm ERR!' };
        await write('gates', { n: 1 });
        await write('setup', { failure });
        await write('gates', { n: 2 });
        expect(await store.readPhaseCheckpoints(c.id, c.leaseToken, c.claimSeq)).toMatchObject({
            result: 'ok',
            checkpoints: [{ phase: 'setup', result: { failure } }, { phase: 'gates' }],
        });
    });

    it('keeps the checkpoints of another run of the same job', async () => {
        const c = await claimed();
        await sql`update job set claim_seq = claim_seq + 1 where id = ${c.id}`;
        const earlier = c.claimSeq;
        const later = c.claimSeq + 1;
        await store.writePhaseCheckpoint(c.id, c.leaseToken, {
            runClaimSeq: earlier,
            phase: 'publish',
            tree: null,
            result: { ok: true },
        });
        await store.writePhaseCheckpoint(c.id, c.leaseToken, {
            runClaimSeq: later,
            phase: 'gates',
            tree: 'h:3',
            result: {},
        });
        const read = await store.readPhaseCheckpoints(c.id, c.leaseToken, earlier);
        expect(read).toMatchObject({ result: 'ok', checkpoints: [{ phase: 'publish' }] });
    });

    it('refuses to read under a stale token', async () => {
        const c = await claimed();
        expect(await store.readPhaseCheckpoints(c.id, randomUUID(), c.claimSeq)).toEqual({ result: 'lost' });
    });

    it('refuses a run claim sequence above the claim or below one', async () => {
        const c = await claimed();
        for (const runClaimSeq of [c.claimSeq + 1, 0]) {
            expect(
                await store.writePhaseCheckpoint(c.id, c.leaseToken, {
                    runClaimSeq,
                    phase: 'gates',
                    tree: null,
                    result: {},
                })
            ).toEqual({ result: 'conflict' });
        }
        expect(await phasesOf(c.id)).toEqual([]);
    });

    it('refuses a lapsed-and-retaken lease: the old token is lost', async () => {
        const c = await claimed();
        await expireLease(sql, c.id);
        const next = await store.claim(WORKER, LEASE_SECONDS);
        expect(next?.id).toBe(c.id);
        expect(
            await store.writePhaseCheckpoint(c.id, c.leaseToken, {
                runClaimSeq: c.claimSeq,
                phase: 'gates',
                tree: null,
                result: {},
            })
        ).toEqual({ result: 'lost' });
    });

    it('is removed with its job', async () => {
        const c = await claimed();
        await store.writePhaseCheckpoint(c.id, c.leaseToken, {
            runClaimSeq: c.claimSeq,
            phase: 'gates',
            tree: null,
            result: {},
        });
        await sql`delete from job where id = ${c.id}`;
        expect(await phasesOf(c.id)).toEqual([]);
    });

    it('reads nothing across organizations', async () => {
        const c = await claimed();
        await store.writePhaseCheckpoint(c.id, c.leaseToken, {
            runClaimSeq: c.claimSeq,
            phase: 'gates',
            tree: null,
            result: {},
        });
        expect(await other.readPhaseCheckpoints(c.id, c.leaseToken, c.claimSeq)).toEqual({ result: 'missing' });
    });
});

/** A thread root records the commit its first starting claim began from, once; no other row does. */
const HEAD = 'a1'.repeat(20);
const BASE = 'b2'.repeat(20);
/** A running row under a live lease, written straight to the table: the suite pins one slice, not the claim path. */
async function running(root?: string): Promise<{ id: string; leaseToken: string }> {
    const id = await craftJob(
        { sql, org: ORG, author: '' },
        { status: 'running', lease: 'live', author: null, ...(root ? { root } : {}) }
    );
    const leaseToken = randomUUID();
    await sql`update job set lease_token = ${leaseToken}, claimed_by = ${WORKER} where id = ${id}`;
    return { id, leaseToken };
}

const revisionsOf = async (id: string) => {
    const [row] = await sql<{ start_revision: string | null; base_revision: string | null }[]>`
        select start_revision, base_revision from job where id = ${id}
    `;
    return row!;
};

describe.skipIf(!enabled)('the start commit on the root row', () => {
    it('records the start commit and base on the root under its lease', async () => {
        const root = await running();
        expect(await store.recordStartRevision(root.id, root.leaseToken, { head: HEAD, base: BASE })).toEqual({
            result: 'ok',
        });
        expect(await revisionsOf(root.id)).toEqual({ start_revision: HEAD, base_revision: BASE });
    });

    it('keeps the first recording: a second write changes nothing', async () => {
        const root = await running();
        await store.recordStartRevision(root.id, root.leaseToken, { head: HEAD, base: BASE });
        expect(await store.recordStartRevision(root.id, root.leaseToken, { head: BASE, base: HEAD })).toEqual({
            result: 'kept',
        });
        expect(await revisionsOf(root.id)).toEqual({ start_revision: HEAD, base_revision: BASE });
    });

    it('leaves a follow-up row untouched', async () => {
        // A claimed row whose thread root is another row: the non-root shape a follow-up turn has.
        const { id: rootId } = await running();
        const followUp = await running(rootId);
        expect(await store.recordStartRevision(followUp.id, followUp.leaseToken, { head: HEAD, base: BASE })).toEqual({
            result: 'kept',
        });
        expect(await revisionsOf(followUp.id)).toEqual({ start_revision: null, base_revision: null });
    });

    it('refuses a wrong lease and an unknown job, writing nothing', async () => {
        const root = await running();
        expect(await store.recordStartRevision(root.id, randomUUID(), { head: HEAD, base: BASE })).toEqual({
            result: 'lost',
        });
        expect(await revisionsOf(root.id)).toEqual({ start_revision: null, base_revision: null });
        expect(await store.recordStartRevision(randomUUID(), randomUUID(), { head: HEAD, base: BASE })).toEqual({
            result: 'missing',
        });
    });
});

describe.skipIf(!enabled)('replay row', () => {
    /** One root row by direct insert; `extra` adds columns the replay shape needs. */
    const rootRow = async (flags: { replay?: boolean; of?: string } = {}): Promise<string> => {
        const id = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, created_by, execution_user_id, is_replay,
                             replay_of, replay_start_revision, replay_start_exact)
            values (${REPLAY_ORG}, ${id}, 'work', ${id}, ${ALICE.id}, ${ALICE.id}, ${flags.replay ?? false},
                    ${flags.of ?? null}, ${flags.replay ? SHA_A : null}, ${flags.replay ? true : null})
        `;
        return id;
    };

    const memberRow = async (root: string): Promise<string> => {
        const id = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, parent_job_id, created_by, execution_user_id)
            values (${REPLAY_ORG}, ${id}, 'work', ${root}, ${root}, ${ALICE.id}, ${ALICE.id})
        `;
        return id;
    };

    it('defaults an ordinary row to not a replay', async () => {
        const row = unwrapRef(
            await jobStoreOf({ sql, orgId: REPLAY_ORG }).create('work', ALICE.id, { repo: null, executor: null })
        );
        const [r] = await sql`
            select is_replay, replay_of, replay_overrides, replay_start_revision, replay_start_exact
            from job where org_id = ${REPLAY_ORG} and id = ${row.id}
        `;
        expect(r).toEqual({
            is_replay: false,
            replay_of: null,
            replay_overrides: {},
            replay_start_revision: null,
            replay_start_exact: null,
        });
    });

    it('refuses a replay_of on a row that is not a replay', async () => {
        const a = await rootRow();
        const b = await rootRow();
        await expect(sql`update job set replay_of = ${a} where org_id = ${REPLAY_ORG} and id = ${b}`).rejects.toThrow(
            /job_replay_ck/
        );
    });

    it('keeps is_replay and nulls replay_of when the source is deleted', async () => {
        const source = await rootRow();
        const replay = await rootRow({ replay: true, of: source });
        await sql`delete from job where org_id = ${REPLAY_ORG} and id = ${source}`;
        const [r] = await sql`
            select is_replay, replay_of, replay_start_revision from job where org_id = ${REPLAY_ORG} and id = ${replay}
        `;
        expect(r).toEqual({ is_replay: true, replay_of: null, replay_start_revision: SHA_A });
    });

    it('rows added to a replay thread are replays, rows of an ordinary thread are not', async () => {
        const replayRoot = await rootRow({ replay: true });
        const ordinaryRoot = await rootRow();
        const replayMember = await memberRow(replayRoot);
        const ordinaryMember = await memberRow(ordinaryRoot);
        const rows = await sql<{ id: string; is_replay: boolean }[]>`
            select id, is_replay from job where org_id = ${REPLAY_ORG} and id in ${sql([replayMember, ordinaryMember])}
        `;
        const flag = (id: string) => rows.find((r) => r.id === id)?.is_replay;
        expect(flag(replayMember)).toBe(true);
        expect(flag(ordinaryMember)).toBe(false);
    });
});
