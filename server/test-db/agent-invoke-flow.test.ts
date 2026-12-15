import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AgentView } from '@factory-ai/core/contract';
import { type InvokeRequest, invokeAgent } from '../src/agents/invoke-agent.js';
import { agentInvokeMethods } from '../src/db/agents/agent-invoke.js';
import { createAgentStore } from '../src/db/agents/agent-store.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import type { WorkflowDefinition } from '../src/db/workflows/workflow-schema.js';
import { createWorkflowStore } from '../src/db/workflows/workflow-store.js';
import { checkParamMap } from '../src/routes/agent-input.js';
import { checkReposVisible } from '../src/routes/helpers.js';
import {
    buildWorkflowSelection,
    validateBaseBranchField,
    validateCommandField,
} from '../src/routes/jobs/job-field-validation.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { agentWrite } from './fixtures-agents.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, agentInvokeMethods, threadActionMethods, titleMethods);

const ORG = testOrg();
const ALICE = testUser('alice');
const db = useTestDb({ orgs: [ORG], users: [ALICE], max: 4 });
const enabled = Boolean(process.env.DATABASE_URL);

const WEB = { owner: 'acme', name: 'web' };
const API = { owner: 'acme', name: 'api' };
let tracked = [WEB, API];
let readError: string | null = null;

const deps = () => ({
    checks: { checkParamMap, checkReposVisible, buildWorkflowSelection, validateCommandField, validateBaseBranchField },
    jobs: jobStoreOf({ sql: db.sql, orgId: ORG }),
    workflows: createWorkflowStore({ sql: db.sql, orgId: ORG }),
    repos: { detail: async () => ({ repos: tracked, error: readError }), invalidate: () => undefined } as never,
});

const agents = () => createAgentStore({ sql: db.sql, orgId: ORG });

/** A stored agent (with its bot) over both repositories, read back as a view. */
async function newAgent(over: Parameters<typeof agentWrite>[0] = {}): Promise<AgentView> {
    const store = agents();
    const made = await store.create(agentWrite({ repos: ['acme/web', 'acme/api'], repo: 'acme/web', ...over }), null);
    if ('refused' in made) throw new Error(`agent refused: ${made.code}`);
    return (await store.get(made.id))!;
}

const req = (agent: AgentView, over: Partial<InvokeRequest> = {}): InvokeRequest => ({
    agent,
    source: 'api',
    sourceRef: null,
    actor: { kind: 'user', userId: ALICE.id, login: 'alice' },
    createdBy: ALICE.id,
    dedupeKey: `k-${randomUUID()}`,
    input: {},
    repo: null,
    baseBranch: null,
    reply: null,
    ...over,
});

const invocationOf = async (id: string) => {
    const [row] = await db.sql`select * from agent_invocation where org_id = ${ORG} and id = ${id}`;
    return row!;
};
const jobOf = async (id: string) => {
    const [row] = await db.sql`select * from job where org_id = ${ORG} and id = ${id}`;
    return row!;
};
const invocationCount = async (agentId: string) => {
    const [row] = await db.sql<{ n: number }[]>`
        select count(*)::int as n from agent_invocation where org_id = ${ORG} and agent_id = ${agentId}
    `;
    return row!.n;
};

const planDefinition = (param: string): WorkflowDefinition => ({
    entry: 'first',
    params: [{ name: param }],
    nodes: [
        {
            name: 'first',
            kind: 'agent',
            session: 'fresh',
            prompt: `Plan: {{command}} ({{param.${param}}})`,
            publish: true,
        },
    ],
    edges: [],
});

describe.skipIf(!enabled)('agent invoke funnel', () => {
    it('refuses a disabled agent and an agent without a bot', async () => {
        const disabled = await newAgent();
        await agents().setEnabled(disabled.id, false);
        const off = await invokeAgent(deps(), req((await agents().get(disabled.id))!));
        expect(off).toMatchObject({ kind: 'refused', status: 409, code: 'AGENT_DISABLED' });
        const view = await newAgent();
        const botless = await invokeAgent(deps(), req({ ...view, botUserId: null }));
        expect(botless).toMatchObject({
            kind: 'refused',
            status: 409,
            code: 'AGENT_MISCONFIGURED',
            message: 'The agent has no bot identity',
        });
        expect(await invocationCount(disabled.id)).toBe(0);
    });

    it('defaults the repo and refuses one outside the allowlist', async () => {
        const agent = await newAgent();
        const defaulted = await invokeAgent(deps(), req(agent));
        const named = await invokeAgent(deps(), req(agent, { repo: 'ACME/API' }));
        const other = await invokeAgent(deps(), req(agent, { repo: 'acme/other' }));
        if (defaulted.kind !== 'created' || named.kind !== 'created') throw new Error('expected created');
        expect((await jobOf(defaulted.taskId)).repo).toBe('acme/web');
        expect((await jobOf(named.taskId)).repo).toBe('acme/api');
        expect(other).toMatchObject({ kind: 'refused', status: 400, code: 'AGENT_REPO_NOT_ALLOWED' });
    });

    it('validates the reply target against the allowlist', async () => {
        const agent = await newAgent();
        const ok = await invokeAgent(deps(), req(agent, { reply: { github_pr: 'acme/web#7' } }));
        if (ok.kind !== 'created') throw new Error('expected created');
        expect((await invocationOf(ok.invocationId)).reply_target).toEqual({ github_pr: 'acme/web#7' });
        for (const reply of [
            { github_pr: 'acme/other#7' },
            { github_pr: 'x' },
            { github_pr: 'acme/web#7', github_issue: 'acme/web#8' },
        ]) {
            expect(await invokeAgent(deps(), req(agent, { reply }))).toMatchObject({
                kind: 'refused',
                status: 400,
                code: 'BAD_REPLY_TARGET',
            });
        }
    });

    it('refuses a reply repository the installation cannot reach and never decides on an unconfirmed read', async () => {
        const agent = await newAgent();
        const reply = { github_pr: 'acme/api#7' };
        tracked = [WEB];
        try {
            expect(await invokeAgent(deps(), req(agent, { reply }))).toMatchObject({
                kind: 'refused',
                status: 400,
                code: 'UNKNOWN_REPO',
            });
            readError = 'installation read failed';
            expect(await invokeAgent(deps(), req(agent, { reply }))).toMatchObject({
                kind: 'refused',
                status: 503,
                code: 'UNAVAILABLE',
            });
        } finally {
            tracked = [WEB, API];
            readError = null;
        }
        expect(await invocationCount(agent.id)).toBe(0);
    });

    it('renders a workflow agent and refuses a removed or incompatible workflow', async () => {
        const workflows = createWorkflowStore({ sql: db.sql, orgId: ORG });
        const made = await workflows.create({
            name: `plan-${randomUUID().slice(0, 8)}`,
            scope: { kind: 'org' },
            definition: planDefinition('area'),
            createdBy: null,
        });
        if ('refused' in made) throw new Error(`workflow refused: ${made.code}`);
        const agent = await newAgent({
            workflowId: made.id,
            paramMap: { area: '{{param.where}}' },
            promptTemplate: 'Look at {{param.issue}}',
            params: [
                { name: 'issue', type: 'string', required: true, untrusted: false },
                { name: 'where', type: 'string', required: false, untrusted: false },
            ],
        });
        const input = { issue: 'x', where: 'main' };
        const first = await invokeAgent(deps(), req(agent, { input }));
        if (first.kind !== 'created') throw new Error(`expected created, got ${JSON.stringify(first)}`);
        const job = await jobOf(first.taskId);
        expect(job.command).toBe('Plan: Look at x (main)');
        expect(job.workflow_id).toBe(made.id);
        expect(job.workflow_snapshot).not.toBeNull();
        const stored = (await workflows.get(made.id))!;
        expect((job.agent_snapshot as { workflow: { definition: unknown } }).workflow.definition).toEqual(
            stored.definition
        );

        const updated = await workflows.update(made.id, { name: stored.name, definition: planDefinition('other') });
        expect(updated).not.toHaveProperty('refused');
        expect(await invokeAgent(deps(), req(agent, { input }))).toMatchObject({
            kind: 'refused',
            status: 409,
            code: 'AGENT_MISCONFIGURED',
        });
        expect(await workflows.remove(made.id)).toBe(true);
        expect(await invokeAgent(deps(), req(agent, { input }))).toMatchObject({
            kind: 'refused',
            status: 409,
            code: 'AGENT_MISCONFIGURED',
        });
    });

    it('validates the Action run url against the allowlist', async () => {
        const agent = await newAgent();
        const good = 'https://github.com/ACME/web/actions/runs/42/attempts/2';
        const created = await invokeAgent(deps(), req(agent, { source: 'github_action', sourceRef: good }));
        if (created.kind !== 'created') throw new Error('expected created');
        expect((await invocationOf(created.invocationId)).source_ref).toBe(good);
        for (const sourceRef of [
            'https://github.com/acme/other/actions/runs/42',
            'http://github.com/acme/web/actions/runs/42',
            'https://github.com/acme/web/actions/runs/abc',
        ]) {
            expect(await invokeAgent(deps(), req(agent, { source: 'github_action', sourceRef }))).toMatchObject({
                kind: 'refused',
                status: 400,
                code: 'BAD_SOURCE_URL',
            });
        }
        expect(await invocationCount(agent.id)).toBe(1);
        const api = await invokeAgent(deps(), req(agent, { source: 'api', sourceRef: null }));
        if (api.kind !== 'created') throw new Error('expected created');
        expect((await invocationOf(api.invocationId)).source_ref).toBeNull();
    });

    it('refuses a prompt that renders empty and a malformed base branch like ordinary creation', async () => {
        const agent = await newAgent({
            promptTemplate: '{{param.issue}}',
            params: [{ name: 'issue', type: 'string', required: false, untrusted: false }],
        });
        for (const issue of ['', '   ']) {
            expect(await invokeAgent(deps(), req(agent, { input: { issue } }))).toMatchObject({
                kind: 'refused',
                status: 400,
                code: 'BAD_AGENT_INPUT',
            });
        }
        expect(
            await invokeAgent(deps(), req(agent, { input: { issue: 'x' }, baseBranch: 'bad..branch' }))
        ).toMatchObject({
            kind: 'refused',
            status: 400,
            code: 'BAD_BASE_BRANCH',
        });
        expect(await invocationCount(agent.id)).toBe(0);
    });
});
