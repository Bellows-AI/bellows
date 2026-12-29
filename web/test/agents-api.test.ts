import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgent, deleteAgent, listAgents, replaceAgent, setAgentEnabled } from '../src/api/agents.js';

/** The agents client's wire contract: strict reads, JSON writes, refusals with their code. */

const view = {
    id: 'a1',
    slug: 'triage',
    name: 'Triage',
    description: '',
    promptTemplate: 'Look',
    params: [],
    workflow: null,
    paramMap: null,
    repos: ['acme/web'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'org-exec',
    skills: [],
    model: null,
    botUserId: null,
    access: 'write',
    enabled: true,
    createdBy: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
};
const write = {
    slug: 'triage',
    name: 'Triage',
    description: '',
    promptTemplate: 'Look',
    params: [],
    workflowId: null,
    paramMap: null,
    repos: ['acme/web'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'org-exec',
    skills: [],
    model: null,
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

describe('agents client', () => {
    it('lists agents and refuses a malformed list instead of answering empty', async () => {
        const { description: _description, ...noDescription } = view;
        stubFetch(
            json({ agents: [{ id: 5 }] }),
            json({ agents: [{ ...view, params: [null] }] }),
            json({ agents: [noDescription] }),
            json({ agents: [view] })
        );
        for (let i = 0; i < 3; i++) {
            const result = await listAgents();
            expect(result.ok).toBe(false);
            expect(!result.ok && result.error).toMatch(/unexpected response shape/);
        }
        expect(await listAgents()).toEqual({ ok: true, agents: [view] });
    });

    it('sends a create and a replacement as JSON and answers the stored view', async () => {
        const calls = stubFetch(json(view, 201), json(view));
        expect(await createAgent(write)).toEqual({ ok: true, agent: view });
        expect(await replaceAgent('a1', write)).toEqual({ ok: true, agent: view });
        expect(calls.map((call) => [call.init?.method, call.url])).toEqual([
            ['POST', '/api/agents'],
            ['PUT', '/api/agents/a1'],
        ]);
        for (const call of calls) {
            expect(new Headers(call.init?.headers).get('content-type')).toBe('application/json');
            expect(call.init?.body).toBe(JSON.stringify(write));
        }
    });

    it('carries the refusal code of a taken slug and of an agent in use', async () => {
        stubFetch(
            json({ error: 'slug taken', code: 'AGENT_SLUG_TAKEN' }, 409),
            json({ error: 'in use', code: 'AGENT_IN_USE' }, 409),
            json({ id: 'a1', removed: true }),
            json({ removed: true })
        );
        expect(await createAgent(write)).toEqual({ ok: false, error: 'slug taken', code: 'AGENT_SLUG_TAKEN' });
        expect(await deleteAgent('a1')).toEqual({ ok: false, error: 'in use', code: 'AGENT_IN_USE' });
        expect(await deleteAgent('a1')).toEqual({ ok: true });
        expect((await deleteAgent('a1')).ok).toBe(false);
    });

    it('patches only the enabled flag and keeps the refusal code', async () => {
        const calls = stubFetch(
            json({ ...view, enabled: false }),
            json({ error: 'Executor org-exec is suspended', code: 'EXECUTOR_SUSPENDED' }, 409)
        );
        expect(await setAgentEnabled('a1', false)).toEqual({ ok: true, agent: { ...view, enabled: false } });
        expect(await setAgentEnabled('a1', false)).toEqual({
            ok: false,
            error: 'Executor org-exec is suspended',
            code: 'EXECUTOR_SUSPENDED',
        });
        for (const call of calls) {
            expect(call.init?.method).toBe('PATCH');
            expect(call.url).toBe('/api/agents/a1');
            expect(new Headers(call.init?.headers).get('content-type')).toBe('application/json');
            expect(call.init?.body).toBe('{"enabled":false}');
        }
    });
});
