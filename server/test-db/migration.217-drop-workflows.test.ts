import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { assertTestDatabase } from './harness.js';
import { randomGithubId } from './fixtures-accounts.js';

/**
 * 217 removes workflows. A stored definition, a wait and a round are deleted; a job that walked a workflow stays an
 * ordinary task without the snapshot, node, params and mode; a thread parked on a workflow wait rests as it was; an
 * agent that used a workflow is kept without it. The functions that read the schema keep their ordinary behaviour.
 */
const url = process.env.DATABASE_URL;
if (url) assertTestDatabase(url);
const enabled = Boolean(url);

const VERSION = '217_drop_workflows.sql';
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
    plain: randomUUID(),
    asking: randomUUID(),
    waiting: randomUUID(),
    walked: randomUUID(),
    parked: randomUUID(),
    running: randomUUID(),
};
const awaited = randomUUID();
let userId = '';
let agentPlain = '';
let agentWorkflow = '';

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
            ...(status === 'succeeded' || status === 'failed' ? { finished_at: new Date() } : {}),
            ...extra,
        } as never)}
    `;

const columns = async (table: string): Promise<string[]> =>
    (
        await pool<{ c: string }[]>`
            select column_name as c from information_schema.columns
            where table_schema = ${schema} and table_name = ${table}
        `
    ).map((row) => row.c);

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

    const [workflow] = await pool<{ id: string }[]>`
        insert into workflow (org_id, name, definition) values (${org}, 'review-loop', '{"nodes":[]}'::jsonb)
        returning id
    `;
    const agent = (slug: string, extra: Record<string, unknown> = {}) =>
        pool<{ id: string }[]>`
            insert into agent ${pool({
                org_id: org,
                slug,
                name: slug,
                prompt_template: 'p',
                repos: ['acme/app'],
                repo: 'acme/app',
                executor: 'shared',
                ...extra,
            } as never)}
            returning id
        `;
    agentPlain = (await agent('plain'))[0]!.id;
    agentWorkflow = (await agent('flow', { workflow_id: workflow!.id, param_map: pool.json({ a: 'b' }) }))[0]!.id;

    // Ordinary work: a finished task with its PR, a task with a pending question, a task waiting for another request.
    await insertJob(ids.plain, 'succeeded');
    await pool`insert into job_pr (org_id, root_job_id, repo, pr_number, pr_url, head_branch, base_branch)
               values (${org}, ${ids.plain}, 'acme/app', 7, 'https://example.test/pr/7', 'h', 'main')`;
    await insertJob(ids.asking, 'running', { lease_token: randomUUID() });
    await pool`insert into job_question (org_id, job_id, question_id, attempt, lease_token, questions)
               select org_id, id, 'q1', 1, lease_token, '[{"question":"which one?"}]'::jsonb
               from job where org_id = ${org} and id = ${ids.asking}`;
    await insertJob(ids.waiting, 'succeeded', { request_job_id: ids.waiting });
    await pool`insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
               values (${org}, ${ids.waiting}, ${ids.waiting}, ${ids.waiting}, ${[awaited]}::uuid[], 'all',
                       now() + interval '1 day')`;
    await insertJob(ids.running, 'running');

    // A thread that walked a workflow, and one parked on a workflow wait (its step failed and re-parked).
    await insertJob(ids.walked, 'succeeded', {
        mode: 'workflow',
        workflow_id: workflow!.id,
        workflow_name: 'review-loop',
        workflow_node: 'fix',
        workflow_snapshot: pool.json({ nodes: [{ name: 'fix', agent: true }] }),
        workflow_params: pool.json({ a: 1 }),
    });
    await insertJob(ids.parked, 'failed', {
        mode: 'workflow',
        workflow_name: 'review-loop',
        workflow_node: 'wait-review',
    });
    await pool`insert into workflow_wait (org_id, root_job_id, reason, repo, pr_number)
               values (${org}, ${ids.parked}, 'wait-review', 'acme/app', 9)`;
    await pool`insert into workflow_round (org_id, root_job_id, workflow_node, round, repo, pr_number, command,
                                           parent_job_id)
               values (${org}, ${ids.parked}, 'wait-review', 1, 'acme/app', 9, 'work', ${ids.parked})`;
    await pool`insert into github_delivery (delivery_id, event, action, repo, pr_number)
               values ('d1', 'pull_request', 'closed', 'acme/app', 9)`;

    await pool`insert into pr_follow (org_id, repo, pr_number) values (${org}, 'acme/app', 7)`;
    await pool`insert into notification_subscription (org_id, connector_kind, connector_config, event_kinds, workflows, secret_ref, secret_version,
                                                      enabled)
               values (${org}, 'webhook', '{}'::jsonb, ${['task.ready']}, ${['review-loop']}, 'ref', 'v1', true)`;
    for (const action of ['follow-up', 'wait-poke', 'wait-cancel']) {
        await pool`insert into notification_event (org_id, id, kind, job_id, root_job_id, command, workflow, action)
                   values (${org}, ${randomUUID()}, 'task.admin_action', ${ids.plain}, ${ids.plain}, 'work',
                           'review-loop', ${action})`;
    }
    for (const phase of ['gates', 'post', 'publish']) {
        await pool`insert into job_phase_checkpoint (org_id, job_id, run_claim_seq, phase, claim_seq, result)
                   values (${org}, ${ids.running}, 1, ${phase}, 1, '{}'::jsonb)`;
    }

    await pool.unsafe(readFileSync(new URL(VERSION, DIR), 'utf8'));
});

afterAll(async () => {
    if (!enabled) return;
    await pool.end();
    await admin.unsafe(`drop schema ${schema} cascade`);
    await admin.end();
});

describe.runIf(enabled)('217: workflows are dropped', () => {
    it('drops the tables and the columns', async () => {
        for (const table of ['workflow', 'workflow_round', 'workflow_wait', 'github_delivery']) {
            expect(await columns(table)).toEqual([]);
        }
        const job = await columns('job');
        for (const gone of [
            'mode',
            'workflow_id',
            'workflow_name',
            'workflow_node',
            'workflow_snapshot',
            'workflow_params',
        ]) {
            expect(job).not.toContain(gone);
        }
        const agent = await columns('agent');
        expect(agent).not.toContain('workflow_id');
        expect(agent).not.toContain('param_map');
        expect(await columns('notification_event')).not.toContain('workflow');
        expect(await columns('notification_subscription')).not.toContain('workflows');
    });

    it('leaves no function that names a dropped relation or column', async () => {
        const rows = await pool<{ n: string }[]>`
            select p.proname as n from pg_proc p join pg_namespace s on s.oid = p.pronamespace
            where s.nspname = ${schema} and p.prokind = 'f' and p.prosrc ~* 'workflow|github_delivery'
        `;
        expect(rows).toEqual([]);
    });

    it('deletes a workflow wait and round: the thread rests as the finished task it was', async () => {
        const [job] =
            await pool`select status, root_job_id, done_at from job where org_id = ${org} and id = ${ids.parked}`;
        expect(job).toMatchObject({ status: 'failed', root_job_id: ids.parked, done_at: null });
    });

    it('keeps a job that walked a workflow as an ordinary task', async () => {
        const [job] =
            await pool`select status, root_job_id, command from job where org_id = ${org} and id = ${ids.walked}`;
        expect(job).toMatchObject({ status: 'succeeded', root_job_id: ids.walked, command: 'work' });
    });

    it('keeps an agent that used a workflow, without the workflow', async () => {
        const rows = await pool<{ id: string; access: string }[]>`
            select id, access from agent where org_id = ${org} order by slug
        `;
        expect(rows.map((row) => row.id).sort()).toEqual([agentPlain, agentWorkflow].sort());
        await pool`update agent set access = 'read' where org_id = ${org} and id = ${agentWorkflow}`;
        await expect(pool`update agent set access = 'all' where id = ${agentWorkflow}`).rejects.toThrow(
            'agent_access_ck'
        );
    });

    it('keeps ordinary tasks, PR links, questions, task waits and follows', async () => {
        const [pr] = await pool`select pr_number from job_pr where org_id = ${org} and root_job_id = ${ids.plain}`;
        expect(pr!.pr_number).toBe(7);
        const [question] = await pool`select state from job_question where org_id = ${org} and job_id = ${ids.asking}`;
        expect(question!.state).toBe('pending');
        const [wait] =
            await pool`select state from task_wait where org_id = ${org} and request_job_id = ${ids.waiting}`;
        expect(wait!.state).toBe('pending');
        expect(await pool`select 1 from pr_follow where org_id = ${org} and pr_number = 7`).toHaveLength(1);
        expect(await pool`select 1 from notification_subscription where org_id = ${org}`).toHaveLength(1);
    });

    it('deletes the wait pokes and cancels, keeps the follow-up, and narrows the action check', async () => {
        const rows = await pool<{ action: string }[]>`
            select action from notification_event where org_id = ${org} and kind = 'task.admin_action'
        `;
        expect(rows.map((row) => row.action)).toEqual(['follow-up']);
        await expect(
            pool`insert into notification_event (org_id, id, kind, job_id, root_job_id, command, action)
                 values (${org}, ${randomUUID()}, 'task.admin_action', ${ids.plain}, ${ids.plain}, 'work', 'wait-poke')`
        ).rejects.toThrow('notification_event_action_check');
    });

    it('deletes the removed post checkpoint phase and refuses it', async () => {
        const rows = await pool<{ phase: string }[]>`
            select phase from job_phase_checkpoint where org_id = ${org} and job_id = ${ids.running} order by phase
        `;
        expect(rows.map((row) => row.phase)).toEqual(['gates', 'publish']);
        await expect(
            pool`insert into job_phase_checkpoint (org_id, job_id, run_claim_seq, phase, claim_seq, result)
                 values (${org}, ${ids.running}, 1, 'post', 1, '{}'::jsonb)`
        ).rejects.toThrow('job_phase_checkpoint_phase_check');
    });

    it('settles a run through the ordinary notification function', async () => {
        await pool`update job set status = 'succeeded', finished_at = now() where org_id = ${org} and id = ${ids.running}`;
        const kinds = await pool<{ kind: string }[]>`
            select kind from notification_event where org_id = ${org} and job_id = ${ids.running}
        `;
        expect(kinds.map((row) => row.kind)).toEqual(['task.ready']);
    });

    it('still holds a run that ended to wait back from task.ready', async () => {
        expect(
            await pool`select 1 from notification_event where org_id = ${org} and job_id = ${ids.waiting}
                       and kind = 'task.ready'`
        ).toHaveLength(0);
        await pool`update task_wait set state = 'cancelled', cancel_reason = 'closed', settled_at = now()
                   where org_id = ${org} and request_job_id = ${ids.waiting}`;
        const [row] = await pool<{ producer: string | null }[]>`
            select request_result_producer(${org}, ${ids.waiting}) as producer
        `;
        expect(row!.producer).toBeNull();
    });
});
