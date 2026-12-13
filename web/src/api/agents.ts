import type { AgentView, AgentWrite } from '@factory-ai/core/contract';
import { request } from './request.js';

/**
 * The Agents routes' client half (docs/agents.md): members read, admins write. A success body that
 * does not parse as an agent is an error, never an empty list, and a refusal keeps its `code`.
 */
export type AgentResult<T> = ({ ok: true } & T) | { ok: false; error: string; code?: string };

const BASE = '/api/agents';

const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'string');

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const isNullableString = (value: unknown): boolean => value === null || typeof value === 'string';
const PARAM_TYPES: readonly unknown[] = ['string', 'integer', 'boolean', 'enum'];
const isParam = (value: unknown): boolean =>
    isRecord(value) &&
    typeof value.name === 'string' &&
    PARAM_TYPES.includes(value.type) &&
    typeof value.required === 'boolean' &&
    typeof value.untrusted === 'boolean';

/** Every field the form and the list read; a row missing or mistyping one is malformed and never shown. */
export const isAgentView = (row: unknown): row is AgentView => {
    if (!isRecord(row)) return false;
    const { workflow, paramMap } = row;
    return (
        typeof row.id === 'string' &&
        typeof row.slug === 'string' &&
        typeof row.name === 'string' &&
        typeof row.description === 'string' &&
        typeof row.promptTemplate === 'string' &&
        Array.isArray(row.params) &&
        row.params.every(isParam) &&
        (workflow === null || (isRecord(workflow) && typeof workflow.id === 'string')) &&
        (paramMap === null ||
            (isRecord(paramMap) && Object.values(paramMap).every((value) => typeof value === 'string'))) &&
        isStringArray(row.repos) &&
        typeof row.repo === 'string' &&
        isNullableString(row.baseBranch) &&
        typeof row.executor === 'string' &&
        isStringArray(row.skills) &&
        isNullableString(row.model) &&
        typeof row.enabled === 'boolean'
    );
};

const failure = (result: { error: string; code?: string }): { ok: false; error: string; code?: string } =>
    result.code === undefined
        ? { ok: false, error: result.error }
        : { ok: false, error: result.error, code: result.code };

const MALFORMED_AGENT = 'Unexpected agent response shape.';

/** The organization's agents, ordered by slug as the route answers them. */
export const listAgents = async (): Promise<AgentResult<{ agents: AgentView[] }>> => {
    const got = await request<{ agents: AgentView[] }>(BASE, {
        verb: 'Could not load the agents',
        guard: (body): body is { agents: AgentView[] } => {
            const { agents } = (body ?? {}) as { agents?: unknown };
            return Array.isArray(agents) && agents.every(isAgentView);
        },
        malformed: 'Could not load the agents: unexpected response shape.',
    });
    return got.ok ? { ok: true, agents: got.value.agents } : failure(got);
};

/** One agent by uuid or slug. */
export const getAgent = async (id: string): Promise<AgentResult<{ agent: AgentView }>> => {
    const got = await request<AgentView>(`${BASE}/${encodeURIComponent(id)}`, {
        verb: 'Could not load the agent',
        guard: isAgentView,
        malformed: MALFORMED_AGENT,
    });
    return got.ok ? { ok: true, agent: got.value } : failure(got);
};

export const createAgent = async (write: AgentWrite): Promise<AgentResult<{ agent: AgentView }>> => {
    const got = await request<AgentView>(BASE, {
        method: 'POST',
        body: write,
        verb: 'Could not save the agent',
        guard: isAgentView,
        malformed: MALFORMED_AGENT,
    });
    return got.ok ? { ok: true, agent: got.value } : failure(got);
};

/** A full replacement: `write.enabled` absent keeps the stored value. */
export const replaceAgent = async (id: string, write: AgentWrite): Promise<AgentResult<{ agent: AgentView }>> => {
    const got = await request<AgentView>(`${BASE}/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: write,
        verb: 'Could not save the agent',
        guard: isAgentView,
        malformed: MALFORMED_AGENT,
    });
    return got.ok ? { ok: true, agent: got.value } : failure(got);
};

/** Enable or disable: `PATCH` with the flag only, admin, the stored agent is not re-validated. */
export const setAgentEnabled = async (id: string, enabled: boolean): Promise<AgentResult<{ agent: AgentView }>> => {
    const got = await request<AgentView>(`${BASE}/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { enabled },
        verb: 'Could not save the agent',
        guard: isAgentView,
        malformed: MALFORMED_AGENT,
    });
    return got.ok ? { ok: true, agent: got.value } : failure(got);
};

export const deleteAgent = async (id: string): Promise<AgentResult<object>> => {
    const got = await request<{ removed: true }>(`${BASE}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        verb: 'Could not delete the agent',
        guard: (body): body is { removed: true } =>
            isRecord(body) && typeof body.id === 'string' && body.removed === true,
        malformed: 'Unexpected delete response shape.',
    });
    return got.ok ? { ok: true } : failure(got);
};
