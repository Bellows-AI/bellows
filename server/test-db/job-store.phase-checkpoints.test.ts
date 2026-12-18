import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { SHA_A, SHA_B, SHA_C, readersAnswering, recordStart, unwrap as unwrapRef } from './replay-fixtures.js';
import { OrgInactiveError } from '../src/db/org-status.js';
import { bindingsOf, requirementsOf } from '../src/db/connection-bindings.js';
import { createWorkflowStore } from '../src/db/workflows/workflow-store.js';
import { oauthConnection } from './fixtures-connections.js';
import { craftJob, expireLease } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { replayMethods } from '../src/db/jobs/job-store-replays.js';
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
        replayMethods,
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

/** The thread root's replay start revision rides on every claim of the thread; an ordinary task has none. */
describe.skipIf(!enabled)('the replay start revision on the claim', () => {
    const START = '1111111111111111111111111111111111111111';

    it('carries the root replay start revision on the claim', async () => {
        const created = unwrapRef(await store.create('do the thing', null, { repo: null, executor: null }));
        await sql`
            update job set is_replay = true, replay_start_revision = ${START}, replay_start_exact = true
            where org_id = ${ORG} and id = ${created.id}
        `;

        const claim = await store.claim(WORKER, LEASE_SECONDS);

        expect(claim?.id).toBe(created.id);
        expect(claim?.replayStartRevision).toBe(START);
    });

    it('omits the replay start revision from an ordinary claim', async () => {
        const claim = await claimed();

        expect(claim).not.toHaveProperty('replayStartRevision');
    });
});

describe.skipIf(!enabled)('replay row', () => {
    /** One root row by direct insert; `extra` adds columns the replay shape needs. */
    const rootRow = async (flags: { isReplay?: boolean; of?: string } = {}): Promise<string> => {
        const id = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, created_by, execution_user_id, is_replay,
                             replay_of, replay_start_revision, replay_start_exact)
            values (${REPLAY_ORG}, ${id}, 'work', ${id}, ${ALICE.id}, ${ALICE.id}, ${flags.isReplay ?? false},
                    ${flags.of ?? null}, ${flags.isReplay ? SHA_A : null}, ${flags.isReplay ? true : null})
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
        const replayRow = await rootRow({ isReplay: true, of: source });
        await sql`delete from job where org_id = ${REPLAY_ORG} and id = ${source}`;
        const [r] = await sql`
            select is_replay, replay_of, replay_start_revision from job where org_id = ${REPLAY_ORG} and id = ${replayRow}
        `;
        expect(r).toEqual({ is_replay: true, replay_of: null, replay_start_revision: SHA_A });
    });

    it('rows added to a replay thread are replays, rows of an ordinary thread are not', async () => {
        const replayRoot = await rootRow({ isReplay: true });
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

describe.skipIf(!enabled)('replays', () => {
    const replayStore = () => jobStoreOf({ sql, orgId: REPLAY_ORG });

    /** A source root created as ALICE with every copied input set; `recorded` false leaves its start unrecorded. */
    const sourceRoot = async (overrides: Record<string, unknown> = {}, recorded = true, orgId = REPLAY_ORG) => {
        const on = jobStoreOf({ sql, orgId });
        const source = unwrapRef(
            await on.create('fix it', ALICE.id, {
                repo: 'acme/web',
                executor: 'fast',
                executorScope: 'org',
                agentModel: 'model-a',
                skills: ['repo-only-skill'],
                baseBranch: 'release',
                ...overrides,
            })
        );
        if (recorded) await recordStart(sql, orgId, source.id, SHA_A);
        return source;
    };

    const created = async (
        source: string,
        requester = BOB.id,
        overrides = {},
        readers = readersAnswering(null, null)
    ) => {
        const result = await replayStore().createReplay({ source, requesterId: requester, overrides }, readers);
        if (result.result !== 'created') throw new Error(`not created: ${JSON.stringify(result)}`);
        return result;
    };

    const rowOf = async (id: string) => {
        const [row] = await sql<Record<string, unknown>[]>`
            select status, root_job_id = id as own_root, command, repo, executor, executor_scope, agent_model, skills,
                   base_branch, mode, is_replay, replay_of, replay_overrides, replay_start_revision,
                   replay_start_exact, created_by, execution_user_id, workflow_id, workflow_name, workflow_node,
                   workflow_snapshot, workflow_params
            from job where org_id = ${REPLAY_ORG} and id = ${id}
        `;
        return row!;
    };

    const replayCountOf = async (source: string) =>
        (
            await sql<{ n: number }[]>`
                select count(*)::int as n from job where org_id = ${REPLAY_ORG} and replay_of = ${source}
            `
        )[0]!.n;

    it('creates a queued root of its own thread copying the source root turn', async () => {
        const source = await sourceRoot();
        const result = await created(source.id);
        expect(result.startExact).toBe(true);
        expect(await rowOf(result.id)).toMatchObject({
            status: 'queued',
            own_root: true,
            command: 'fix it',
            repo: 'acme/web',
            executor: 'fast',
            executor_scope: 'org',
            agent_model: 'model-a',
            skills: ['repo-only-skill'],
            base_branch: 'release',
            mode: 'objective',
            is_replay: true,
            replay_of: source.id,
            replay_overrides: {},
            replay_start_revision: SHA_A,
            replay_start_exact: true,
        });
    });

    it('copies the source root frozen gate_fix_rounds instead of recomputing it from the requester profile', async () => {
        const source = await sourceRoot();
        await sql`update job set gate_fix_rounds = 7 where org_id = ${REPLAY_ORG} and id = ${source.id}`;
        const result = await created(source.id);
        const [row] = await sql<{ gate_fix_rounds: number }[]>`
            select gate_fix_rounds from job where org_id = ${REPLAY_ORG} and id = ${result.id}
        `;
        expect(row!.gate_fix_rounds).toBe(7);
    });

    it('applies the overrides over the copied values', async () => {
        const source = await sourceRoot();
        const overrides = { prompt: 'do it differently', model: 'model-b', skills: ['other-skill'], executor: 'slow' };
        const result = await created(source.id, BOB.id, overrides);
        expect(await rowOf(result.id)).toMatchObject({
            command: 'do it differently',
            agent_model: 'model-b',
            skills: ['other-skill'],
            executor: 'slow',
            executor_scope: 'user',
            replay_overrides: overrides,
        });
    });

    it('runs as the requester, not the source execution user', async () => {
        const source = await sourceRoot();
        const result = await created(source.id);
        expect(await rowOf(result.id)).toMatchObject({ created_by: BOB.id, execution_user_id: BOB.id });
    });

    it('binds no connection and records no requirement', async () => {
        await oauthConnection(sql, REPLAY_ORG, BOB.id);
        const ordinary = unwrapRef(await replayStore().create('x', BOB.id, { repo: null, executor: null }));
        expect(await bindingsOf(sql, REPLAY_ORG, ordinary.id)).toHaveLength(1);
        const source = await sourceRoot();
        const result = await created(source.id);
        expect(await bindingsOf(sql, REPLAY_ORG, result.id)).toEqual([]);
        expect(await requirementsOf(sql, REPLAY_ORG, result.id)).toEqual([]);
    });

    it('copies the frozen graph of a workflow source', async () => {
        const definition = {
            entry: 'a',
            params: [],
            nodes: [{ name: 'a', kind: 'agent', session: 'resume', publish: true, prompt: 'run a' }],
            edges: [],
        } as never;
        const workflow = await createWorkflowStore({ sql, orgId: REPLAY_ORG }).create({
            name: 'walk',
            scope: { kind: 'org' },
            definition,
            createdBy: null,
        });
        expect(workflow).toHaveProperty('id');
        const id = (workflow as { id: string }).id;
        const source = await sourceRoot({
            workflow: { id, name: 'walk', node: 'a', snapshot: definition, params: {} },
        });
        const result = await created(source.id);
        const [copy, original] = [await rowOf(result.id), await rowOf(source.id)];
        expect(copy).toMatchObject({ mode: 'workflow', workflow_id: id, workflow_name: 'walk', workflow_node: 'a' });
        expect(copy.workflow_snapshot).toEqual(original.workflow_snapshot);
        expect(copy.workflow_params).toEqual(original.workflow_params);
    });

    it('refuses a suspended cloud organization and writes no row', async () => {
        const source = await sourceRoot({}, true, SUSPENDED);
        await sql`update organization set status = 'suspended' where id = ${SUSPENDED}`;
        const cloud = jobStoreOf({ sql, orgId: SUSPENDED, deploymentMode: 'cloud' });
        await expect(
            cloud.createReplay({ source: source.id, requesterId: BOB.id, overrides: {} }, readersAnswering(null, null))
        ).rejects.toBeInstanceOf(OrgInactiveError);
        const [row] = await sql<{ n: number }[]>`
            select count(*)::int as n from job where org_id = ${SUSPENDED} and is_replay
        `;
        expect(row!.n).toBe(0);
    });

    it('answers missing for an unknown source', async () => {
        expect(
            await replayStore().createReplay(
                { source: randomUUID(), requesterId: BOB.id, overrides: {} },
                readersAnswering(null, null)
            )
        ).toEqual({ result: 'missing' });
    });

    const refusedInvalid = async (source: string) => {
        expect(
            await replayStore().createReplay(
                { source, requesterId: BOB.id, overrides: {} },
                readersAnswering(null, null)
            )
        ).toEqual({ result: 'refused', code: 'REPLAY_SOURCE_INVALID' });
        expect(await replayCountOf(source)).toBe(0);
    };

    it('refuses a replay as the source', async () => {
        const replayRow = await created((await sourceRoot()).id);
        await refusedInvalid(replayRow.id);
    });

    it('refuses a reviewer row as the source', async () => {
        const reviewed = await sourceRoot();
        const id = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, created_by, execution_user_id, review_of, review_key,
                             review_profile, review_spec, review_revision, review_ref)
            values (${REPLAY_ORG}, ${id}, 'work', ${id}, ${ALICE.id}, ${ALICE.id}, ${reviewed.id}, 'k', 'security',
                    '{}'::jsonb, 'rev', 'refs/x')
        `;
        await refusedInvalid(id);
    });

    it('refuses a non-root row as the source', async () => {
        const on = replayStore();
        const root = await sourceRoot();
        const claim = (await on.claim(WORKER, LEASE_SECONDS))!;
        expect(claim.id).toBe(root.id);
        await on.complete(claim.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        const followUp = unwrapRef(await on.createFollowUp(root.id, 'again', ALICE.id));
        await refusedInvalid(followUp.id);
    });

    it('refuses a batch task root as the source', async () => {
        const source = await sourceRoot();
        const [batch] = await sql<{ id: string }[]>`
            insert into batch (org_id, plan_version, title, policy, concurrency)
            values (${REPLAY_ORG}, 1, 'b', 'human', 1) returning id
        `;
        const batchId = batch!.id;
        await sql`
            insert into batch_stage (org_id, batch_id, key, position, policy)
            values (${REPLAY_ORG}, ${batchId}, 's', 0, 'human')
        `;
        await sql`
            insert into batch_task (org_id, batch_id, key, stage_key, position, objective, acceptance, verification)
            values (${REPLAY_ORG}, ${batchId}, 'k', 's', 0, 'o', 'a', 'v')
        `;
        await sql`
            update batch_task set root_job_id = ${source.id} where org_id = ${REPLAY_ORG} and batch_id = ${batchId}
        `;
        await refusedInvalid(source.id);
    });

    it('starts from the recorded revision, exact, without reading anything', async () => {
        const source = await sourceRoot();
        const readers = readersAnswering(SHA_B, SHA_C);
        const result = await created(source.id, BOB.id, {}, readers);
        expect(await rowOf(result.id)).toMatchObject({ replay_start_revision: SHA_A, replay_start_exact: true });
        expect(readers.checkpointBase).not.toHaveBeenCalled();
        expect(readers.prMergeBase).not.toHaveBeenCalled();
    });

    it('falls back to the checkpoint base, approximate', async () => {
        const source = await sourceRoot({}, false);
        const readers = readersAnswering(SHA_B, null);
        const result = await created(source.id, BOB.id, {}, readers);
        expect(await rowOf(result.id)).toMatchObject({ replay_start_revision: SHA_B, replay_start_exact: false });
        expect(readers.checkpointBase).toHaveBeenCalledWith(source.id);
    });

    it('falls back to the PR merge-base, approximate', async () => {
        const source = await sourceRoot({}, false);
        await sql`
            insert into job_pr (org_id, root_job_id, repo, pr_number, pr_url, head_branch, base_branch)
            values (${REPLAY_ORG}, ${source.id}, 'acme/web', 7, 'https://github.com/acme/web/pull/7', 'factory/x', 'main')
        `;
        const readers = readersAnswering(null, SHA_C);
        const result = await created(source.id, BOB.id, {}, readers);
        expect(await rowOf(result.id)).toMatchObject({ replay_start_revision: SHA_C, replay_start_exact: false });
        expect(readers.prMergeBase).toHaveBeenCalledWith({ repo: 'acme/web', number: 7 });
    });

    it('refuses when no start commit is derivable', async () => {
        const source = await sourceRoot({}, false);
        expect(
            await replayStore().createReplay(
                { source: source.id, requesterId: BOB.id, overrides: {} },
                readersAnswering(null, null)
            )
        ).toEqual({ result: 'refused', code: 'REPLAY_SOURCE_UNAVAILABLE' });
        expect(await replayCountOf(source.id)).toBe(0);
    });

    it('lets a failing reader reject instead of refusing', async () => {
        const source = await sourceRoot({}, false);
        const readers = readersAnswering(null, null);
        readers.checkpointBase.mockRejectedValue(new Error('object store down'));
        await expect(
            replayStore().createReplay({ source: source.id, requesterId: BOB.id, overrides: {} }, readers)
        ).rejects.toThrow('object store down');
        expect(await replayCountOf(source.id)).toBe(0);
    });

    it('rejects a malformed reader answer instead of refusing', async () => {
        const source = await sourceRoot({}, false);
        await expect(
            replayStore().createReplay(
                { source: source.id, requesterId: BOB.id, overrides: {} },
                readersAnswering('not-a-sha', null)
            )
        ).rejects.toThrow('replay start reader answered a malformed revision');
        expect(await replayCountOf(source.id)).toBe(0);
    });
});
