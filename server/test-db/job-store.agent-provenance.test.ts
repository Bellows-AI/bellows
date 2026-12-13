import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createAgentStore, snapshotOf } from '../src/db/agents/agent-store.js';
import type { AgentInvokeInput } from '../src/db/agents/agent-invoke.js';
import { agentInvokeMethods } from '../src/db/agents/agent-invoke.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { agentWrite } from './fixtures-agents.js';
import { mustCreate } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, agentInvokeMethods, threadActionMethods, titleMethods, readMethods);

const ORG = testOrg();
const ALICE = testUser('alice');
const db = useTestDb({ orgs: [ORG], users: [ALICE], max: 4 });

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
        ...over,
    };
    return { agents, view, input };
}

const commentInput = () =>
    newInput({
        source: 'github_comment',
        sourceRef: 'https://github.com/acme/web/pull/7#issuecomment-1',
        replyTarget: { github_pr: 'acme/web#7' },
    });

describe.skipIf(!enabled)('job reads carry the agent of a thread', () => {
    const store = () => jobStoreOf({ sql: db.sql, orgId: ORG });

    it('attaches the agent and its invocation to every row of an agent thread', async () => {
        const { input } = await commentInput();
        const created = await store().invokeAgent(input);
        if (created.kind !== 'created') throw new Error('Expected a created invocation');
        const [row] = await db.sql<{ name: string }[]>`select name from agent where id = ${input.agentId}`;
        const expected = {
            id: input.agentId,
            name: row!.name,
            invocationId: created.invocationId,
            source: 'github_comment',
            sourceRef: 'https://github.com/acme/web/pull/7#issuecomment-1',
            replyTarget: { github_pr: 'acme/web#7' },
        };
        const detail = await store().get(created.taskId);
        expect(detail?.agent).toEqual(expected);
        const rows = (await store().thread(created.taskId)) ?? [];
        expect(rows.length).toBeGreaterThan(0);
        for (const each of rows) expect(each.agent).toEqual(expected);
    });

    it('answers agent null for a task no agent started', async () => {
        const plain = await mustCreate(store().create('plain task', ALICE.id, { repo: null, executor: null }));
        expect((await store().get(plain.id))?.agent).toBeNull();
        const rows = (await store().thread(plain.id)) ?? [];
        expect(rows.length).toBeGreaterThan(0);
        for (const each of rows) expect(each.agent).toBeNull();
    });

    it('reads a reply target that does not parse as null', async () => {
        const { input } = await commentInput();
        const created = await store().invokeAgent(input);
        if (created.kind !== 'created') throw new Error('Expected a created invocation');
        await db.sql`update agent_invocation set reply_target = ${db.sql.json({ nope: 1 })} where id = ${created.invocationId}`;
        const detail = await store().get(created.taskId);
        expect(detail?.agent?.replyTarget).toBeNull();
        expect(detail?.agent?.source).toBe('github_comment');
        expect(detail?.agent?.id).toBe(input.agentId);
    });

    it('reads the earliest invocation of a thread that has several', async () => {
        const { input } = await commentInput();
        const created = await store().invokeAgent(input);
        if (created.kind !== 'created') throw new Error('Expected a created invocation');
        await db.sql`
            insert into agent_invocation (org_id, agent_id, source, dedupe_key, request_fingerprint, actor, root_job_id, created_at)
            select org_id, agent_id, 'api', 'later', 'later', actor, root_job_id, created_at + interval '1 minute'
            from agent_invocation where id = ${created.invocationId}
        `;
        const detail = await store().get(created.taskId);
        expect(detail?.agent?.invocationId).toBe(created.invocationId);
        expect(detail?.agent?.source).toBe('github_comment');
    });
});
