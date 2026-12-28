import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { assertTestDatabase } from './harness.js';
import { randomGithubId } from './fixtures-accounts.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { jobSlices } from './job-slices.js';
import { createUserExecutorStore } from '../src/db/user-executor-store.js';
import { testSecretDeps } from './env-secrets-harness.js';
import { testConnection } from './fixtures-provider-connections.js';

/**
 * 197 removes batches. A thread a batch task backed is an ordinary thread: finished work stays visible, a queued job
 * is claimed on the branch it was planned for, a running one finishes through the ordinary notification function, and
 * the retention units a batch stamped are regrouped per thread. Every batch table, function and trigger goes.
 */
const url = process.env.DATABASE_URL;
if (url) assertTestDatabase(url);
const enabled = Boolean(url);

const VERSION = '197_drop_batches.sql';
const TARGET_BRANCH = 'release/frozen';
const DIR = new URL('../migrations/', import.meta.url);
let admin: Sql;
let pool: Sql;
let schema: string;

const versioned = (filter: (name: string) => boolean): string[] =>
    readdirSync(DIR)
        .filter((name) => name.endsWith('.sql') && !name.endsWith('.repeatable.sql') && filter(name))
        .sort();

const org = `o${randomUUID().replaceAll('-', '').slice(0, 30)}`;
const ids = {
    finished: randomUUID(),
    queued: randomUUID(),
    running: randomUUID(),
    plain: randomUUID(),
    review: randomUUID(),
};
let userId = '';
let batchId = '';
let finishedEvents: string[] = [];
let policiesBefore: string[] = [];
let foreignKeysBefore: string[] = [];

const policies = async (): Promise<string[]> =>
    (
        await pool<{ p: string }[]>`
            select tablename || '.' || policyname || ':' || coalesce(qual, '') || ':' || coalesce(with_check, '') as p
            from pg_policies where schemaname = ${schema} and tablename not like 'batch%' order by 1
        `
    ).map((row) => row.p);

const foreignKeys = async (): Promise<string[]> =>
    (
        await pool<{ f: string }[]>`
            select c.conrelid::regclass::text || '.' || c.conname || ':' || pg_get_constraintdef(c.oid) as f
            from pg_constraint c join pg_namespace n on n.oid = c.connamespace
            where n.nspname = ${schema} and c.contype = 'f' and c.conrelid::regclass::text not like '%batch%'
              and c.confrelid::regclass::text not like '%batch%'
            order by 1
        `
    ).map((row) => row.f);

const insertJob = (id: string, status: string, extra: Record<string, unknown> = {}) =>
    pool`
        insert into job ${pool({
            org_id: org,
            id,
            command: 'work',
            root_job_id: id,
            created_by: userId,
            execution_user_id: userId,
            executor: 'shared',
            executor_scope: 'org',
            status,
            ...(status === 'succeeded' ? { finished_at: new Date() } : {}),
            ...extra,
        } as never)}
    `;

beforeAll(async () => {
    if (!enabled) return;
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    schema = `mig_${randomUUID().replaceAll('-', '')}`;
    await admin.unsafe(`create schema ${schema}`);
    pool = postgres(url as string, { max: 2, onnotice: () => {}, connection: { search_path: schema } });
    await pool`create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())`;
    for (const name of versioned((n) => n < VERSION)) {
        await pool.unsafe(readFileSync(new URL(name, DIR), 'utf8'));
        await pool`insert into schema_migrations (version) values (${name})`;
    }

    await pool`insert into organization (id, name) values (${org}, ${org})`;
    const [user] = await pool<{ id: string }[]>`
        insert into app_user (github_user_id, github_login) values (${randomGithubId()}, ${`u-${randomUUID()}`})
        returning id
    `;
    userId = user!.id;

    // A started batch: one target, one stage, a finished, a queued, a running and a still pending task.
    const [batch] = await pool<{ id: string }[]>`
        insert into batch (org_id, plan_version, title, policy, concurrency, created_by, started_by)
        values (${org}, 1, 'b', 'human', 3, ${userId}, ${userId}) returning id
    `;
    batchId = batch!.id;
    await pool`insert into batch_target (org_id, batch_id, key, position, repo, branch)
               values (${org}, ${batchId}, 't', 0, 'acme/app', ${TARGET_BRANCH})`;
    await pool`insert into batch_stage (org_id, batch_id, key, position, policy)
               values (${org}, ${batchId}, 's', 0, 'human')`;
    for (const [position, key] of ['finished', 'queued', 'running', 'pending'].entries()) {
        await pool`
            insert into batch_task (org_id, batch_id, key, stage_key, position, target_key, objective, acceptance,
                                    verification)
            values (${org}, ${batchId}, ${key}, 's', ${position}, 't', 'o', 'a', 'v')
        `;
    }
    await pool`update batch set status = 'started', started_at = now(), deadline_at = now() + interval '1 day'
               where org_id = ${org} and id = ${batchId}`;

    await insertJob(ids.finished, 'succeeded');
    await insertJob(ids.queued, 'queued');
    await insertJob(ids.running, 'running');
    await insertJob(ids.plain, 'queued');
    await pool`alter table batch_task disable trigger batch_task_immutable`;
    for (const key of ['finished', 'queued', 'running'] as const) {
        await pool`update batch_task set root_job_id = ${ids[key]}, execution = ${key === 'queued' ? 'launching' : key}
                   where org_id = ${org} and batch_id = ${batchId} and key = ${key}`;
    }
    await pool`alter table batch_task enable trigger batch_task_immutable`;
    await pool`insert into job_pr (org_id, root_job_id, repo, pr_number, pr_url, head_branch, base_branch)
               values (${org}, ${ids.finished}, 'acme/app', 7, 'https://example.test/pr/7', 'task-head', ${TARGET_BRANCH})`;

    // The board's in-flight work on the finished task's PR: an observation and a merge.
    await pool`insert into batch_pr_observation (org_id, batch_id, task_key, repo, pr_number, attempt)
               values (${org}, ${batchId}, 'finished', 'acme/app', 7, 1)`;
    await pool`insert into batch_merge (org_id, batch_id, task_key, attempt, observation_revision, repo, pr_number,
                                        target_branch, head_sha, method, state)
               values (${org}, ${batchId}, 'finished', 1, 0, 'acme/app', 7, ${TARGET_BRANCH}, 'abc', 'squash', 'dispatching')`;
    finishedEvents = (
        await pool<{ id: string }[]>`select id::text from notification_event where org_id = ${org} order by id`
    ).map((row) => row.id);

    // A settled batch's retention stamp: the finished thread and a review of it under one batch unit, and a lone
    // thread's own unit.
    await insertJob(ids.review, 'succeeded', {
        review_of: ids.finished,
        review_key: 'r',
        review_profile: 'p',
        review_spec: 's',
        review_revision: 'rev',
        review_ref: 'ref',
    });
    await pool`insert into thread_expiry (org_id, root_job_id, unit)
               values (${org}, ${ids.finished}, ${`batch:${batchId}`}), (${org}, ${ids.review}, ${`batch:${batchId}`})`;
    await pool`insert into thread_expiry (org_id, root_job_id, unit)
               values (${org}, ${ids.plain}, ${`thread:${ids.plain}`})`;

    policiesBefore = await policies();
    foreignKeysBefore = await foreignKeys();
    await pool.unsafe(readFileSync(new URL(VERSION, DIR), 'utf8'));
    // The claim test below runs today's stores, which read the columns later migrations added.
    for (const name of versioned((n) => n > VERSION)) await pool.unsafe(readFileSync(new URL(name, DIR), 'utf8'));
    await pool`insert into executor_profile (org_id, user_id, name, type, config, position, provider_connection_id)
               values (${org}, null, 'shared', 'claude-code', '{}'::jsonb, 0, ${await testConnection(pool, org)})`;
});

afterAll(async () => {
    if (!enabled) return;
    await pool.end();
    await admin.unsafe(`drop schema ${schema} cascade`);
    await admin.end();
});

const names = async (query: Promise<{ n: string }[]>): Promise<string[]> => (await query).map((row) => row.n);

describe.runIf(enabled)('197: batches are dropped', () => {
    it('drops every batch table, function and trigger', async () => {
        expect(
            await names(pool`select c.relname as n from pg_class c join pg_namespace s on s.oid = c.relnamespace
                             where s.nspname = ${schema} and c.relname like 'batch%'`)
        ).toEqual([]);
        expect(
            await names(pool`select p.proname as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
                             where s.nspname = ${schema} and p.proname like 'batch%'`)
        ).toEqual([]);
        expect(
            await names(pool`select t.tgname as n from pg_trigger t join pg_class c on c.oid = t.tgrelid
                             join pg_namespace s on s.oid = c.relnamespace
                             where s.nspname = ${schema} and not t.tgisinternal and t.tgname like 'batch%'`)
        ).toEqual([]);
    });

    it('leaves no function, view or policy that names a batch relation', async () => {
        expect(
            await names(pool`select p.proname as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
                             where s.nspname = ${schema} and p.prosrc ~* 'batch_(task|target|stage|attempt|decision|acceptance|idempotency|pr_observation|merge)|from batch|join batch'`)
        ).toEqual([]);
        expect(
            await names(pool`select viewname as n from pg_views where schemaname = ${schema} and definition ~* 'batch'`)
        ).toEqual([]);
        expect(await policies()).toEqual(policiesBefore);
    });

    it('keeps the policies and foreign keys of every remaining table', async () => {
        expect(await foreignKeys()).toEqual(foreignKeysBefore);
    });

    it('keeps finished work as an ordinary finished thread, with its PR and notifications', async () => {
        const [job] = await pool`select status, root_job_id from job where org_id = ${org} and id = ${ids.finished}`;
        expect(job).toMatchObject({ status: 'succeeded', root_job_id: ids.finished });
        const [pr] = await pool`select pr_number from job_pr where org_id = ${org} and root_job_id = ${ids.finished}`;
        expect(pr!.pr_number).toBe(7);
        const events = (
            await pool<{ id: string }[]>`select id::text from notification_event where org_id = ${org} order by id`
        ).map((row) => row.id);
        expect(events).toEqual(finishedEvents);
    });

    it('copies the frozen target branch onto the root of a thread that was running or queued', async () => {
        const rows = await pool<{ id: string; base_branch: string | null }[]>`
            select id, base_branch from job where org_id = ${org} and id in ${pool([ids.queued, ids.running])}
        `;
        expect(rows.map((row) => row.base_branch)).toEqual([TARGET_BRANCH, TARGET_BRANCH]);
        const [plain] = await pool`select base_branch from job where org_id = ${org} and id = ${ids.plain}`;
        expect(plain!.base_branch).toBeNull();
    });

    it('claims the queued job as an ordinary task on its planned base branch', async () => {
        const store = jobSlices(
            {
                sql: pool,
                orgId: org,
                executorConfig: createUserExecutorStore({ sql: pool, orgId: org, ...testSecretDeps(pool) }),
            } as CreateJobStoreDeps,
            claimMethods
        );
        let claimed: Awaited<ReturnType<typeof store.claim>> = null;
        for (let i = 0; i < 10 && claimed?.id !== ids.queued; i++) claimed = await store.claim('w-197', 300);
        expect(claimed?.id).toBe(ids.queued);
        expect(claimed?.baseBranch).toBe(TARGET_BRANCH);
    });

    it('lets the running job finish through the ordinary notification function', async () => {
        await pool`update job set status = 'succeeded', finished_at = now(), lease_token = null
                   where org_id = ${org} and id = ${ids.running}`;
        const kinds = await pool<{ kind: string }[]>`
            select kind from notification_event where org_id = ${org} and job_id = ${ids.running}
        `;
        expect(kinds.map((row) => row.kind)).toEqual(['task.ready']);
    });

    it('notifies a failed head as blocked and failed, with no batch exemption', async () => {
        const id = randomUUID();
        await insertJob(id, 'running');
        await pool`update job set status = 'failed', failure_kind = 'run', finished_at = now(), lease_token = null
                   where org_id = ${org} and id = ${id}`;
        const kinds = await pool<{ kind: string }[]>`
            select kind from notification_event where org_id = ${org} and job_id = ${id} order by kind
        `;
        expect(kinds.map((row) => row.kind)).toEqual(['task.blocked', 'task.failed']);
    });

    it('regroups a batch retention unit per thread, a review with the thread it reviews', async () => {
        const rows = await pool<{ root_job_id: string; unit: string }[]>`
            select root_job_id, unit from thread_expiry where org_id = ${org}
        `;
        const unitOf = (id: string) => rows.find((row) => row.root_job_id === id)?.unit;
        expect(unitOf(ids.finished)).toBe(`thread:${ids.finished}`);
        expect(unitOf(ids.review)).toBe(`thread:${ids.finished}`);
        expect(unitOf(ids.plain)).toBe(`thread:${ids.plain}`);
        expect(rows.some((row) => row.unit.startsWith('batch:'))).toBe(false);
    });
});
