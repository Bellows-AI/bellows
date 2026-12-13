import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import type { AgentWrite } from '@factory-ai/core/contract';
import { createAgentStore, snapshotOf } from '../src/db/agents/agent-store.js';

/** A valid agent body; a fresh slug per call unless named. */
export const agentWrite = (over: Partial<AgentWrite> = {}): AgentWrite => ({
    slug: `a-${randomUUID().slice(0, 8)}`,
    name: 'Triage',
    description: '',
    promptTemplate: 'Look at it',
    params: [],
    workflowId: null,
    paramMap: null,
    repos: ['acme/web'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'default',
    skills: [],
    model: null,
    enabled: undefined,
    ...over,
});

/** An agent made through the store (so with its bot): its id, bot, view and the snapshot a task carries. */
export async function newAgent(sql: Sql, orgId: string, over: Partial<AgentWrite> = {}) {
    const store = createAgentStore({ sql, orgId });
    const made = await store.create(agentWrite(over), null);
    if ('refused' in made) throw new Error(`agent refused: ${made.code}`);
    const view = (await store.get(made.id))!;
    return { store, id: made.id, botUserId: view.botUserId!, view, snapshot: snapshotOf(view, null) };
}
