import type { AgentInvocationView, AgentParam } from '@factory-ai/core/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    type AgentTriggerView,
    type AgentTriggerWrite,
    agentSourceUrlOf,
    createTrigger,
    delegateConnection,
    deleteTrigger,
    inputOf,
    invokeAgent,
    listDelegations,
    listInvocations,
    listTriggers,
    replaceTrigger,
    revokeDelegation,
} from '../src/api/agent-ops.js';

/** The agent operate client's wire contract: strict reads, JSON writes, refusals with their code. */

const AT = '2026-12-01T00:00:00.000Z';
const view: AgentInvocationView = {
    invocation_id: 'i1',
    agent_id: 'a1',
    status: 'succeeded',
    source: 'ui',
    source_ref: null,
    task_id: 't1',
    url: null,
    summary: null,
    pr_url: null,
    reply: null,
    created_at: AT,
};
const trigger: AgentTriggerView = {
    id: 't1',
    agentId: 'a1',
    kind: 'github_comment',
    on: 'both',
    repos: ['acme/web'],
    command: 'triage',
    minPermission: 'write',
    enabled: true,
    createdAt: AT,
    updatedAt: AT,
};
const write: AgentTriggerWrite = {
    kind: 'github_comment',
    on: 'both',
    repos: ['acme/web'],
    command: 'triage',
    minPermission: 'write',
    enabled: true,
};

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const stubFetch = (...answers: Response[]) => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const queue = [...answers];
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
            calls.push({ url, init });
            return queue.shift() ?? json({}, 500);
        })
    );
    return calls;
};

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('agent operate client', () => {
    it('builds the invoke input: blanks left out, a boolean always sent', () => {
        const params: AgentParam[] = [
            { name: 'issue', type: 'string', required: true, untrusted: false },
            { name: 'count', type: 'integer', required: false, untrusted: false },
            { name: 'note', type: 'string', required: false, untrusted: false },
            { name: 'dry', type: 'boolean', required: false, untrusted: false },
            { name: 'mode', type: 'enum', required: false, untrusted: false, values: ['fast', 'full'] },
        ];
        expect(inputOf(params, { issue: 'x', count: ' ', dry: 'true' })).toEqual({ issue: 'x', dry: 'true' });
        expect(inputOf(params, {})).toEqual({ dry: 'false' });
    });

    it('posts an invoke and keeps the refusal code and the malformed-body error', async () => {
        const calls = stubFetch(
            json({ invocation_id: 'i1', task_id: 't1', url: null }, 202),
            json({ error: 'Agent is disabled', code: 'AGENT_DISABLED' }, 409),
            json({ invocation_id: 5 }, 202)
        );
        const body = { input: { issue: 'x' }, dedupe_key: 'ui-k' };
        const accepted = await invokeAgent('a1', body);
        expect(accepted.ok && accepted.accepted.task_id).toBe('t1');
        expect(await invokeAgent('a1', body)).toEqual({
            ok: false,
            error: 'Agent is disabled',
            code: 'AGENT_DISABLED',
        });
        const malformed = await invokeAgent('a1', body);
        expect(malformed.ok).toBe(false);
        expect(!malformed.ok && malformed.error).toMatch(/unexpected response shape/);
        for (const call of calls) {
            expect(call.url).toBe('/api/agents/a1/invoke');
            expect(call.init?.method).toBe('POST');
            expect(new Headers(call.init?.headers).get('content-type')).toBe('application/json');
            expect(call.init?.body).toBe('{"input":{"issue":"x"},"dedupe_key":"ui-k"}');
        }
    });

    it('reads invocations with limit and the before cursor', async () => {
        const calls = stubFetch(
            json({ invocations: [view], next_before: 'i9' }),
            json({ invocations: [], next_before: null })
        );
        expect(await listInvocations('a1', null)).toEqual({ ok: true, items: [view], nextBefore: 'i9' });
        expect(await listInvocations('a1', 'i9')).toEqual({ ok: true, items: [], nextBefore: null });
        expect(calls.map((call) => call.url)).toEqual([
            '/api/agents/a1/invocations?limit=20',
            '/api/agents/a1/invocations?limit=20&before=i9',
        ]);
    });

    it('refuses a malformed invocation, trigger or delegation list instead of answering empty', async () => {
        stubFetch(
            json({ invocations: [{ invocation_id: 'i1', status: 'weird' }] }),
            json({ triggers: [{ id: 't1', on: 'sometimes' }] }),
            json({ connections: [{ connectionId: 'c1' }] })
        );
        for (const result of [
            await listInvocations('a1', null),
            await listTriggers('a1'),
            await listDelegations('a1'),
        ]) {
            expect(result.ok).toBe(false);
            expect(!result.ok && result.error).toMatch(/unexpected response shape/);
        }
    });

    it('sends trigger writes as JSON and checks the delete answer', async () => {
        const calls = stubFetch(
            json(trigger, 201),
            json(trigger),
            json({ id: 't1', removed: true }),
            json({ removed: true })
        );
        expect(await createTrigger('a1', write)).toEqual({ ok: true, trigger });
        expect(await replaceTrigger('a1', 't1', write)).toEqual({ ok: true, trigger });
        expect(await deleteTrigger('a1', 't1')).toEqual({ ok: true });
        expect((await deleteTrigger('a1', 't1')).ok).toBe(false);
        expect(calls.map((call) => [call.init?.method, call.url])).toEqual([
            ['POST', '/api/agents/a1/triggers'],
            ['PUT', '/api/agents/a1/triggers/t1'],
            ['DELETE', '/api/agents/a1/triggers/t1'],
            ['DELETE', '/api/agents/a1/triggers/t1'],
        ]);
        expect(calls[0]?.init?.body).toBe(JSON.stringify(write));
        expect(calls[1]?.init?.body).toBe(JSON.stringify(write));
    });

    it('delegates and revokes a connection and keeps the refusal code', async () => {
        const calls = stubFetch(
            json({ connectionId: 'c1', delegated: true }, 201),
            json({ connectionId: 'c1', revoked: true }),
            json({ error: 'No such connection', code: 'CONNECTION_NOT_AUTHORIZED' }, 404)
        );
        expect(await delegateConnection('a1', 'c1')).toEqual({ ok: true });
        expect(await revokeDelegation('a1', 'c1')).toEqual({ ok: true });
        expect(await delegateConnection('a1', 'c2')).toEqual({
            ok: false,
            error: 'No such connection',
            code: 'CONNECTION_NOT_AUTHORIZED',
        });
        expect(calls.map((call) => [call.init?.method, call.url])).toEqual([
            ['PUT', '/api/agents/a1/connections/c1'],
            ['DELETE', '/api/agents/a1/connections/c1'],
            ['PUT', '/api/agents/a1/connections/c2'],
        ]);
    });

    it('finds the source link: an https source ref, else the reply thread, else none', () => {
        expect(agentSourceUrlOf({ sourceRef: 'https://github.com/acme/web/actions/runs/9', replyTarget: null })).toBe(
            'https://github.com/acme/web/actions/runs/9'
        );
        expect(agentSourceUrlOf({ sourceRef: 'javascript:alert(1)', replyTarget: { github_pr: 'acme/web#7' } })).toBe(
            'https://github.com/acme/web/pull/7'
        );
        expect(agentSourceUrlOf({ sourceRef: null, replyTarget: { github_issue: 'acme/api#45' } })).toBe(
            'https://github.com/acme/api/issues/45'
        );
        expect(agentSourceUrlOf({ sourceRef: null, replyTarget: null })).toBeNull();
        expect(agentSourceUrlOf({ sourceRef: null, replyTarget: { github_pr: 'bad' } as never })).toBeNull();
    });
});
