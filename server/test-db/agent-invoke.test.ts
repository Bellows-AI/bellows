import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createAgentStore, snapshotOf } from '../src/db/agents/agent-store.js';
import type { AgentInvokeInput } from '../src/db/agents/agent-invoke.js';
import { agentInvokeMethods } from '../src/db/agents/agent-invoke.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { PlanLimitError } from '../src/db/plan-limits.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { agentWrite } from './fixtures-agents.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, agentInvokeMethods, threadActionMethods, titleMethods);

const ORG = testOrg();
const ALICE = testUser('alice');
const db = useTestDb({ orgs: [ORG], users: [ALICE], max: 4 });

/** The one row of a query that always answers one. */
const one = <T>(rows: readonly T[]): T => rows[0]!;

const enabled = Boolean(process.env.DATABASE_URL);

/** One stored agent and the input the funnel's transaction writes for it; `over` is spread last. */
async function newInput(over: Partial<AgentInvokeInput> = {}) {
    const agents = createAgentStore({ sql: db.sql, orgId: ORG });
    const made = await agents.create(agentWrite(), null);
    if ('refused' in made) throw new Error(`agent refused: ${made.code}`);
    const view = (await agents.get(made.id))!;
    const input: AgentInvokeInput = {
        agentId: view.id,
        agentUpdatedAt: view.updatedAt,
        snapshot: snapshotOf(view, null),
        source: 'api',
        sourceRef: null,
        dedupeKey: `k-${randomUUID()}`,
        fingerprint: 'f1',
        input: {},
        replyTarget: null,
        actor: { kind: 'user', userId: ALICE.id, login: 'alice' },
        createdBy: ALICE.id,
        command: 'Fix it',
        repo: 'acme/web',
        baseBranch: null,
        workflow: null,
        link: null,
        revision: null,
        ...over,
    };
    return { agents, view, input };
}

const count = async (table: string, key: string) => {
    const [row] = await db.sql<{ n: number }[]>`
        select count(*)::int as n from ${db.sql(table)} where org_id = ${ORG}
          and ${table === 'agent_invocation' ? db.sql`dedupe_key = ${key}` : db.sql`true`}
    `;
    return row!.n;
};

describe.skipIf(!enabled)('agent invoke transaction', () => {
    const store = () => jobStoreOf({ sql: db.sql, orgId: ORG });

    it('writes the invocation and an agent task in one transaction', async () => {
        const { input, view } = await newInput({ sourceRef: 'https://github.com/acme/web/actions/runs/1' });
        const result = await store().invokeAgent(input);
        expect(result.kind).toBe('created');
        if (result.kind !== 'created') return;
        const [inv] = await db.sql`
            select * from agent_invocation where org_id = ${ORG} and id = ${result.invocationId}
        `;
        expect(inv).toMatchObject({
            source: 'api',
            source_ref: 'https://github.com/acme/web/actions/runs/1',
            dedupe_key: input.dedupeKey,
            request_fingerprint: 'f1',
            input: {},
            actor: input.actor,
            root_job_id: result.taskId,
        });
        const [job] = await db.sql`select * from job where org_id = ${ORG} and id = ${result.taskId}`;
        expect(job).toMatchObject({
            agent_id: view.id,
            created_by: ALICE.id,
            execution_user_id: view.botUserId,
            executor_scope: 'org',
        });
        expect(job!.agent_snapshot).toMatchObject({ agentId: view.id });
    });

    it('starts one task for concurrent duplicate calls', async () => {
        const { input } = await newInput();
        const results = await Promise.all(Array.from({ length: 8 }, () => store().invokeAgent(input)));
        expect(results.filter((r) => r.kind === 'created')).toHaveLength(1);
        expect(results.filter((r) => r.kind === 'replayed')).toHaveLength(7);
        const created = results.find((r) => r.kind === 'created');
        for (const r of results) {
            expect(r).toMatchObject({
                invocationId: (created as { invocationId: string }).invocationId,
                taskId: (created as { taskId: string }).taskId,
            });
        }
        const { n } = one(
            await db.sql<{ n: number }[]>`
            select count(*)::int as n from agent_invocation where org_id = ${ORG} and agent_id = ${input.agentId}
        `
        );
        const { jobs } = one(
            await db.sql<{ jobs: number }[]>`
            select count(*)::int as jobs from job where org_id = ${ORG} and agent_id = ${input.agentId}
        `
        );
        expect([n, jobs]).toEqual([1, 1]);
    });

    it('refuses a changed payload under a used key', async () => {
        const { input } = await newInput();
        await store().invokeAgent(input);
        const second = await store().invokeAgent({ ...input, fingerprint: 'f2' });
        expect(second).toMatchObject({ kind: 'refused', status: 409, code: 'DEDUPE_KEY_REUSED' });
        expect(await count('agent_invocation', input.dedupeKey)).toBe(1);
    });

    it('keeps the same key under two sources apart', async () => {
        const { input } = await newInput();
        const first = await store().invokeAgent(input);
        const second = await store().invokeAgent({ ...input, source: 'github_action', createdBy: null });
        expect(first.kind).toBe('created');
        expect(second.kind).toBe('created');
        const { n } = one(
            await db.sql<{ n: number }[]>`
            select count(*)::int as n from job where org_id = ${ORG} and agent_id = ${input.agentId}
        `
        );
        expect(n).toBe(2);
    });

    it('leaves no row when the call fails before commit', async () => {
        const { input } = await newInput({ link: { kind: 'github_pr', repo: 'acme/web', number: 5 } });
        const crash = {
            after: async (step: string) => {
                if (step === 'job') throw new Error('crash');
            },
        };
        await expect(store().invokeAgent(input, crash)).rejects.toThrow('crash');
        const { inv, jobs, links } = one(
            await db.sql<{ inv: number; jobs: number; links: number }[]>`
            select (select count(*) from agent_invocation where org_id = ${ORG} and dedupe_key = ${input.dedupeKey})::int as inv,
                   (select count(*) from job where org_id = ${ORG} and agent_id = ${input.agentId})::int as jobs,
                   (select count(*) from agent_thread_link where org_id = ${ORG} and agent_id = ${input.agentId})::int as links
        `
        );
        expect([inv, jobs, links]).toEqual([0, 0, 0]);
        expect((await store().invokeAgent(input)).kind).toBe('created');
    });

    it('rolls the invocation back when the plan limit refuses the task', async () => {
        await db.sql`
            insert into org_plan (org_id, plan, version, max_queued) values (${ORG}, 'free', 1, 1)
            on conflict (org_id) do update set max_queued = 1
        `;
        const first = await newInput();
        expect((await store().invokeAgent(first.input)).kind).toBe('created');
        const { input } = await newInput();
        await expect(store().invokeAgent(input)).rejects.toMatchObject({
            constructor: PlanLimitError,
            limit: 'queued',
        });
        expect(await count('agent_invocation', input.dedupeKey)).toBe(0);
    });

    it('waits for a disable in flight and refuses', async () => {
        const { input } = await newInput();
        let pending: ReturnType<ReturnType<typeof store>['invokeAgent']> | undefined;
        await db.sql.begin(async (tx) => {
            await tx`update agent set enabled = false where org_id = ${ORG} and id = ${input.agentId}`;
            pending = store().invokeAgent(input);
            await new Promise((resolve) => setTimeout(resolve, 100));
        });
        expect(await pending).toMatchObject({ kind: 'refused', status: 409, code: 'AGENT_DISABLED' });
        const { n } = one(
            await db.sql<{ n: number }[]>`
            select count(*)::int as n from job where org_id = ${ORG} and agent_id = ${input.agentId}
        `
        );
        expect(n).toBe(0);
    });

    it('replays a stored invocation after the agent is disabled', async () => {
        const { input, agents } = await newInput();
        const first = await store().invokeAgent(input);
        await agents.setEnabled(input.agentId, false);
        const again = await store().invokeAgent(input);
        expect(first.kind).toBe('created');
        expect(again).toMatchObject({
            kind: 'replayed',
            invocationId: (first as { invocationId: string }).invocationId,
            taskId: (first as { taskId: string }).taskId,
        });
    });

    it('refuses when the agent changed after validation', async () => {
        const { input, agents, view } = await newInput();
        const updated = await agents.update(view.id, agentWrite({ slug: view.slug, name: 'Renamed' }));
        expect(updated).toHaveProperty('id');
        const result = await store().invokeAgent(input);
        expect(result).toMatchObject({ kind: 'refused', status: 409, code: 'AGENT_CHANGED' });
        expect(await count('agent_invocation', input.dedupeKey)).toBe(0);
    });

    it('starts a read-only task of a read-only agent at the revision asked for', async () => {
        const revision = 'a'.repeat(40);
        const { agents, view, input } = await newInput();
        await agents.update(view.id, agentWrite({ access: 'read' }));
        const readOnly = (await agents.get(view.id))!;
        const store = jobStoreOf({ sql: db.sql, orgId: ORG });
        const ready = { ...input, agentUpdatedAt: readOnly.updatedAt, snapshot: snapshotOf(readOnly, null) };
        const rowOf = async (over: Partial<AgentInvokeInput>) => {
            const made = await store.invokeAgent({ ...ready, dedupeKey: `k-${randomUUID()}`, ...over });
            if (made.kind !== 'created') throw new Error(`not created: ${JSON.stringify(made)}`);
            return one(await db.sql`select access, start_revision from job where id = ${made.taskId}`);
        };
        expect(await rowOf({ revision })).toEqual({ access: 'read', start_revision: revision });
        expect(await rowOf({ revision: null })).toEqual({ access: 'read', start_revision: null });
    });

    it('does not bring back the workflow or the access of an agent that became read-only meanwhile', async () => {
        const { agents, view, input } = await newInput();
        const before = await count('job', '');
        await db.sql`select pg_sleep(0.01)`;
        await agents.update(view.id, agentWrite({ access: 'read' }));
        const store = jobStoreOf({ sql: db.sql, orgId: ORG });
        expect(await store.invokeAgent(input)).toMatchObject({ kind: 'refused', code: 'AGENT_CHANGED' });
        expect(await count('job', '')).toBe(before);
    });

    it('allows several invocations on one thread root', async () => {
        const { input } = await newInput();
        const first = await store().invokeAgent(input);
        if (first.kind !== 'created') throw new Error('expected created');
        const second = randomUUID();
        await db.sql`
            insert into agent_invocation (org_id, agent_id, source, dedupe_key, request_fingerprint, input, actor, root_job_id)
            select org_id, agent_id, source, ${`k-${second}`}, 'f2', input, actor, root_job_id
            from agent_invocation where org_id = ${ORG} and id = ${first.invocationId}
        `;
        const [other] = await db.sql<{ id: string }[]>`
            select id from agent_invocation where org_id = ${ORG} and dedupe_key = ${`k-${second}`}
        `;
        const a = await store().invocationOf(input.agentId, first.invocationId);
        const b = await store().invocationOf(input.agentId, other!.id);
        expect(a?.rootJobId).toBe(first.taskId);
        expect(b?.rootJobId).toBe(first.taskId);
    });

    it('writes the source link in the invoke transaction', async () => {
        const { input } = await newInput({ link: { kind: 'github_pr', repo: 'acme/web', number: 7 } });
        const result = await store().invokeAgent(input);
        if (result.kind !== 'created') throw new Error('expected created');
        const [link] =
            await db.sql`select * from agent_thread_link where org_id = ${ORG} and agent_id = ${input.agentId}`;
        expect(link).toMatchObject({
            kind: 'github_pr',
            repo: 'acme/web',
            number: 7,
            root_job_id: result.taskId,
            invocation_id: result.invocationId,
            closed_at: null,
        });
    });

    it('refuses a second open thread and accepts one after the link closed', async () => {
        const link = { kind: 'github_pr', repo: 'acme/web', number: 8 } as const;
        const { input } = await newInput({ link });
        expect((await store().invokeAgent(input)).kind).toBe('created');
        const again = { ...input, dedupeKey: `k-${randomUUID()}` };
        expect(await store().invokeAgent(again)).toMatchObject({
            kind: 'refused',
            status: 409,
            code: 'AGENT_THREAD_OPEN',
        });
        expect(await count('agent_invocation', again.dedupeKey)).toBe(0);
        await db.sql`update agent_thread_link set closed_at = now() where org_id = ${ORG} and agent_id = ${input.agentId}`;
        expect((await store().invokeAgent(again)).kind).toBe('created');
    });

    it('allows one open link per thread at the database', async () => {
        const { input } = await newInput({ link: { kind: 'github_pr', repo: 'acme/web', number: 9 } });
        const result = await store().invokeAgent(input);
        if (result.kind !== 'created') throw new Error('expected created');
        await expect(
            db.sql`
                insert into agent_thread_link (org_id, agent_id, kind, repo, number, root_job_id)
                values (${ORG}, ${input.agentId}, 'github_pr', 'acme/web', 9, ${result.taskId})
            `
        ).rejects.toMatchObject({ constraint_name: 'agent_thread_link_open_uk' });
    });
});
