import { randomUUID } from 'node:crypto';
import { AGENT_SLUG, type AgentView } from '@factory-ai/core/contract';
import type { AgentReplyFacts, AgentReplyStore } from '../src/agent-replies/reply-store.js';
import type { AgentInvocationRow, AgentInvokeInput, AgentInvokeResult } from '../src/db/agents/agent-invoke.js';
import type { AgentStore } from '../src/db/agents/agent-store.js';
import { UUID } from '../src/identifiers.js';
import type { OrgRuntime } from '../src/orgs.js';

/** In-memory doubles of the agent, invocation and reply stores the invoke routes read; the SQL is the database suites'. */

export const NOW = '2026-12-13T00:00:00.000Z';

/** A stored agent with a bot, enabled, declaring one string parameter `issue`. */
export const agentViewOf = (over: Partial<AgentView> = {}): AgentView => ({
    id: randomUUID(),
    slug: 'triage',
    name: 'Triage',
    description: '',
    promptTemplate: 'Look at {{param.issue}}',
    params: [{ name: 'issue', type: 'string', required: true, untrusted: false }],
    workflow: null,
    paramMap: null,
    repos: ['acme/web', 'acme/api'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'default',
    skills: [],
    model: null,
    botUserId: randomUUID(),
    access: 'write',
    enabled: true,
    createdBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
});

/** `get`, `getBySlug` and `getByRef` over the given views. */
export function stubInvokeAgents(...views: AgentView[]) {
    const stub = {
        async get(id: string) {
            return views.find((v) => v.id === id) ?? null;
        },
        async getBySlug(slug: string) {
            return views.find((v) => v.slug === slug) ?? null;
        },
        async getByRef(ref: string) {
            if (UUID.test(ref)) return stub.get(ref);
            return AGENT_SLUG.test(ref) ? stub.getBySlug(ref) : null;
        },
    };
    return stub as unknown as AgentStore;
}

interface StoredInvocation extends AgentInvocationRow {
    dedupeKey: string;
    fingerprint: string;
}

/** The invocation store over arrays: dedupe by `(agent, source, key)` and keyset paging newest first. */
export function stubInvokeJobs() {
    const rows: StoredInvocation[] = [];
    const stub = {
        invoked: [] as AgentInvokeInput[],
        rows,
        /** A stored invocation, as a read sees it; `rootJobId` defaults to a fresh task id. */
        seed(agentId: string, over: Partial<StoredInvocation> = {}): StoredInvocation {
            const row: StoredInvocation = {
                id: randomUUID(),
                agentId,
                source: 'api',
                sourceRef: null,
                rootJobId: randomUUID(),
                createdAt: new Date(Date.parse(NOW) + rows.length * 1000).toISOString(),
                dedupeKey: `seed-${randomUUID()}`,
                fingerprint: 'seed',
                ...over,
            };
            rows.push(row);
            return row;
        },
        async invokeAgent(input: AgentInvokeInput): Promise<AgentInvokeResult> {
            const seen = rows.find(
                (r) => r.agentId === input.agentId && r.source === input.source && r.dedupeKey === input.dedupeKey
            );
            if (seen) {
                return seen.fingerprint === input.fingerprint
                    ? { kind: 'replayed', invocationId: seen.id, taskId: seen.rootJobId as string }
                    : { kind: 'refused', status: 409, code: 'DEDUPE_KEY_REUSED', message: 'reused' };
            }
            stub.invoked.push(input);
            const row = stub.seed(input.agentId, {
                source: input.source,
                sourceRef: input.sourceRef,
                dedupeKey: input.dedupeKey,
                fingerprint: input.fingerprint,
            });
            return { kind: 'created', invocationId: row.id, taskId: row.rootJobId as string };
        },
        async invocationByKey(agentId: string, source: string, dedupeKey: string) {
            const row = rows.find((r) => r.agentId === agentId && r.source === source && r.dedupeKey === dedupeKey);
            return row ? { invocationId: row.id, taskId: row.rootJobId, fingerprint: row.fingerprint } : null;
        },
        async invocationOf(agentId: string, invocationId: string) {
            return rows.find((r) => r.agentId === agentId && r.id === invocationId) ?? null;
        },
        async invocationsOf(agentId: string, { limit, before }: { limit: number; before: string | null }) {
            const newestFirst = rows.filter((r) => r.agentId === agentId).reverse();
            const from = before === null ? 0 : newestFirst.findIndex((r) => r.id === before) + 1;
            return newestFirst.slice(from, from + limit);
        },
    };
    return stub as unknown as NonNullable<OrgRuntime['jobs']> & typeof stub;
}

/** `facts` answering a succeeded thread with a summary and a pull request, and one delivered reply state. */
export function stubInvokeReplies(prUrl = 'https://github.com/acme/web/pull/3') {
    const delivered = (invocationId: string) => ({
        invocationId,
        state: 'delivered' as const,
        version: 2,
        postedVersion: 2,
        commentUrl: 'https://github.com/acme/web/pull/3#issuecomment-1',
        error: null,
        updatedAt: NOW,
    });
    const stub = {
        async facts(invocationId: string): Promise<AgentReplyFacts> {
            return {
                agentName: 'Triage',
                rootJobId: invocationId,
                head: { status: 'succeeded', failureKind: null },
                questionOpen: false,
                continues: false,
                summary: 'Done',
                questions: [],
                prUrl,
            };
        },
        async states(ids: readonly string[]) {
            return new Map(ids.map((id) => [id, delivered(id)]));
        },
    };
    return stub as unknown as AgentReplyStore;
}
