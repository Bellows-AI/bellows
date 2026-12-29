import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { AgentView, AgentWrite } from '@factory-ai/core/contract';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { createAgentStore, snapshotOf, type AgentSnapshot } from '../src/db/agents/agent-store.js';
import { createWorkflowStore } from '../src/db/workflows/workflow-store.js';
import type { WorkflowDefinition } from '../src/db/workflows/workflow-schema.js';
import { useTestDb } from './harness.js';
import { testOrg } from './fixtures-accounts.js';
import { expireLease, mustCreate } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

const enabled = Boolean(process.env.DATABASE_URL);

let sql: Sql;
let store: JobSlices;
let agents: ReturnType<typeof createAgentStore>;
let workflows: ReturnType<typeof createWorkflowStore>;

const ORG = testOrg();
const WORKER = 'worker-1';

const db = useTestDb({ orgs: [ORG], max: 8 });

/** The smallest definition that passes the validator: one publish-reachable loop of two nodes. */
const definition: WorkflowDefinition = {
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

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
    agents = createAgentStore({ sql, orgId: ORG });
    workflows = createWorkflowStore({ sql, orgId: ORG });
});

const write = (): AgentWrite => ({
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
});

/** One stored agent and its frozen snapshot, the pair a root row carries. */
async function newAgent(): Promise<{ id: string; snapshot: AgentSnapshot }> {
    const created = await agents.create(write(), null);
    expect(created).toHaveProperty('id');
    const view = await agents.get((created as { id: string }).id);
    expect(view).not.toBeNull();
    return { id: view!.id, snapshot: snapshotOf(view!, null) };
}

type AgentColumns = { agent_id: string | null; agent_snapshot: unknown };

async function agentColumns(id: string): Promise<AgentColumns> {
    const [row] = await sql<AgentColumns[]>`select agent_id, agent_snapshot from job where id = ${id}`;
    return row!;
}

/** Claims the board's oldest claimable row and reports it, the way a driver would. */
async function runNext(status: 'succeeded' | 'failed', output: string | null): Promise<Claim> {
    const claim = await store.claim(WORKER, 60);
    expect(claim).not.toBeNull();
    const held = claim as Claim;
    await store.complete(held.id, held.leaseToken, {
        status,
        exitCode: status === 'succeeded' ? 0 : 1,
        output,
    });
    return held;
}

describe.skipIf(!enabled)('a task carries its agent', () => {
    it('writes the agent id and snapshot on the root row and nothing on a plain task', async () => {
        const agent = await newAgent();
        const work = await mustCreate(store.create('work', null, { repo: null, executor: null, agent }));
        const plain = await mustCreate(store.create('plain', null, { repo: null, executor: null }));

        expect(await agentColumns(work.id)).toEqual({ agent_id: agent.id, agent_snapshot: agent.snapshot });
        expect(await agentColumns(plain.id)).toEqual({ agent_id: null, agent_snapshot: null });
    });

    it('copies the agent onto a follow-up', async () => {
        const agent = await newAgent();
        const root = await mustCreate(store.create('work', null, { repo: null, executor: null, agent }));
        const held = await runNext('succeeded', 'done');
        expect(held.id).toBe(root.id);

        const child = await store.createFollowUp(root.id, 'more', null);
        expect(child).toHaveProperty('id');
        expect(await agentColumns((child as { id: string }).id)).toEqual({
            agent_id: agent.id,
            agent_snapshot: agent.snapshot,
        });
    });

    it('copies the agent onto a retry', async () => {
        const agent = await newAgent();
        const root = await mustCreate(store.create('work', null, { repo: null, executor: null, agent }));
        const held = await runNext('failed', null);
        expect(held.id).toBe(root.id);

        const retry = await store.createRetry(root.id, null);
        expect(retry).toHaveProperty('id');
        expect(await agentColumns((retry as { id: string }).id)).toEqual({
            agent_id: agent.id,
            agent_snapshot: agent.snapshot,
        });
    });

    it('copies the agent onto a workflow successor', async () => {
        const agent = await newAgent();
        const name = `walk-${randomUUID().slice(0, 8)}`;
        const created = await workflows.create({ name, scope: { kind: 'org' }, definition, createdBy: null });
        expect(created).toHaveProperty('id');
        const root = await mustCreate(
            store.create('work', null, {
                repo: null,
                executor: null,
                workflow: {
                    id: (created as { id: string }).id,
                    name,
                    node: definition.entry,
                    snapshot: definition,
                    params: {},
                },
                agent,
            })
        );
        const held = await runNext('succeeded', 'first done');
        expect(held.id).toBe(root.id);

        const rows = await sql<AgentColumns[]>`
            select agent_id, agent_snapshot from job where root_job_id = ${root.id} and workflow_node = 'second'
        `;
        expect(rows).toEqual([{ agent_id: agent.id, agent_snapshot: agent.snapshot }]);
    });

    it('refuses an agent id without a snapshot', async () => {
        const agent = await newAgent();
        const plain = await mustCreate(store.create('plain', null, { repo: null, executor: null }));

        await expect(sql`update job set agent_id = ${agent.id} where id = ${plain.id}`).rejects.toThrow(
            /job_agent_pair_ck/
        );
        await expect(sql`update job set agent_snapshot = '{}'::jsonb where id = ${plain.id}`).rejects.toThrow(
            /job_agent_pair_ck/
        );
    });

    it('keeps the agent columns when an expired lease is taken over', async () => {
        const agent = await newAgent();
        const root = await mustCreate(store.create('work', null, { repo: null, executor: null, agent }));
        const first = await store.claim(WORKER, 60);
        expect(first?.id).toBe(root.id);
        await expireLease(sql, root.id);

        const second = await store.claim('worker-2', 60);
        expect(second).not.toBeNull();
        expect(second!.id).toBe(root.id);
        expect(await agentColumns(root.id)).toEqual({ agent_id: agent.id, agent_snapshot: agent.snapshot });
    });
});

describe('the agent snapshot', () => {
    const AGENT_ID = randomUUID();
    const WORKFLOW_ID = randomUUID();
    const view = (workflow: AgentView['workflow'], paramMap: AgentView['paramMap']): AgentView => ({
        id: AGENT_ID,
        slug: 'triage',
        name: 'Triage',
        description: 'Sorts issues',
        promptTemplate: 'Look at {{issue}}',
        params: [{ name: 'issue', type: 'string', required: true, untrusted: false }],
        workflow,
        paramMap,
        repos: ['acme/web'],
        repo: 'acme/web',
        baseBranch: 'main',
        executor: 'default',
        skills: ['review'],
        model: null,
        botUserId: null,
        access: 'write',
        enabled: true,
        createdBy: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const record = { id: WORKFLOW_ID, name: 'walk', definition };

    it('freezes the agent and its workflow into a versioned snapshot', () => {
        const withWorkflow = view({ id: WORKFLOW_ID, name: 'walk' }, { issue: 'issue' });
        expect(snapshotOf(withWorkflow, record)).toEqual({
            version: 1,
            agentId: AGENT_ID,
            slug: 'triage',
            name: 'Triage',
            promptTemplate: 'Look at {{issue}}',
            params: withWorkflow.params,
            workflow: { id: WORKFLOW_ID, name: 'walk', definition, paramMap: { issue: 'issue' } },
            repos: ['acme/web'],
            repo: 'acme/web',
            baseBranch: 'main',
            executor: 'default',
            executorScope: 'org',
            skills: ['review'],
            model: null,
            botUserId: null,
        });
        expect(snapshotOf(view(null, null), null).workflow).toBeNull();
    });

    it('refuses a snapshot whose workflow does not match the agent', () => {
        const message = 'agent snapshot: workflow does not match the agent';
        expect(() => snapshotOf(view({ id: WORKFLOW_ID, name: 'walk' }, { issue: 'issue' }), null)).toThrow(message);
        expect(() => snapshotOf(view(null, null), record)).toThrow(message);
    });
});
