import { CONTENT_TYPE_HEADER, IDEMPOTENCY_KEY_HEADER, JSON_CONTENT_TYPE } from './http.js';
import { BoardError, MALFORMED_RESPONSE_CODE } from './transport.js';

/**
 * The agent routes of the board client: `GET /api/agents` and the invoke routes. The types are a
 * display client's view of the board's wire contract, copied — this package imports nothing from
 * core or server. `AgentView` is camelCase; the invoke wire is snake_case.
 */

const HTTP_OK = 200;

export interface AgentParamView {
    name: string;
    type: string;
    required: boolean;
    description?: string;
    untrusted?: boolean;
    values?: string[];
}

export interface AgentView {
    id: string;
    slug: string;
    name: string;
    description: string;
    enabled: boolean;
    /** `read`: its tasks write nothing outside their checkout. Absent from a board that does not know it. */
    access?: 'write' | 'read';
    repo: string;
    repos: string[];
    baseBranch: string | null;
    executor: string;
    model: string | null;
    skills: string[];
    workflow: { id: string; name: string | null } | null;
    params: AgentParamView[];
}

/** The invoke body: only what the person gave, and the key that makes a repeat safe. */
export interface AgentInvokeBody {
    input?: Record<string, unknown>;
    repo?: string;
    base_branch?: string;
    dedupe_key: string;
}

export interface AgentInvokeAccepted {
    invocation_id: string;
    task_id: string;
    url: string | null;
    replayed?: true;
    ignored_keys?: string[];
}

export interface AgentReplyView {
    state: string;
    comment_url: string | null;
    error: string | null;
    version: number;
    posted_version: number;
    updated_at: string;
}

/** `status` is the board's word (`queued`, `running`, `succeeded`, `failed`, `blocked`, `question`, `canceled`); a word this client does not know is kept as is. */
export interface AgentInvocationView {
    invocation_id: string;
    agent_id: string;
    status: string;
    source: string;
    task_id: string | null;
    url: string | null;
    summary: string | null;
    pr_url: string | null;
    reply: AgentReplyView | null;
    created_at: string;
}

export interface AgentInvocationPage {
    invocations: AgentInvocationView[];
    next_before: string | null;
}

export interface AgentRoutes {
    listAgents(): Promise<AgentView[]>;
    invokeAgent(ref: string, body: AgentInvokeBody): Promise<AgentInvokeAccepted>;
    listAgentInvocations(
        ref: string,
        page: { limit?: number | undefined; before?: string | undefined }
    ): Promise<AgentInvocationPage>;
    getAgentInvocation(ref: string, invocationId: string): Promise<AgentInvocationView>;
}

/** One agent's route prefix; the ref is a uuid or a slug, encoded so it can never add a path segment. */
const agentPath = (ref: string): string => `/api/agents/${encodeURIComponent(ref)}`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** An answer that is not the shape this client reads is a malformed answer, never a guess. */
function malformed(path: string): BoardError {
    return new BoardError(`${path} answered something this client cannot read`, HTTP_OK, MALFORMED_RESPONSE_CODE);
}

const isInvocation = (value: unknown): value is AgentInvocationView =>
    isRecord(value) && typeof value.invocation_id === 'string' && typeof value.status === 'string';

/** The agent routes over the client's `send` (one authenticated request) and its headers. */
export function agentRoutes(
    send: (path: string, init: RequestInit) => Promise<unknown>,
    authHeaders: () => Record<string, string>
): AgentRoutes {
    return {
        async listAgents() {
            const payload = await send('/api/agents', { headers: authHeaders() });
            if (!isRecord(payload) || !Array.isArray(payload.agents)) throw malformed('/api/agents');
            return payload.agents as AgentView[];
        },
        async invokeAgent(ref, body) {
            const path = `${agentPath(ref)}/invoke`;
            // The board dedupes on `dedupe_key`; the same value rides as `Idempotency-Key` only so the transport
            // re-issues a write whose answer was lost (the invoke route ignores the header).
            const payload = await send(path, {
                method: 'POST',
                headers: {
                    ...authHeaders(),
                    [IDEMPOTENCY_KEY_HEADER]: body.dedupe_key,
                    [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE,
                },
                body: JSON.stringify(body),
            });
            if (
                !isRecord(payload) ||
                typeof payload.invocation_id !== 'string' ||
                typeof payload.task_id !== 'string'
            ) {
                throw malformed(path);
            }
            return payload as unknown as AgentInvokeAccepted;
        },
        async listAgentInvocations(ref, { limit, before }) {
            const query = new URLSearchParams();
            if (limit !== undefined) query.set('limit', String(limit));
            if (before !== undefined) query.set('before', before);
            const path = `${agentPath(ref)}/invocations`;
            const payload = await send(query.size > 0 ? `${path}?${query}` : path, { headers: authHeaders() });
            if (!isRecord(payload) || !Array.isArray(payload.invocations)) throw malformed(path);
            return payload as unknown as AgentInvocationPage;
        },
        async getAgentInvocation(ref, invocationId) {
            const path = `${agentPath(ref)}/invocations/${encodeURIComponent(invocationId)}`;
            const payload = await send(path, { headers: authHeaders() });
            if (!isInvocation(payload)) throw malformed(path);
            return payload;
        },
    };
}
