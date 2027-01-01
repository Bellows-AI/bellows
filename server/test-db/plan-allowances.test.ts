import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { ARTIFACT_CAUSE, createArtifactStore } from '../src/db/artifact-store.js';
import { createFilesystemStore } from '../src/artifacts/fs-store.js';
import type { ObjectStore } from '../src/artifacts/object-store.js';
import { createAttachmentRows } from '../src/attachments/attachment-rows.js';
import { createAttachmentStore } from '../src/attachments/attachment-store.js';
import { PlanLimitError, type PlanLimits } from '../src/db/plan-limits.js';
import type { MetricRow } from '../src/telemetry/otlp.js';
import { createPostgresStore } from '../src/telemetry/store.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, withoutTransitionGuard } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, claimMethods, titleMethods, workerMethods);

/**
 * The spend and storage allowances a plan sets (docs/commerce.md): tokens an organization's runs reported this
 * period refuse its new tasks once they reach the allowance, naming `tokens`; stored files and run logs past the
 * storage allowance refuse an upload, naming `storage`. A plan with neither stays unlimited.
 */

const enabled = Boolean(process.env.DATABASE_URL);

const ORG = testOrg();
const OTHER_ORG = testOrg();
const MEMBER = testUser('allowance-member');
const LEASE_SECONDS = 300;

const db = useTestDb({ orgs: [ORG, OTHER_ORG], users: [MEMBER] });
let sql: Sql;
let objects: ObjectStore;
beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    objects = createFilesystemStore(await mkdtemp(join(tmpdir(), 'allowances-')));
});

const pushPlan = (
    org: string,
    limits: { tokens?: number; storageBytes?: number; periodStart?: Date | null; periodEnd?: Date | null }
) => sql`
    insert into org_plan (org_id, plan, version, max_tokens, max_storage_bytes, period_start, period_end)
    values (${org}, 'pro', 1, ${limits.tokens ?? null}, ${limits.storageBytes ?? null},
            ${limits.periodStart ?? null}, ${limits.periodEnd ?? null})
`;

const jobsOf = (org: string, planDefaults: PlanLimits = {}) => jobStoreOf({ sql, orgId: org, planDefaults });
const create = (org: string, planDefaults: PlanLimits = {}) =>
    jobsOf(org, planDefaults).create('work', null, { repo: null, executor: null });

const tokenRow = (over: Partial<MetricRow> = {}): MetricRow => ({
    agent: 'claude-code',
    metric: 'claude_code.token.usage',
    field: 'tokens_input',
    sessionId: randomUUID(),
    value: 100,
    temporality: 'delta',
    startTime: null,
    time: new Date().toISOString(),
    attrs: { type: 'input', series: randomUUID() },
    ...over,
});

const report = (org: string, rows: MetricRow[], attemptJobId?: string) =>
    createPostgresStore({ sql }).insertMetrics(rows, org, attemptJobId);

const refusal = async (run: Promise<unknown>) => {
    const error = await run.then(
        () => null,
        (e: unknown) => e
    );
    expect(error).toBeInstanceOf(PlanLimitError);
    return error as PlanLimitError;
};

describe.skipIf(!enabled)('token allowance per organization', () => {
    it('refuses a new task once the tokens reported this period reach the allowance, naming `tokens`', async () => {
        await pushPlan(ORG, { tokens: 1000 });
        await report(ORG, [tokenRow({ value: 600 })]);
        await expect(create(ORG)).resolves.toMatchObject({ id: expect.any(String) });

        await report(ORG, [tokenRow({ value: 300, field: 'tokens_output', attrs: { type: 'output' } }), tokenRow()]);
        const refused = await refusal(create(ORG));
        expect(refused).toMatchObject({ limit: 'tokens', max: 1000 });
    });

    it('counts an at-least-once retry of the same export once', async () => {
        await pushPlan(ORG, { tokens: 1000 });
        const batch = [tokenRow({ value: 600 })];
        await report(ORG, batch);
        await report(ORG, batch);
        await expect(create(ORG)).resolves.toMatchObject({ id: expect.any(String) });
    });

    it("counts only the organization's own delta token points", async () => {
        await pushPlan(ORG, { tokens: 1000 });
        await report(OTHER_ORG, [tokenRow({ value: 5000 })]);
        await report(ORG, [
            tokenRow({ value: 5000, temporality: 'cumulative', startTime: new Date().toISOString() }),
            tokenRow({ value: 5000, metric: 'claude_code.active_time.total', field: 'activeTime_cli' as never }),
        ]);
        await expect(create(ORG)).resolves.toMatchObject({ id: expect.any(String) });
    });

    it("counts from the plan's period start, or else from the first of the calendar month", async () => {
        const today = new Date();
        const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
        const before = new Date(monthStart.getTime() - 86_400_000);
        await sql`insert into org_token_usage (org_id, day, tokens) values (${ORG}, ${before}, 5000)`;
        await pushPlan(ORG, { tokens: 1000 });
        await expect(create(ORG)).resolves.toMatchObject({ id: expect.any(String) });

        await sql`delete from org_plan where org_id = ${ORG}`;
        await pushPlan(ORG, { tokens: 1000, periodStart: before, periodEnd: new Date(Date.now() + 86_400_000) });
        expect(await refusal(create(ORG))).toMatchObject({ limit: 'tokens' });
    });

    it('takes the allowance from the Free default when no plan was pushed', async () => {
        await report(ORG, [tokenRow({ value: 50 })]);
        expect(await refusal(create(ORG, { tokens: 50 }))).toMatchObject({ limit: 'tokens', max: 50 });
    });

    it('leaves a board with no allowance unlimited', async () => {
        await report(ORG, [tokenRow({ value: 1_000_000 })]);
        await expect(create(ORG)).resolves.toMatchObject({ id: expect.any(String) });
    });

    it('never stops a run already going when the allowance is reached', async () => {
        await pushPlan(ORG, { tokens: 100 });
        await craftJob({ sql, org: ORG, author: '' }, { author: null, repo: null });
        const store = jobsOf(ORG);
        const claim = (await store.claim('w1', LEASE_SECONDS))!;
        await report(ORG, [tokenRow({ value: 500 })]);
        expect(await store.heartbeat(claim.id, claim.leaseToken, LEASE_SECONDS)).toMatchObject({
            result: 'ok',
            cancelRequested: false,
        });
    });
});

describe.skipIf(!enabled)('tokens per thread', () => {
    const thread = () => craftJob({ sql, org: ORG, author: '' }, { author: null, repo: null });
    const used = async (root: string): Promise<number | null> => {
        const [row] = await sql<{ tokens: string }[]>`
            select tokens::text from task_token_usage where org_id = ${ORG} and root_job_id = ${root}
        `;
        return row === undefined ? null : Number(row.tokens);
    };
    const orgTotal = async (): Promise<number> => {
        const [row] = await sql<{ n: string }[]>`
            select coalesce(sum(tokens), 0)::text as n from org_token_usage where org_id = ${ORG}
        `;
        return Number(row!.n);
    };
    const bind = async (job: string, sessionId: string, replay = false) => {
        await sql`
            insert into job_execution (org_id, job_id, claim_seq, root_job_id, is_replay)
            values (${ORG}, ${job}, 1, ${job}, ${replay})
        `;
        await sql`
            insert into job_execution_session (org_id, job_id, claim_seq, session_id, origin)
            values (${ORG}, ${job}, 1, ${sessionId}, 'reported')
        `;
    };

    it("tokens are added to the run's thread, and to the reviewed thread for a review", async () => {
        const root = await thread();
        const followUp = await craftJob(
            { sql, org: ORG, author: '' },
            { author: null, repo: null, root, parent: root }
        );
        const review = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, review_of, review_key, review_profile, review_spec,
                             review_revision, review_ref)
            values (${ORG}, ${review}, 'review', ${review}, ${followUp}, 'k', 'p', '{}'::jsonb, 'r', 'ref')
        `;
        const bound = await craftJob({ sql, org: ORG, author: '' }, { author: null, repo: null });
        const sessionId = randomUUID();
        await bind(bound, sessionId);

        await report(ORG, [tokenRow({ value: 100 })], root);
        await report(ORG, [tokenRow({ value: 20 })], followUp);
        await report(ORG, [tokenRow({ value: 3 })], review);
        await report(ORG, [tokenRow({ value: 7, sessionId })]);
        expect(await used(root)).toBe(123);
        expect(await used(bound)).toBe(7);
        expect(await used(review)).toBeNull();
    });

    it('a coordinator, its task, that task’s subtask and a declared review of the task: the tree counts each run once and lists no review', async () => {
        const coordinator = await thread();
        const task = await thread();
        const subtask = await thread();
        await sql`update job set orchestrator_root_job_id = ${coordinator} where org_id = ${ORG} and id = ${task}`;
        // The source of a run is written at its creation only: the guard of that rule is off for this one fixture update.
        await withoutTransitionGuard(
            sql,
            (tx) => tx`update job set orchestrator_root_job_id = ${task}, source_root_job_id = ${task}
                       where org_id = ${ORG} and id = ${subtask}`
        );
        const review = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, review_of, review_key, review_profile, review_spec,
                             review_revision, review_ref)
            values (${ORG}, ${review}, 'review', ${review}, ${task}, 'k', 'p', '{}'::jsonb, 'r', 'ref')
        `;
        await report(ORG, [tokenRow({ value: 100 })], coordinator);
        await report(ORG, [tokenRow({ value: 20 })], task);
        await report(ORG, [tokenRow({ value: 3 })], review);
        await report(ORG, [tokenRow({ value: 7 })], subtask);

        const tree = (await jobSlices({ sql, orgId: ORG }, readMethods).tree(coordinator, null))!;
        expect(tree.tokens).toEqual({ used: 130, reported: 3 });
        expect(tree.tasks.map((node) => node.taskId).sort()).toEqual([coordinator, task, subtask].sort());
        expect(tree.total).toBe(2);
        expect(tree.tasks.find((node) => node.taskId === task)!.tokens).toBe(23);
    });

    it('the same points twice count once', async () => {
        const root = await thread();
        const batch = [tokenRow({ value: 40 })];
        await report(ORG, batch, root);
        await report(ORG, batch, root);
        expect(await used(root)).toBe(40);
    });

    it('a replay counts nowhere', async () => {
        const replayed = await thread();
        await sql`update job set is_replay = true where org_id = ${ORG} and id = ${replayed}`;
        const sessionId = randomUUID();
        const run = await thread();
        await bind(run, sessionId, true);
        const before = await orgTotal();
        await report(ORG, [tokenRow({ value: 50 })], replayed);
        await report(ORG, [tokenRow({ value: 60, sessionId })]);
        expect(await used(replayed)).toBeNull();
        expect(await used(run)).toBeNull();
        expect(await orgTotal()).toBe(before);
    });

    it('points of a deleted task are stored and counted for no task', async () => {
        const gone = randomUUID();
        const before = await orgTotal();
        await expect(report(ORG, [tokenRow({ value: 30 })], gone)).resolves.toBe(1);
        expect(await used(gone)).toBeNull();
        expect(await orgTotal()).toBe(before + 30);
    });

    it('organization totals are unchanged', async () => {
        const root = await thread();
        const before = await orgTotal();
        await report(ORG, [tokenRow({ value: 11 }), tokenRow({ value: 12 })], root);
        await report(ORG, [tokenRow({ value: 13 })]);
        expect(await orgTotal()).toBe(before + 36);
        expect(await used(root)).toBe(23);
    });
});

describe.skipIf(!enabled)('storage allowance per organization', () => {
    const attachmentsOf = (org: string, planDefaults: PlanLimits = {}) =>
        createAttachmentStore({
            rows: createAttachmentRows({ sql, orgId: org, ready: Promise.resolve(), planDefaults }),
            objects,
            orgId: org,
            prefix: 'test/',
        });
    const artifactsOf = (org: string, planDefaults: PlanLimits = {}) =>
        createArtifactStore({ sql, orgId: org, ready: Promise.resolve(), objects, prefix: 'test/', planDefaults });
    const file = (size: number) => ({
        uploaderId: MEMBER.id,
        name: 'note.txt',
        mediaType: 'text/plain',
        bytes: new TextEncoder().encode('x'.repeat(size)),
    });
    const streamRef = () => ({
        member: randomUUID(),
        root: randomUUID(),
        job: randomUUID(),
        claimSeq: 1,
        executor: 'claude-code',
        session: randomUUID(),
        stream: 'raw',
    });

    it('refuses an upload that would pass the storage allowance, naming `storage`', async () => {
        await pushPlan(ORG, { storageBytes: 100 });
        await expect(attachmentsOf(ORG).upload(file(60))).resolves.toMatchObject({ replayed: false });
        expect(await refusal(attachmentsOf(ORG).upload(file(41)))).toMatchObject({ limit: 'storage', max: 100 });
        await expect(attachmentsOf(ORG).upload(file(40))).resolves.toMatchObject({ replayed: false });
    });

    it("counts the org's run logs, frees a removed file, and ignores another organization", async () => {
        await pushPlan(ORG, { storageBytes: 100 });
        await attachmentsOf(OTHER_ORG).upload(file(500));
        expect(await artifactsOf(ORG).putChunk(streamRef(), 0, new TextEncoder().encode('y'.repeat(50)))).toMatchObject(
            { result: 'stored' }
        );
        const { meta } = await attachmentsOf(ORG).upload(file(50));
        expect(await refusal(attachmentsOf(ORG).upload(file(1)))).toMatchObject({ limit: 'storage' });
        await attachmentsOf(ORG).remove(meta.id, MEMBER.id);
        await expect(attachmentsOf(ORG).upload(file(1))).resolves.toMatchObject({ replayed: false });
    });

    it('never lets concurrent uploads take the allowance past its cap', async () => {
        await pushPlan(ORG, { storageBytes: 100 });
        const results = await Promise.allSettled(Array.from({ length: 6 }, () => attachmentsOf(ORG).upload(file(30))));
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
        for (const r of results.filter((r) => r.status === 'rejected')) {
            expect((r as PromiseRejectedResult).reason).toBeInstanceOf(PlanLimitError);
        }
    });

    it('refuses a log chunk past the allowance as the org quota, so the stream ends truncated', async () => {
        await pushPlan(ORG, { storageBytes: 100 });
        await attachmentsOf(ORG).upload(file(90));
        expect(await artifactsOf(ORG).putChunk(streamRef(), 0, new TextEncoder().encode('z'.repeat(20)))).toEqual({
            result: 'refused',
            cause: ARTIFACT_CAUSE.orgQuota,
        });
    });

    it('takes the allowance from the Free default, and a board with none stays unlimited', async () => {
        expect(await refusal(attachmentsOf(ORG, { storageBytes: 10 }).upload(file(11)))).toMatchObject({
            limit: 'storage',
            max: 10,
        });
        await expect(attachmentsOf(ORG).upload(file(5000))).resolves.toMatchObject({ replayed: false });
        expect(
            await artifactsOf(ORG).putChunk(streamRef(), 0, new TextEncoder().encode('w'.repeat(5000)))
        ).toMatchObject({ result: 'stored' });
    });
});
