import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AgentWrite } from '@factory-ai/core/contract';
import { createAgentStore } from '../src/db/agents/agent-store.js';
import { createWorkflowStore } from '../src/db/workflows/workflow-store.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob } from './fixtures-jobs.js';

const enabled = Boolean(process.env.DATABASE_URL);

const ORG_A = testOrg();
const ORG_B = testOrg();
const ALICE = testUser('alice');

const db = useTestDb({ orgs: [ORG_A, ORG_B], users: [ALICE] });

/** The smallest definition that passes the validator: one publish-reachable loop of two nodes. */
const definition = {
    entry: 'first',
    params: [],
    nodes: [
        { name: 'first', kind: 'agent', session: 'resume', prompt: 'do {{second.output}}' },
        { name: 'second', kind: 'agent', session: 'fresh', prompt: 'check', publish: true },
    ],
    edges: [
        { from: 'first', to: 'second', when: 'succeeded' },
        { from: 'second', to: 'first', when: { marker: 'DONE' }, max: 2 },
    ],
};

let store: ReturnType<typeof createAgentStore>;
let storeB: ReturnType<typeof createAgentStore>;
let workflows: ReturnType<typeof createWorkflowStore>;

beforeAll(() => {
    if (!enabled) return;
    store = createAgentStore({ sql: db.sql, orgId: ORG_A });
    storeB = createAgentStore({ sql: db.sql, orgId: ORG_B });
    workflows = createWorkflowStore({ sql: db.sql, orgId: ORG_A });
});

const write = (overrides: Partial<AgentWrite> = {}): AgentWrite => ({
    slug: `agent-${randomUUID().slice(0, 8)}`,
    name: 'Triage',
    description: '',
    promptTemplate: 'Look at the issue',
    params: [],
    workflowId: null,
    paramMap: null,
    repos: ['acme/web'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'default',
    skills: [],
    model: null,
    ...overrides,
});

const created = async (w: AgentWrite = write()): Promise<string> => {
    const result = await store.create(w, ALICE.id);
    if (!('id' in result)) throw new Error(`create refused: ${result.message}`);
    return result.id;
};

const rawAgent = (columns: { slug?: string; repos?: string[]; repo?: string; workflowId?: string | null }) =>
    db.sql`
        insert into agent (org_id, slug, name, prompt_template, repos, repo, executor, workflow_id, param_map)
        values (
            ${ORG_A}, ${columns.slug ?? `agent-${randomUUID().slice(0, 8)}`}, 'Raw', 'p',
            ${db.sql.array(columns.repos ?? ['acme/web'])}, ${columns.repo ?? 'acme/web'}, 'default',
            ${columns.workflowId ?? null}, null
        )
    `;

const invocation = (agentId: string, source: string, dedupeKey: string, rootJobId: string | null = null) =>
    db.sql`
        insert into agent_invocation (org_id, agent_id, source, dedupe_key, request_fingerprint, root_job_id)
        values (${ORG_A}, ${agentId}, ${source}, ${dedupeKey}, 'fp', ${rootJobId})
    `;

const jobOf = async (agentId: string): Promise<string> => {
    const jobId = await craftJob({ sql: db.sql, org: ORG_A, author: ALICE.id });
    await db.sql`
        update job set agent_id = ${agentId}, agent_snapshot = '{}'::jsonb where org_id = ${ORG_A} and id = ${jobId}
    `;
    return jobId;
};

describe.skipIf(!enabled)('the agent table', () => {
    it('keeps a slug unique within an organization and lets another organization reuse it', async () => {
        const slug = `triage-${randomUUID().slice(0, 8)}`;
        await created(write({ slug }));

        expect(await store.create(write({ slug }), ALICE.id)).toMatchObject({
            refused: true,
            code: 'AGENT_SLUG_TAKEN',
        });
        expect(await storeB.create(write({ slug }), ALICE.id)).toHaveProperty('id');
    });

    it('refuses a uuid-shaped slug, a default repo outside repos, and a workflow id without a param map', async () => {
        await expect(rawAgent({ slug: randomUUID() })).rejects.toMatchObject({ constraint_name: 'agent_slug_ck' });
        await expect(rawAgent({ repos: ['acme/web'], repo: 'acme/api' })).rejects.toMatchObject({
            constraint_name: 'agent_repos_ck',
        });
        await expect(rawAgent({ workflowId: randomUUID() })).rejects.toMatchObject({
            constraint_name: 'agent_workflow_ck',
        });
    });
});

describe.skipIf(!enabled)('the agent store', () => {
    it('creates an agent enabled by default and reads it back by id, by slug and in the list', async () => {
        const w = write();
        const id = await created(w);

        const view = await store.get(id);
        expect(view).toMatchObject({
            id,
            slug: w.slug,
            name: w.name,
            repos: w.repos,
            repo: w.repo,
            enabled: true,
            botUserId: expect.any(String),
            workflow: null,
            createdBy: ALICE.id,
        });
        expect(await store.getBySlug(w.slug)).toEqual(view);
        expect(await store.getByRef(id)).toEqual(view);
        expect(await store.getByRef(w.slug)).toEqual(view);
        expect((await store.list()).find((a) => a.id === id)).toEqual(view);
    });

    it('refuses a taken slug with AGENT_SLUG_TAKEN on create and on rename', async () => {
        const triage = write({ slug: `triage-${randomUUID().slice(0, 8)}` });
        const review = write({ slug: `review-${randomUUID().slice(0, 8)}` });
        await created(triage);
        const reviewId = await created(review);

        expect(await store.create(write({ slug: triage.slug }), ALICE.id)).toMatchObject({
            refused: true,
            code: 'AGENT_SLUG_TAKEN',
        });
        expect(await store.update(reviewId, { ...review, slug: triage.slug })).toMatchObject({
            refused: true,
            code: 'AGENT_SLUG_TAKEN',
        });
        expect((await store.get(reviewId))?.slug).toBe(review.slug);
    });

    it('updates every field but keeps enabled when the write omits it', async () => {
        const id = await created(write({ enabled: false }));
        const before = await store.get(id);
        const workflow = await workflows.create({
            name: `wf-${randomUUID()}`,
            scope: { kind: 'org' },
            definition,
            createdBy: ALICE.id,
        });
        const workflowId = (workflow as { id: string }).id;
        const next = write({
            name: 'Review',
            description: 'reviews',
            promptTemplate: 'Review {{pr}}',
            params: [{ name: 'pr', type: 'string', required: true, untrusted: false }],
            workflowId,
            paramMap: {},
            repos: ['acme/web', 'acme/api'],
            repo: 'acme/api',
            baseBranch: 'develop',
            executor: 'large',
            skills: ['review'],
            model: 'some-model',
        });

        expect(await store.update(id, next)).toEqual({ id });
        const first = await store.get(id);
        expect(first).toMatchObject({
            slug: next.slug,
            name: 'Review',
            description: 'reviews',
            promptTemplate: 'Review {{pr}}',
            params: next.params,
            workflow: { id: workflowId },
            paramMap: {},
            repos: ['acme/web', 'acme/api'],
            repo: 'acme/api',
            baseBranch: 'develop',
            executor: 'large',
            skills: ['review'],
            model: 'some-model',
            enabled: false,
        });
        expect(first?.updatedAt).not.toBe(before?.updatedAt);

        expect(await store.update(id, { ...next, enabled: true })).toEqual({ id });
        expect((await store.get(id))?.enabled).toBe(true);
    });

    it('stores the access, keeps it when the write omits it, and holds no workflow beside read', async () => {
        const id = await created(write());
        expect((await store.get(id))?.access).toBe('write');
        expect(await store.update(id, write({ access: 'read' }))).toEqual({ id });
        expect((await store.get(id))?.access).toBe('read');
        expect(await store.update(id, write({ name: 'Renamed' }))).toEqual({ id });
        expect(await store.get(id)).toMatchObject({ name: 'Renamed', access: 'read', workflow: null });
        const withWorkflow = write({ workflowId: randomUUID(), paramMap: {} });
        expect(await store.update(id, withWorkflow)).toMatchObject({ refused: true, code: 'BAD_WORKFLOW' });
        expect(await store.create({ ...withWorkflow, slug: 'other', access: 'read' }, null)).toMatchObject({
            refused: true,
            code: 'BAD_WORKFLOW',
        });
        expect((await store.get(id))?.access).toBe('read');
        const readOnly = await created(write({ access: 'read' }));
        expect((await store.get(readOnly))?.access).toBe('read');
        // Becoming read-only drops the workflow it had.
        const flowing = await created(write({ workflowId: randomUUID(), paramMap: {} }));
        expect(await store.update(flowing, write({ access: 'read' }))).toEqual({ id: flowing });
        const [row] = await db.sql`select workflow_id, param_map from agent where id = ${flowing}`;
        expect(row).toEqual({ workflow_id: null, param_map: null });
    });

    it('never returns another organization agent', async () => {
        const w = write();
        const id = await created(w);

        expect(await storeB.get(id)).toBeNull();
        expect(await storeB.getByRef(id)).toBeNull();
        expect(await storeB.getByRef(w.slug)).toBeNull();
        expect(await storeB.list()).toEqual([]);
    });

    it('refuses to remove an agent a task or an invocation references and removes an unreferenced one', async () => {
        const byJob = await created();
        const byInvocation = await created();
        const unreferenced = await created();
        await jobOf(byJob);
        await invocation(byInvocation, 'api', randomUUID());

        expect(await store.remove(byJob)).toBe('in_use');
        expect(await store.remove(byInvocation)).toBe('in_use');
        expect(await store.get(byJob)).not.toBeNull();
        expect(await store.get(byInvocation)).not.toBeNull();
        expect(await store.remove(unreferenced)).toBe('removed');
        expect(await store.get(unreferenced)).toBeNull();
        expect(await store.remove(randomUUID())).toBe('not_found');
    });

    it('resolves an organization-level workflow only', async () => {
        const make = async (scope: Parameters<typeof workflows.create>[0]['scope']) => {
            const result = await workflows.create({
                name: `wf-${randomUUID()}`,
                scope,
                definition,
                createdBy: ALICE.id,
            });
            return (result as { id: string }).id;
        };
        const orgLevel = await make({ kind: 'org' });
        const userLevel = await make({ kind: 'user', userId: ALICE.id });
        const repoLevel = await make({ kind: 'repo', owner: 'acme', name: 'web' });

        expect((await workflows.getOrgLevel(orgLevel))?.id).toBe(orgLevel);
        expect(await workflows.getOrgLevel(userLevel)).toBeNull();
        expect(await workflows.getOrgLevel(repoLevel)).toBeNull();
    });

    it('reports a deleted workflow as a null name', async () => {
        const workflow = await workflows.create({
            name: `wf-${randomUUID()}`,
            scope: { kind: 'org' },
            definition,
            createdBy: ALICE.id,
        });
        const workflowId = (workflow as { id: string }).id;
        const id = await created(write({ workflowId, paramMap: {} }));
        expect((await store.get(id))?.workflow?.name).not.toBeNull();

        expect(await workflows.remove(workflowId)).toBe(true);
        expect((await store.get(id))?.workflow).toEqual({ id: workflowId, name: null });
    });
});

describe.skipIf(!enabled)('the agent invocation table', () => {
    it('keeps a dedupe key unique per agent and source', async () => {
        const agentA = await created();
        const agentB = await created();
        const key = randomUUID();
        await invocation(agentA, 'api', key);

        await expect(invocation(agentA, 'api', key)).rejects.toMatchObject({
            constraint_name: 'agent_invocation_dedupe_uk',
        });
        await expect(invocation(agentA, 'github_action', key)).resolves.toBeDefined();
        await expect(invocation(agentB, 'api', key)).resolves.toBeDefined();
    });

    it('refuses an unknown invocation source', async () => {
        const agentId = await created();
        await expect(invocation(agentId, 'slack', randomUUID())).rejects.toMatchObject({
            constraint_name: 'agent_invocation_source_ck',
        });
        for (const source of ['api', 'github_action', 'github_comment', 'ui', 'linear_comment']) {
            await expect(invocation(agentId, source, randomUUID())).resolves.toBeDefined();
        }
    });

    it('deletes the invocation with the task it started', async () => {
        const agentId = await created();
        const jobId = await craftJob({ sql: db.sql, org: ORG_A, author: ALICE.id });
        const withJob = randomUUID();
        const withoutJob = randomUUID();
        await invocation(agentId, 'api', withJob, jobId);
        await invocation(agentId, 'api', withoutJob);

        await db.sql`delete from job where org_id = ${ORG_A} and id = ${jobId}`;

        const keys = await db.sql<{ dedupe_key: string }[]>`
            select dedupe_key from agent_invocation where org_id = ${ORG_A} and agent_id = ${agentId}
        `;
        expect(keys.map((r) => r.dedupe_key)).toEqual([withoutJob]);
    });

    it('allows several invocations to name one task', async () => {
        const agentId = await created();
        const jobId = await jobOf(agentId);
        await invocation(agentId, 'api', randomUUID(), jobId);
        await invocation(agentId, 'api', randomUUID(), jobId);

        const [row] = await db.sql<{ count: number }[]>`
            select count(*)::int as count from agent_invocation where org_id = ${ORG_A} and root_job_id = ${jobId}
        `;
        expect(row?.count).toBe(2);
    });
});
