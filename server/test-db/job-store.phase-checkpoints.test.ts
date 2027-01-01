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
import { type CraftShape, craftJob, expireLease } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFilesystemStore } from '../src/artifacts/fs-store.js';
import type { ObjectStore } from '../src/artifacts/object-store.js';
import { ARTIFACT_CAUSE, createArtifactStore } from '../src/db/artifact-store.js';
import { createCommerceStore } from '../src/db/commerce-store.js';
import { insertAdminActionEvent } from '../src/db/jobs/job-store-admin-event.js';
import { applyMergeClosureIfMerged, mergeMethods } from '../src/db/jobs/job-store-merge.js';
import { questionMethods } from '../src/db/jobs/job-store-questions.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { storageUsed, tokensUsed } from '../src/db/plan-allowances.js';
import { PlanLimitError, type PlanLimits } from '../src/db/plan-limits.js';
import { claimDue } from '../src/db/pr-follow-store.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { readGlobalReconciliation, readUsageFacts } from '../src/db/usage-facts.js';
import type { MetricRow } from '../src/telemetry/otlp.js';
import { createPostgresTelemetryClient } from '../src/telemetry/postgres-client.js';
import { createPostgresStore } from '../src/telemetry/store.js';
import { PR_REPO, recordPr } from './pr-fixtures.js';
import { createWorld } from './usage-world.js';
import { type CreateJobStoreDeps, createJobStoreContext } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { replayMethods } from '../src/db/jobs/job-store-replays.js';
import { replayReadMethods } from '../src/db/jobs/job-store-replay-reads.js';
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
        replayReadMethods,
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
const MEMBER = testUser('replay-isolation-member');
const ADMIN = testUser('replay-isolation-admin');
const db = useTestDb({ max: 8, orgs: [ORG, OTHER_ORG, REPLAY_ORG, SUSPENDED], users: [ALICE, BOB, MEMBER, ADMIN] });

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

describe.skipIf(!enabled)('the run environment on the root row', () => {
    const IMAGE = 'sha256:img1';
    const CONFIG = '{"gates":null,"services":[]}';

    it('records the image id and gate configuration on the root under its lease', async () => {
        const root = await running();
        expect(
            await store.session(root.id, root.leaseToken, null, {
                environment: { imageId: IMAGE, gateConfig: CONFIG },
            })
        ).toBe('ok');
        expect(await store.getRunEnvironment(root.id)).toEqual({ imageId: IMAGE, gateConfig: CONFIG });
    });

    it('keeps a recorded image id when a later report has none', async () => {
        const root = await running();
        await store.session(root.id, root.leaseToken, null, { environment: { imageId: IMAGE, gateConfig: null } });
        await store.session(root.id, root.leaseToken, null, { environment: { imageId: null, gateConfig: 'g2' } });
        expect(await store.getRunEnvironment(root.id)).toEqual({ imageId: IMAGE, gateConfig: 'g2' });
    });

    it('records nothing for a follow-up, a stale lease or an unknown job', async () => {
        const { id: rootId } = await running();
        const followUp = await running(rootId);
        const environment = { imageId: IMAGE, gateConfig: CONFIG };
        await store.session(followUp.id, followUp.leaseToken, null, { environment });
        expect(await store.getRunEnvironment(followUp.id)).toEqual({ imageId: null, gateConfig: null });

        const root = await running();
        expect(await store.session(root.id, randomUUID(), null, { environment })).toBe('lost');
        expect(await store.getRunEnvironment(root.id)).toEqual({ imageId: null, gateConfig: null });
        expect(await store.session(randomUUID(), randomUUID(), null, { environment })).toBe('missing');
    });

    it('an environment report with no session keeps the session pointer', async () => {
        const root = await running();
        await sql`update job set session_id = 'ses-1' where id = ${root.id}`;
        const environment = { imageId: IMAGE, gateConfig: null };
        await store.session(root.id, root.leaseToken, null, { environment });
        const sessionOf = async () =>
            (await sql<{ session_id: string | null }[]>`select session_id from job where id = ${root.id}`)[0]
                ?.session_id;
        expect(await sessionOf()).toBe('ses-1');
        expect((await store.getRunEnvironment(root.id)).imageId).toBe(IMAGE);
        await store.session(root.id, root.leaseToken, null);
        expect(await sessionOf()).toBeNull();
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

/** The thread root's recorded start commit rides on every claim of the thread, a follow-up's included. */
describe.skipIf(!enabled)('the thread start commit on the claim', () => {
    const settle = async (rootStart: string | null) => {
        const created = unwrapRef(await store.create('do the thing', ALICE.id, { repo: null, executor: null }));
        const root = (await store.claim(WORKER, LEASE_SECONDS))!;
        expect(root.id).toBe(created.id);
        if (rootStart) await sql`update job set start_revision = ${rootStart} where id = ${root.id}`;
        await store.complete(root.id, root.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        const followUp = unwrapRef(await store.createFollowUp(root.id, 'again', ALICE.id));
        const claim = await store.claim(WORKER, LEASE_SECONDS);
        expect(claim?.id).toBe(followUp.id);
        return claim;
    };

    it('a claim carries the thread root start commit', async () => {
        const claim = await settle(HEAD);

        expect(claim?.startRevision).toBe(HEAD);
    });

    it('a root with no recorded start gives a claim with no startRevision key', async () => {
        const claim = await settle(null);

        expect(claim).not.toHaveProperty('startRevision');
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

    it('copies the subagent whose instructions the copied command holds', async () => {
        const subagent = {
            name: 'reviewer',
            source: 'repo',
            path: '.opencode/agents/reviewer.md',
            revision: 'c1',
            description: null,
            model: null,
        };
        const source = await sourceRoot({ subagent });
        const subagentOf = async (id: string) => {
            const [row] = await sql`select subagent from job where org_id = ${REPLAY_ORG} and id = ${id}`;
            return row!.subagent;
        };
        expect(await subagentOf((await created(source.id)).id)).toEqual(subagent);
        // Another prompt replaces the command, and the instructions with it.
        const replaced = await created(source.id, BOB.id, { prompt: 'do it differently' });
        expect(await subagentOf(replaced.id)).toBeNull();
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

    it('refuses a subtask as the source: its files are not kept as its first run saw them (204)', async () => {
        const source = await sourceRoot();
        const id = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, created_by, execution_user_id, repo, start_revision,
                             source_root_job_id)
            values (${REPLAY_ORG}, ${id}, 'review', ${id}, ${ALICE.id}, ${ALICE.id}, 'acme/web', ${SHA_A}, ${source.id})
        `;
        expect(
            await replayStore().createReplay(
                { source: id, requesterId: BOB.id, overrides: {} },
                readersAnswering(null, null)
            )
        ).toEqual({ result: 'refused', code: 'REPLAY_SOURCE_SUBTASK' });
        expect(await replayCountOf(id)).toBe(0);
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

/**
 * Replays are invisible to what an organization measures, owes and is told (docs/commerce.md, docs/metrics.md,
 * docs/notifications.md): every stats, list, allowance, billing and notification read leaves a replay out.
 */
const isolationStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        claimMethods,
        mergeMethods,
        questionMethods,
        readMethods,
        replayMethods,
        titleMethods,
        workerMethods
    );

const storeOf = (planDefaults: PlanLimits = {}) => isolationStoreOf({ sql, orgId: ORG, planDefaults });

/** A queued job of `ORG` through the real create path. */
const queuedJob = async (planDefaults: PlanLimits = {}): Promise<string> => {
    const ref = await storeOf(planDefaults).create('work', null, { repo: null, executor: null });
    return unwrapRef(ref).id;
};

/** Marks a job of `ORG` a replay, the flag a created replay carries. */
const markReplay = (id: string) => sql`update job set is_replay = true where org_id = ${ORG} and id = ${id}`;

/** A row written straight to the table, marked a replay when asked. */
const crafted = async (shape: CraftShape, isReplay: boolean): Promise<string> => {
    const id = await craftJob({ sql, org: ORG, author: MEMBER.id }, shape);
    if (isReplay) await markReplay(id);
    return id;
};

/** A closed claim row of `ORG` written straight to the table. */
const closedClaim = (jobId: string, isReplay: boolean) => sql`
    insert into job_execution (org_id, job_id, claim_seq, root_job_id, launch, origin, created_at, ended_at, is_replay)
    values (${ORG}, ${jobId}, 1, ${jobId}, 'observed', 'claim', '2026-08-01T00:00:00Z', '2026-08-01T00:07:00Z', ${isReplay})
`;

const pushPlan = (limits: { tokens?: number; storageBytes?: number; queued?: number; wallSeconds?: number }) => sql`
    insert into org_plan (org_id, plan, version, max_tokens, max_storage_bytes, max_queued, max_wall_seconds)
    values (${ORG}, 'pro', 1, ${limits.tokens ?? null}, ${limits.storageBytes ?? null},
            ${limits.queued ?? null}, ${limits.wallSeconds ?? null})
`;

const tokenRow = (session: string, value: number): MetricRow => ({
    agent: 'claude-code',
    metric: 'claude_code.token.usage',
    field: 'tokens_input',
    sessionId: session,
    value,
    temporality: 'delta',
    startTime: null,
    time: new Date().toISOString(),
    attrs: { type: 'input', series: randomUUID() },
});

const report = (rows: MetricRow[], attempt: string | null = null) =>
    createPostgresStore({ sql }).insertMetrics(rows, ORG, attempt);

describe.skipIf(!enabled)('replay isolation', () => {
    let objects: ObjectStore;
    beforeAll(async () => {
        objects = createFilesystemStore(await mkdtemp(join(tmpdir(), 'replay-isolation-')));
    });

    it('a claim records is_replay on its job_execution row', async () => {
        const store = storeOf();
        const replayJobId = await queuedJob();
        const normal = await queuedJob();
        await markReplay(replayJobId);
        const first = (await store.claim('w1', LEASE_SECONDS))!;
        const second = (await store.claim('w1', LEASE_SECONDS))!;
        expect(new Set([first.id, second.id])).toEqual(new Set([replayJobId, normal]));
        const rows = await sql<{ job_id: string; is_replay: boolean }[]>`
            select job_id, is_replay from job_execution
            where org_id = ${ORG} and job_id = any(${sql.array([replayJobId, normal])}::uuid[])
        `;
        expect(rows.find((r) => r.job_id === replayJobId)?.is_replay).toBe(true);
        expect(rows.find((r) => r.job_id === normal)?.is_replay).toBe(false);
    });

    it('the usage outbox skips a replay claim', async () => {
        const replayJobId = randomUUID();
        const normal = randomUUID();
        await closedClaim(replayJobId, true);
        await closedClaim(normal, false);
        await createCommerceStore({ sql, orgId: ORG }).enqueueUsage();
        const rows = await sql<{ job_id: string }[]>`select job_id from commerce_usage_report where org_id = ${ORG}`;
        expect(rows.map((r) => r.job_id)).toEqual([normal]);
    });

    it('a replay settle writes no notification event', async () => {
        const store = storeOf();
        const normal = await queuedJob();
        const replayJobId = await queuedJob();
        await markReplay(replayJobId);
        for (let i = 0; i < 2; i += 1) {
            const claim = (await store.claim('w1', LEASE_SECONDS))!;
            await store.complete(claim.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        }
        const rows = await sql<{ job_id: string; kind: string }[]>`
            select job_id, kind from notification_event
            where org_id = ${ORG} and job_id = any(${sql.array([normal, replayJobId])}::uuid[])
              and kind <> 'replay.finished'
        `;
        expect(rows).toEqual([{ job_id: normal, kind: 'task.ready' }]);
        const [finished] = await sql<{ n: number }[]>`
            select count(*)::int as n from notification_event
            where org_id = ${ORG} and job_id = ${replayJobId} and kind = 'replay.finished'
        `;
        expect(finished!.n).toBe(1);
    });

    it('a replay question writes no notification event', async () => {
        const store = storeOf();
        const normal = await queuedJob();
        const replayJobId = await queuedJob();
        await markReplay(replayJobId);
        for (let i = 0; i < 2; i += 1) {
            const claim = (await store.claim('w1', LEASE_SECONDS))!;
            await store.askQuestion(claim.id, claim.leaseToken, {
                questionId: randomUUID(),
                questions: [{ question: 'Which db?', header: 'Pick', multiSelect: false, options: [{ label: 'A' }] }],
            });
        }
        const rows = await sql<{ job_id: string }[]>`
            select job_id from notification_event
            where org_id = ${ORG} and kind = 'task.question' and job_id = any(${sql.array([normal, replayJobId])}::uuid[])
        `;
        expect(rows.map((r) => r.job_id)).toEqual([normal]);
    });

    it('an admin action on a replay writes no notification event', async () => {
        const replayJobId = await crafted({}, true);
        const normal = await crafted({}, false);
        for (const jobId of [replayJobId, normal]) {
            await sql.begin((tx) =>
                insertAdminActionEvent(tx, { orgId: ORG, jobId, action: 'retry', actorId: ADMIN.id })
            );
        }
        const rows = await sql<{ job_id: string }[]>`
            select job_id from notification_event where org_id = ${ORG} and kind = 'task.admin_action'
        `;
        expect(rows.map((r) => r.job_id)).toEqual([normal]);
    });

    it('organization usage facts drop a replay session and a named read keeps it', async () => {
        const w = createWorld(sql);
        const sessions: Record<'normal' | 'replayRun', { session: string; root: string }> = {
            normal: { session: w.marker('normal'), root: '' },
            replayRun: { session: w.marker('replay'), root: '' },
        };
        for (const kind of ['normal', 'replayRun'] as const) {
            const root = await w.job({ org: ORG });
            sessions[kind].root = root;
            await w.execution({
                org: ORG,
                job: root,
                root,
                start: '2026-09-01T00:00:00Z',
                end: '2026-09-01T01:00:00Z',
                sessions: [{ id: sessions[kind].session }],
            });
            await w.point({
                org: ORG,
                session: sessions[kind].session,
                field: 'tokens_input',
                value: 100,
                time: '2026-09-01T00:30:00Z',
                temporality: 'delta',
            });
        }
        await sql`update job_execution set is_replay = true where org_id = ${ORG} and job_id = ${sessions.replayRun.root}`;
        const read = (taskIds?: string[]) =>
            sql.begin('isolation level repeatable read, read only', (tx) =>
                readUsageFacts(tx, ORG, taskIds ? { taskIds } : {})
            );
        const whole = (await read()).board.map((e) => e.sessionId);
        expect(whole).toContain(sessions.normal.session);
        expect(whole).not.toContain(sessions.replayRun.session);
        const named = (await read([sessions.replayRun.root])).board.map((e) => e.sessionId);
        expect(named).toContain(sessions.replayRun.session);
    });

    it('the run rows behind the statistics hold no replay', async () => {
        const normal = await crafted({}, false);
        const replayJobId = await crafted({}, true);
        const { runs } = await createPostgresTelemetryClient({ sql, orgId: ORG }).fetchRollups();
        expect(runs.map((r) => r.rootJobId)).toContain(normal);
        expect(runs.map((r) => r.rootJobId)).not.toContain(replayJobId);
    });

    it('reconciliation drops replay sessions on both sides', async () => {
        const w = createWorld(sql);
        const snapshot = () =>
            sql.begin('isolation level repeatable read, read only', (tx) =>
                readGlobalReconciliation(tx, new Date('2026-09-20T00:00:00Z'))
            );
        const before = await snapshot();
        for (const [label, tokens, isReplay] of [
            ['normal', 100, false],
            ['replay', 700, true],
        ] as const) {
            const session = w.marker(label);
            const root = await w.job({ org: ORG });
            await w.execution({
                org: ORG,
                job: root,
                root,
                start: '2026-09-01T00:00:00Z',
                end: '2026-09-01T01:00:00Z',
                sessions: [{ id: session }],
            });
            await w.point({
                org: ORG,
                session,
                field: 'tokens_input',
                value: tokens,
                time: '2026-09-01T00:30:00Z',
                startTime: '2026-09-01T00:00:00Z',
                temporality: 'delta',
            });
            if (isReplay)
                await sql`update job_execution set is_replay = true where org_id = ${ORG} and job_id = ${root}`;
        }
        const after = await snapshot();
        expect((after.total.input ?? 0) - (before.total.input ?? 0)).toBe(100);
        expect(after.unowned.input ?? 0).toBe(before.unowned.input ?? 0);
    });

    it('the task list holds no replay', async () => {
        const w = createWorld(sql);
        const normal = await w.job({ org: ORG, status: 'queued' });
        const replayJobId = await w.job({ org: ORG, status: 'queued' });
        await markReplay(replayJobId);
        const { navigation, page } = await storeOf().listTasks({ state: 'running', sort: 'newest', limit: 30 });
        expect(page.items.map((i) => i.id)).toEqual([normal]);
        expect(navigation.counts.running).toBe(1);
    });

    it('the terminal job list holds no replay', async () => {
        const w = createWorld(sql);
        const normal = await w.job({ org: ORG });
        const replayJobId = await w.job({ org: ORG });
        await markReplay(replayJobId);
        const ids = (await storeOf().list({ status: 'terminal', limit: 50 })).map((j) => j.id);
        expect(ids).toContain(normal);
        expect(ids).not.toContain(replayJobId);
    });

    it('the job list holds no replay and no reviewer row', async () => {
        const w = createWorld(sql);
        const normal = await w.job({ org: ORG });
        await w.job({ org: ORG, reviewOf: normal });
        const replayJobId = await w.job({ org: ORG });
        await markReplay(replayJobId);
        const ids = (await storeOf().list({ limit: 50 })).map((j) => j.id);
        expect(ids).toEqual([normal]);
    });

    it('a replay attempt adds no token to the allowance', async () => {
        const before = await tokensUsed(sql, ORG);
        const replayJobId = await crafted({ status: 'running' }, true);
        await report([tokenRow(randomUUID(), 500)], replayJobId);
        expect(await tokensUsed(sql, ORG)).toBe(before);
        await report([tokenRow(randomUUID(), 40)], null);
        expect(await tokensUsed(sql, ORG)).toBe(before + 40);
    });

    it('a replay-bound session adds no token to the allowance', async () => {
        const before = await tokensUsed(sql, ORG);
        const replaySession = randomUUID();
        const normalSession = randomUUID();
        for (const [session, isReplay] of [
            [replaySession, true],
            [normalSession, false],
        ] as const) {
            const jobId = randomUUID();
            await closedClaim(jobId, isReplay);
            await sql`
                insert into job_execution_session (org_id, job_id, claim_seq, session_id, origin)
                values (${ORG}, ${jobId}, 1, ${session}, 'reported')
            `;
        }
        await report([tokenRow(replaySession, 700), tokenRow(normalSession, 30)]);
        expect(await tokensUsed(sql, ORG)).toBe(before + 30);
    });

    it('a replay log chunk is neither refused nor counted against the storage allowance', async () => {
        const artifacts = createArtifactStore({ sql, orgId: ORG, ready: Promise.resolve(), objects, prefix: 'test/' });
        const ref = (root: string) => ({
            member: randomUUID(),
            root,
            job: randomUUID(),
            claimSeq: 1,
            executor: 'claude-code',
            session: randomUUID(),
            stream: 'raw',
        });
        const bytes = (n: number) => new TextEncoder().encode('x'.repeat(n));
        await pushPlan({ storageBytes: 100 });
        const replayRoot = await crafted({}, true);
        expect(await artifacts.putChunk(ref(randomUUID()), 0, bytes(90))).toMatchObject({ result: 'stored' });
        // A normal 20-byte chunk would pass 100 bytes; the replay's is stored.
        expect(await artifacts.putChunk(ref(replayRoot), 0, bytes(20))).toMatchObject({ result: 'stored' });
        expect(await artifacts.putChunk(ref(randomUUID()), 0, bytes(5))).toMatchObject({ result: 'stored' });
        expect(await storageUsed(sql, ORG)).toBe(95);
        expect(await artifacts.putChunk(ref(randomUUID()), 0, bytes(20))).toEqual({
            result: 'refused',
            cause: ARTIFACT_CAUSE.orgQuota,
        });
    });

    it('a queued replay does not count against the queued cap', async () => {
        await pushPlan({ queued: 1 });
        const replayJobId = await queuedJob();
        await markReplay(replayJobId);
        await expect(queuedJob()).resolves.toEqual(expect.any(String));
        await expect(queuedJob()).rejects.toBeInstanceOf(PlanLimitError);
    });

    it('createReplay is not refused at the token allowance or the queued cap', async () => {
        await pushPlan({ tokens: 1, queued: 1 });
        const store = storeOf();
        const source = await queuedJob();
        await recordStart(sql, ORG, source, SHA_A);
        await report([tokenRow(randomUUID(), 5)]);
        await expect(queuedJob()).rejects.toBeInstanceOf(PlanLimitError);
        const result = await store.createReplay(
            { source, requesterId: MEMBER.id, overrides: {} },
            readersAnswering(null, null)
        );
        expect(result).toMatchObject({ result: 'created' });
    });

    it('PR follow reads no PR of a replay', async () => {
        const w = createWorld(sql);
        const replayJobId = await w.job({ org: ORG });
        await markReplay(replayJobId);
        await recordPr(createPrLifecycleStore({ sql, orgId: ORG }), replayJobId, 7);
        expect(await claimDue({ sql, orgId: ORG }, 5, 0)).toEqual([]);
    });

    it('a merged PR closes no replay thread', async () => {
        const w = createWorld(sql);
        const replayJobId = await w.job({ org: ORG });
        await markReplay(replayJobId);
        await recordPr(createPrLifecycleStore({ sql, orgId: ORG }), replayJobId, 8);
        const result = await storeOf().closeMergedPr(PR_REPO, 8, randomUUID());
        expect(result.closedRoots).toBe(0);
        const [row] = await sql<
            { done_at: Date | null }[]
        >`select done_at from job where org_id = ${ORG} and id = ${replayJobId}`;
        expect(row!.done_at).toBeNull();
    });

    it('a merge recorded before a replay publication closes no replay thread', async () => {
        const w = createWorld(sql);
        const replayJobId = await w.job({ org: ORG });
        await markReplay(replayJobId);
        const normal = await w.job({ org: ORG });
        // The merge arrives first: nothing is published to the PR yet, so only the ledger row is written.
        await storeOf().closeMergedPr(PR_REPO, 9, randomUUID());
        const ctx = createJobStoreContext({ sql, orgId: ORG, planDefaults: {} });
        for (const root of [replayJobId, normal]) {
            await sql.begin((tx) => applyMergeClosureIfMerged(tx, ctx, { repo: PR_REPO, prNumber: 9 }, root));
        }
        const rows = await sql<
            { root_job_id: string }[]
        >`select root_job_id from job_merge_close where org_id = ${ORG}`;
        expect(rows.map((r) => r.root_job_id)).toEqual([normal]);
    });

    it('a replay is stopped at the plan wall time', async () => {
        await pushPlan({ wallSeconds: 60 });
        const store = storeOf();
        const id = await queuedJob();
        await markReplay(id);
        const claim = (await store.claim('w1', LEASE_SECONDS))!;
        await sql`update job set started_at = now() - interval '2 minutes' where id = ${id}`;
        expect(await store.heartbeat(claim.id, claim.leaseToken, LEASE_SECONDS)).toMatchObject({
            result: 'ok',
            cancelRequested: true,
            stopCause: 'wall-time',
        });
    });
});
