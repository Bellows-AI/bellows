import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { createFilesystemStore } from '../src/artifacts/fs-store.js';
import type { ObjectStore } from '../src/artifacts/object-store.js';
import { ARTIFACT_CAUSE, createArtifactStore } from '../src/db/artifact-store.js';
import { createBatchStore } from '../src/db/batches/batch-store.js';
import { createCommerceStore } from '../src/db/commerce-store.js';
import { insertAdminActionEvent } from '../src/db/jobs/job-store-admin-event.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { type CreateJobStoreDeps, createJobStoreContext } from '../src/db/jobs/job-store-context.js';
import { applyMergeClosureIfMerged, mergeMethods } from '../src/db/jobs/job-store-merge.js';
import { questionMethods } from '../src/db/jobs/job-store-questions.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { replayMethods } from '../src/db/jobs/job-store-replays.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { storageUsed, tokensUsed } from '../src/db/plan-allowances.js';
import { PlanLimitError, type PlanLimits } from '../src/db/plan-limits.js';
import { claimDue } from '../src/db/pr-follow-store.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { readGlobalReconciliation, readUsageFacts } from '../src/db/usage-facts.js';
import type { MetricRow } from '../src/telemetry/otlp.js';
import { createPostgresTelemetryClient } from '../src/telemetry/postgres-client.js';
import { createPostgresStore } from '../src/telemetry/store.js';
import { BATCH_REPO, batchPlan, prTask, recordPr, startBatch } from './batch-fixtures.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { type CraftShape, craftJob } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';
import { readersAnswering, recordStart, SHA_A, unwrap } from './replay-fixtures.js';
import { createWorld } from './usage-world.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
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

/**
 * Replays are invisible to what an organization measures, owes and is told (docs/commerce.md, docs/metrics.md,
 * docs/notifications.md): every stats, list, allowance, billing and notification read leaves a replay out.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const MEMBER = testUser('replay-isolation-member');
const ADMIN = testUser('replay-isolation-admin');
const LEASE_SECONDS = 300;

const db = useTestDb({ orgs: [ORG], users: [MEMBER, ADMIN], max: 6 });
let sql: Sql;
let objects: ObjectStore;
beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    objects = createFilesystemStore(await mkdtemp(join(tmpdir(), 'replay-isolation-')));
});

const storeOf = (planDefaults: PlanLimits = {}) => jobStoreOf({ sql, orgId: ORG, planDefaults });

/** A queued job of `ORG` through the real create path. */
const created = async (planDefaults: PlanLimits = {}): Promise<string> => {
    const ref = await storeOf(planDefaults).create('work', null, { repo: null, executor: null });
    return unwrap(ref).id;
};

/** Marks a job of `ORG` a replay, the flag a created replay carries. */
const markReplay = (id: string) => sql`update job set is_replay = true where org_id = ${ORG} and id = ${id}`;

/** A row written straight to the table, marked a replay when asked. */
const crafted = async (shape: CraftShape, replay: boolean): Promise<string> => {
    const id = await craftJob({ sql, org: ORG, author: MEMBER.id }, shape);
    if (replay) await markReplay(id);
    return id;
};

/** A closed claim row of `ORG` written straight to the table. */
const execution = (jobId: string, replay: boolean) => sql`
    insert into job_execution (org_id, job_id, claim_seq, root_job_id, launch, origin, created_at, ended_at, is_replay)
    values (${ORG}, ${jobId}, 1, ${jobId}, 'observed', 'claim', '2026-08-01T00:00:00Z', '2026-08-01T00:07:00Z', ${replay})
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

describe.runIf(enabled)('replay isolation', () => {
    it('a claim records is_replay on its job_execution row', async () => {
        const store = storeOf();
        const replay = await created();
        const normal = await created();
        await markReplay(replay);
        const first = (await store.claim('w1', LEASE_SECONDS))!;
        const second = (await store.claim('w1', LEASE_SECONDS))!;
        expect(new Set([first.id, second.id])).toEqual(new Set([replay, normal]));
        const rows = await sql<{ job_id: string; is_replay: boolean }[]>`
            select job_id, is_replay from job_execution
            where org_id = ${ORG} and job_id = any(${sql.array([replay, normal])}::uuid[])
        `;
        expect(rows.find((r) => r.job_id === replay)?.is_replay).toBe(true);
        expect(rows.find((r) => r.job_id === normal)?.is_replay).toBe(false);
    });

    it('the usage outbox skips a replay claim', async () => {
        const replay = randomUUID();
        const normal = randomUUID();
        await execution(replay, true);
        await execution(normal, false);
        await createCommerceStore({ sql, orgId: ORG }).enqueueUsage();
        const rows = await sql<{ job_id: string }[]>`select job_id from commerce_usage_report where org_id = ${ORG}`;
        expect(rows.map((r) => r.job_id)).toEqual([normal]);
    });

    it('a replay settle writes no notification event', async () => {
        const store = storeOf();
        const normal = await created();
        const replay = await created();
        await markReplay(replay);
        for (let i = 0; i < 2; i += 1) {
            const claim = (await store.claim('w1', LEASE_SECONDS))!;
            await store.complete(claim.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        }
        const rows = await sql<{ job_id: string; kind: string }[]>`
            select job_id, kind from notification_event
            where org_id = ${ORG} and job_id = any(${sql.array([normal, replay])}::uuid[])
        `;
        expect(rows).toEqual([{ job_id: normal, kind: 'task.ready' }]);
    });

    it('a replay question writes no notification event', async () => {
        const store = storeOf();
        const normal = await created();
        const replay = await created();
        await markReplay(replay);
        for (let i = 0; i < 2; i += 1) {
            const claim = (await store.claim('w1', LEASE_SECONDS))!;
            await store.askQuestion(claim.id, claim.leaseToken, {
                questionId: randomUUID(),
                questions: [{ question: 'Which db?', header: 'Pick', multiSelect: false, options: [{ label: 'A' }] }],
            });
        }
        const rows = await sql<{ job_id: string }[]>`
            select job_id from notification_event
            where org_id = ${ORG} and kind = 'task.question' and job_id = any(${sql.array([normal, replay])}::uuid[])
        `;
        expect(rows.map((r) => r.job_id)).toEqual([normal]);
    });

    it('an admin action on a replay writes no notification event', async () => {
        const replay = await crafted({}, true);
        const normal = await crafted({}, false);
        for (const jobId of [replay, normal]) {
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
        const sessions: Record<'normal' | 'replay', { session: string; root: string }> = {
            normal: { session: w.marker('normal'), root: '' },
            replay: { session: w.marker('replay'), root: '' },
        };
        for (const kind of ['normal', 'replay'] as const) {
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
        await sql`update job_execution set is_replay = true where org_id = ${ORG} and job_id = ${sessions.replay.root}`;
        const read = (taskIds?: string[]) =>
            sql.begin('isolation level repeatable read, read only', (tx) =>
                readUsageFacts(tx, ORG, taskIds ? { taskIds } : {})
            );
        const whole = (await read()).board.map((e) => e.sessionId);
        expect(whole).toContain(sessions.normal.session);
        expect(whole).not.toContain(sessions.replay.session);
        const named = (await read([sessions.replay.root])).board.map((e) => e.sessionId);
        expect(named).toContain(sessions.replay.session);
    });

    it('the run rows behind the statistics hold no replay', async () => {
        const normal = await crafted({}, false);
        const replay = await crafted({}, true);
        const { runs } = await createPostgresTelemetryClient({ sql, orgId: ORG }).fetchRollups();
        expect(runs.map((r) => r.rootJobId)).toContain(normal);
        expect(runs.map((r) => r.rootJobId)).not.toContain(replay);
    });

    it('reconciliation drops replay sessions on both sides', async () => {
        const w = createWorld(sql);
        const snapshot = () =>
            sql.begin('isolation level repeatable read, read only', (tx) =>
                readGlobalReconciliation(tx, new Date('2026-09-20T00:00:00Z'))
            );
        const before = await snapshot();
        for (const [label, tokens, replay] of [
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
            if (replay) await sql`update job_execution set is_replay = true where org_id = ${ORG} and job_id = ${root}`;
        }
        const after = await snapshot();
        expect((after.total.input ?? 0) - (before.total.input ?? 0)).toBe(100);
        expect(after.unowned.input ?? 0).toBe(before.unowned.input ?? 0);
    });

    it('the task list holds no replay', async () => {
        const w = createWorld(sql);
        const normal = await w.job({ org: ORG, status: 'queued' });
        const replay = await w.job({ org: ORG, status: 'queued' });
        await markReplay(replay);
        const { navigation, page } = await storeOf().listTasks({ state: 'running', sort: 'newest', limit: 30 });
        expect(page.items.map((i) => i.id)).toEqual([normal]);
        expect(navigation.counts.running).toBe(1);
    });

    it('the terminal job list holds no replay', async () => {
        const w = createWorld(sql);
        const normal = await w.job({ org: ORG });
        const replay = await w.job({ org: ORG });
        await markReplay(replay);
        const ids = (await storeOf().list({ status: 'terminal', limit: 50 })).map((j) => j.id);
        expect(ids).toContain(normal);
        expect(ids).not.toContain(replay);
    });

    it('the job list holds no replay and no reviewer row', async () => {
        const w = createWorld(sql);
        const normal = await w.job({ org: ORG });
        await w.job({ org: ORG, reviewOf: normal });
        const replay = await w.job({ org: ORG });
        await markReplay(replay);
        const ids = (await storeOf().list({ limit: 50 })).map((j) => j.id);
        expect(ids).toEqual([normal]);
    });

    it('a replay attempt adds no token to the allowance', async () => {
        const before = await tokensUsed(sql, ORG);
        const replay = await crafted({ status: 'running' }, true);
        await report([tokenRow(randomUUID(), 500)], replay);
        expect(await tokensUsed(sql, ORG)).toBe(before);
        await report([tokenRow(randomUUID(), 40)], null);
        expect(await tokensUsed(sql, ORG)).toBe(before + 40);
    });

    it('a replay-bound session adds no token to the allowance', async () => {
        const before = await tokensUsed(sql, ORG);
        const replaySession = randomUUID();
        const normalSession = randomUUID();
        for (const [session, replay] of [
            [replaySession, true],
            [normalSession, false],
        ] as const) {
            const jobId = randomUUID();
            await execution(jobId, replay);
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
        const replay = await created();
        await markReplay(replay);
        await expect(created()).resolves.toEqual(expect.any(String));
        await expect(created()).rejects.toBeInstanceOf(PlanLimitError);
    });

    it('createReplay is not refused at the token allowance or the queued cap', async () => {
        await pushPlan({ tokens: 1, queued: 1 });
        const store = storeOf();
        const source = await created();
        await recordStart(sql, ORG, source, SHA_A);
        await report([tokenRow(randomUUID(), 5)]);
        await expect(created()).rejects.toBeInstanceOf(PlanLimitError);
        const result = await store.createReplay(
            { source, requesterId: MEMBER.id, overrides: {} },
            readersAnswering(null, null)
        );
        expect(result).toMatchObject({ result: 'created' });
    });

    it('PR follow reads no PR of a replay', async () => {
        const w = createWorld(sql);
        const replay = await w.job({ org: ORG });
        await markReplay(replay);
        await recordPr(createPrLifecycleStore({ sql, orgId: ORG }), replay, 7);
        expect(await claimDue({ sql, orgId: ORG }, 5, 0)).toEqual([]);
    });

    it('a merged PR closes no replay thread', async () => {
        const w = createWorld(sql);
        const replay = await w.job({ org: ORG });
        await markReplay(replay);
        await recordPr(createPrLifecycleStore({ sql, orgId: ORG }), replay, 8);
        const result = await storeOf().closeMergedPr(BATCH_REPO, 8, randomUUID());
        expect(result.closedRoots).toBe(0);
        const [row] = await sql<
            { done_at: Date | null }[]
        >`select done_at from job where org_id = ${ORG} and id = ${replay}`;
        expect(row!.done_at).toBeNull();
    });

    it('a batch task cannot own a replay root', async () => {
        const batches = createBatchStore({ sql, orgId: ORG, stop: async () => ({ result: 'ok' }) as never });
        const batchId = await startBatch(
            batches,
            batchPlan('replay guard', [{ key: 's1', tasks: [prTask('t1')] }]),
            MEMBER.id
        );
        const replay = await crafted({}, true);
        await expect(
            sql`update batch_task set root_job_id = ${replay} where org_id = ${ORG} and batch_id = ${batchId}`
        ).rejects.toMatchObject({ constraint_name: 'batch_task_root_not_replay' });
    });

    it('a merge recorded before a replay publication closes no replay thread', async () => {
        const w = createWorld(sql);
        const replay = await w.job({ org: ORG });
        await markReplay(replay);
        const normal = await w.job({ org: ORG });
        // The merge arrives first: nothing is published to the PR yet, so only the ledger row is written.
        await storeOf().closeMergedPr(BATCH_REPO, 9, randomUUID());
        const ctx = createJobStoreContext({ sql, orgId: ORG, planDefaults: {} });
        for (const root of [replay, normal]) {
            await sql.begin((tx) => applyMergeClosureIfMerged(tx, ctx, { repo: BATCH_REPO, prNumber: 9 }, root));
        }
        const rows = await sql<
            { root_job_id: string }[]
        >`select root_job_id from job_merge_close where org_id = ${ORG}`;
        expect(rows.map((r) => r.root_job_id)).toEqual([normal]);
    });

    it('a replay is stopped at the plan wall time', async () => {
        await pushPlan({ wallSeconds: 60 });
        const store = storeOf();
        const id = await created();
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
