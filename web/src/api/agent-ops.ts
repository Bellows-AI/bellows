import {
    AGENT_INVOCATION_SOURCES,
    AGENT_TRIGGER_KINDS,
    AGENT_TRIGGER_PERMISSIONS,
    AGENT_TRIGGER_TARGETS,
    githubThreadOf,
    INVOCATION_STATUSES,
    parseReplyTarget,
    type AgentInvocationSource,
    type AgentInvocationView,
    type AgentInvokeAccepted,
    type AgentParam,
    type AgentTriggerPermission,
    type AgentTriggerTarget,
    type AgentTriggerView,
    type AgentTriggerWrite,
    type InvocationStatus,
} from '@factory-ai/core/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentResult } from './agents.js';
import { request } from './request.js';
import type { JobAgent } from './useJobs.js';

export type { AgentTriggerView, AgentTriggerWrite };

/**
 * The operate half of the Agents routes' client (docs/agents.md): run, history, delegated connections and comment
 * triggers. A success body that does not parse is an error, never an empty list, and a refusal keeps its `code`.
 */

const base = (agentId: string): string => `/api/agents/${encodeURIComponent(agentId)}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const isNullableString = (value: unknown): boolean => value === null || typeof value === 'string';
const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'string');

const failure = (result: { error: string; code?: string }): { ok: false; error: string; code?: string } =>
    result.code === undefined
        ? { ok: false, error: result.error }
        : { ok: false, error: result.error, code: result.code };

/** What a person calls each invocation source. */
export const AGENT_SOURCE_LABELS: Record<AgentInvocationSource, string> = {
    api: 'API',
    github_action: 'GitHub Action',
    github_comment: 'GitHub comment',
    ui: 'Dashboard',
    linear_comment: 'Linear comment',
};

/** What a person calls each invocation status. */
export const INVOCATION_STATUS_LABELS: Record<InvocationStatus, string> = {
    queued: 'Queued',
    running: 'Running',
    succeeded: 'Succeeded',
    failed: 'Failed',
    blocked: 'Blocked',
    question: 'Waiting for an answer',
    canceled: 'Canceled',
};

/**
 * Where a task's provenance points: the source reference when it is an https URL, else the GitHub pull request or
 * issue the invocation answers, else nothing. The reference is a link target, so only https is followed.
 */
export function agentSourceUrlOf(agent: Pick<JobAgent, 'sourceRef' | 'replyTarget'>): string | null {
    if (agent.sourceRef !== null && agent.sourceRef.startsWith('https://')) return agent.sourceRef;
    const target = parseReplyTarget(agent.replyTarget);
    if (!target.ok) return null;
    const thread = githubThreadOf(target.ref);
    if (thread === null) return null;
    return `https://github.com/${thread.repo}/${target.kind === 'github_pr' ? 'pull' : 'issues'}/${thread.number}`;
}

/** The text values of a Run now form, by parameter name. */
export type RunInput = Record<string, string>;

/** The invoke `input` a form's text values make: a blank value is left out, a boolean is always sent. */
export function inputOf(params: readonly AgentParam[], values: Readonly<Record<string, string>>): RunInput {
    const input: RunInput = {};
    for (const param of params) {
        const value = values[param.name] ?? '';
        if (param.type === 'boolean') input[param.name] = value === 'true' ? 'true' : 'false';
        else if (value.trim() !== '') input[param.name] = value;
    }
    return input;
}

/** Start an agent as the signed-in member (source `ui`); a repeated `dedupe_key` replays the first call. */
export const invokeAgent = async (
    agentId: string,
    body: { input: RunInput; dedupe_key: string }
): Promise<AgentResult<{ accepted: AgentInvokeAccepted }>> => {
    const got = await request<AgentInvokeAccepted>(`${base(agentId)}/invoke`, {
        method: 'POST',
        body,
        verb: 'Could not start the agent',
        guard: (value): value is AgentInvokeAccepted =>
            isRecord(value) && typeof value.invocation_id === 'string' && typeof value.task_id === 'string',
        malformed: 'Could not start the agent: unexpected response shape.',
    });
    return got.ok ? { ok: true, accepted: got.value } : failure(got);
};

const REPLY_STATES: readonly unknown[] = ['pending', 'delivered', 'failed'];

const isInvocationView = (row: unknown): row is AgentInvocationView =>
    isRecord(row) &&
    typeof row.invocation_id === 'string' &&
    typeof row.agent_id === 'string' &&
    INVOCATION_STATUSES.some((status) => status === row.status) &&
    AGENT_INVOCATION_SOURCES.some((source) => source === row.source) &&
    isNullableString(row.task_id) &&
    isNullableString(row.url) &&
    isNullableString(row.summary) &&
    isNullableString(row.pr_url) &&
    (row.reply === null ||
        (isRecord(row.reply) && REPLY_STATES.includes(row.reply.state) && isNullableString(row.reply.comment_url))) &&
    typeof row.created_at === 'string';

/** Rows per page of the history. */
export const INVOCATIONS_PAGE = 20;

/** One page of an agent's invocations, newest first; `before` is the previous page's `nextBefore`. */
export const listInvocations = async (
    agentId: string,
    before: string | null
): Promise<AgentResult<{ items: AgentInvocationView[]; nextBefore: string | null }>> => {
    const query = `limit=${INVOCATIONS_PAGE}${before === null ? '' : `&before=${encodeURIComponent(before)}`}`;
    const got = await request<{ invocations: AgentInvocationView[]; next_before: string | null }>(
        `${base(agentId)}/invocations?${query}`,
        {
            verb: 'Could not load the invocations',
            guard: (body): body is { invocations: AgentInvocationView[]; next_before: string | null } =>
                isRecord(body) &&
                Array.isArray(body.invocations) &&
                body.invocations.every(isInvocationView) &&
                isNullableString(body.next_before),
            malformed: 'Could not load the invocations: unexpected response shape.',
        }
    );
    return got.ok ? { ok: true, items: got.value.invocations, nextBefore: got.value.next_before } : failure(got);
};

/** One connection lent to the agent's bot, as the delegation list shows it. */
export interface DelegationView {
    connectionId: string;
    provider: string;
    site: string | null;
    status: string;
    ownerLogin: string;
    delegatedByLogin: string;
    delegatedAt: string;
    /** The board would bind it to a task now: active, with an active grant. */
    bindable: boolean;
}

const isDelegation = (row: unknown): row is DelegationView =>
    isRecord(row) &&
    typeof row.connectionId === 'string' &&
    typeof row.provider === 'string' &&
    isNullableString(row.site) &&
    typeof row.status === 'string' &&
    typeof row.ownerLogin === 'string' &&
    typeof row.delegatedByLogin === 'string' &&
    typeof row.delegatedAt === 'string' &&
    typeof row.bindable === 'boolean';

export const listDelegations = async (agentId: string): Promise<AgentResult<{ items: DelegationView[] }>> => {
    const got = await request<{ connections: DelegationView[] }>(`${base(agentId)}/connections`, {
        verb: 'Could not load the delegated connections',
        guard: (body): body is { connections: DelegationView[] } =>
            isRecord(body) && Array.isArray(body.connections) && body.connections.every(isDelegation),
        malformed: 'Could not load the delegated connections: unexpected response shape.',
    });
    return got.ok ? { ok: true, items: got.value.connections } : failure(got);
};

/** An admin lends one of their own active connections to the agent's bot; a repeat answers 200. */
export const delegateConnection = async (agentId: string, connectionId: string): Promise<AgentResult<object>> => {
    const got = await request<{ delegated: true }>(`${base(agentId)}/connections/${encodeURIComponent(connectionId)}`, {
        method: 'PUT',
        verb: 'Could not delegate the connection',
        guard: (body): body is { delegated: true } => isRecord(body) && body.delegated === true,
        malformed: 'Unexpected delegation response shape.',
    });
    return got.ok ? { ok: true } : failure(got);
};

export const revokeDelegation = async (agentId: string, connectionId: string): Promise<AgentResult<object>> => {
    const got = await request<{ revoked: true }>(`${base(agentId)}/connections/${encodeURIComponent(connectionId)}`, {
        method: 'DELETE',
        verb: 'Could not revoke the delegation',
        guard: (body): body is { revoked: true } => isRecord(body) && body.revoked === true,
        malformed: 'Unexpected revoke response shape.',
    });
    return got.ok ? { ok: true } : failure(got);
};

// The trigger block: the routes and shapes of docs/agent-triggers.md; the types and value sets come from core.
export const TRIGGER_TARGET_LABELS: Record<AgentTriggerTarget, string> = {
    pr: 'Pull requests',
    issue: 'Issues',
    both: 'Pull requests and issues',
};
export const TRIGGER_PERMISSION_LABELS: Record<AgentTriggerPermission, string> = {
    read: 'Read',
    triage: 'Triage',
    write: 'Write',
    maintain: 'Maintain',
    admin: 'Admin',
};

const isTrigger = (row: unknown): row is AgentTriggerView =>
    isRecord(row) &&
    typeof row.id === 'string' &&
    typeof row.agentId === 'string' &&
    AGENT_TRIGGER_KINDS.some((kind) => kind === row.kind) &&
    AGENT_TRIGGER_TARGETS.some((target) => target === row.on) &&
    isStringArray(row.repos) &&
    typeof row.command === 'string' &&
    AGENT_TRIGGER_PERMISSIONS.some((permission) => permission === row.minPermission) &&
    typeof row.enabled === 'boolean' &&
    typeof row.createdAt === 'string' &&
    typeof row.updatedAt === 'string';

/** The write body that replaces a stored trigger unchanged: exactly the six fields the route accepts. */
export const writeOfTrigger = (trigger: AgentTriggerView): AgentTriggerWrite => ({
    kind: trigger.kind,
    on: trigger.on,
    repos: trigger.repos,
    command: trigger.command,
    minPermission: trigger.minPermission,
    enabled: trigger.enabled,
});

const triggersOf = (agentId: string): string => `${base(agentId)}/triggers`;

export const listTriggers = async (agentId: string): Promise<AgentResult<{ items: AgentTriggerView[] }>> => {
    const got = await request<{ triggers: AgentTriggerView[] }>(triggersOf(agentId), {
        verb: 'Could not load the triggers',
        guard: (body): body is { triggers: AgentTriggerView[] } =>
            isRecord(body) && Array.isArray(body.triggers) && body.triggers.every(isTrigger),
        malformed: 'Could not load the triggers: unexpected response shape.',
    });
    return got.ok ? { ok: true, items: got.value.triggers } : failure(got);
};

export const createTrigger = async (
    agentId: string,
    write: AgentTriggerWrite
): Promise<AgentResult<{ trigger: AgentTriggerView }>> => {
    const got = await request<AgentTriggerView>(triggersOf(agentId), {
        method: 'POST',
        body: write,
        verb: 'Could not save the trigger',
        guard: isTrigger,
        malformed: 'Unexpected trigger response shape.',
    });
    return got.ok ? { ok: true, trigger: got.value } : failure(got);
};

/** A full replacement of one trigger. */
export const replaceTrigger = async (
    agentId: string,
    triggerId: string,
    write: AgentTriggerWrite
): Promise<AgentResult<{ trigger: AgentTriggerView }>> => {
    const got = await request<AgentTriggerView>(`${triggersOf(agentId)}/${encodeURIComponent(triggerId)}`, {
        method: 'PUT',
        body: write,
        verb: 'Could not save the trigger',
        guard: isTrigger,
        malformed: 'Unexpected trigger response shape.',
    });
    return got.ok ? { ok: true, trigger: got.value } : failure(got);
};

export const deleteTrigger = async (agentId: string, triggerId: string): Promise<AgentResult<object>> => {
    const got = await request<{ removed: true }>(`${triggersOf(agentId)}/${encodeURIComponent(triggerId)}`, {
        method: 'DELETE',
        verb: 'Could not delete the trigger',
        guard: (body): body is { removed: true } =>
            isRecord(body) && typeof body.id === 'string' && body.removed === true,
        malformed: 'Unexpected delete response shape.',
    });
    return got.ok ? { ok: true } : failure(got);
};

/** A list as a panel knows it. A failed or malformed read is `error`, never an empty list. */
export type OpsList<T> = { status: 'loading' } | { status: 'error'; error: string } | { status: 'ok'; items: T[] };

function useOpsList<T>(load: () => Promise<AgentResult<{ items: T[] }>>) {
    const [list, setList] = useState<OpsList<T>>({ status: 'loading' });
    const alive = useRef(true);
    const reload = useCallback(async () => {
        const result = await load();
        if (!alive.current) return;
        setList(result.ok ? { status: 'ok', items: result.items } : { status: 'error', error: result.error });
    }, [load]);
    useEffect(() => {
        alive.current = true;
        void reload();
        return () => {
            alive.current = false;
        };
    }, [reload]);
    return { list, reload };
}

/** The agent's comment triggers, read on mount and again after each write. */
export function useTriggers(agentId: string) {
    return useOpsList(useCallback(() => listTriggers(agentId), [agentId]));
}

/** The connections delegated to the agent, read on mount and again after each write. */
export function useDelegations(agentId: string) {
    return useOpsList(useCallback(() => listDelegations(agentId), [agentId]));
}

export type InvocationHistory =
    | { status: 'loading' }
    | { status: 'error'; error: string }
    | { status: 'ok'; items: AgentInvocationView[]; next: string | null };

/** The agent's invocations, newest first: the first page on mount and on `reload`, the next page on `loadMore`. */
export function useInvocations(agentId: string) {
    const [history, setHistory] = useState<InvocationHistory>({ status: 'loading' });
    const [moreError, setMoreError] = useState<string | null>(null);
    const alive = useRef(true);
    const reload = useCallback(async () => {
        const result = await listInvocations(agentId, null);
        if (!alive.current) return;
        setMoreError(null);
        setHistory(
            result.ok
                ? { status: 'ok', items: result.items, next: result.nextBefore }
                : { status: 'error', error: result.error }
        );
    }, [agentId]);
    const loadMore = useCallback(async () => {
        if (history.status !== 'ok' || history.next === null) return;
        const result = await listInvocations(agentId, history.next);
        if (!alive.current) return;
        if (!result.ok) {
            setMoreError(result.error);
            return;
        }
        setMoreError(null);
        setHistory({ status: 'ok', items: [...history.items, ...result.items], next: result.nextBefore });
    }, [agentId, history]);
    useEffect(() => {
        alive.current = true;
        void reload();
        return () => {
            alive.current = false;
        };
    }, [reload]);
    return { history, moreError, reload, loadMore };
}
