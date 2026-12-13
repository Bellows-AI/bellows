import { ADMIN_ROLE, type AgentView, MEMBER_ROLE, type Role } from '@factory-ai/core/contract';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsAgentPage } from '../src/pages/SettingsAgentPage.js';
import { SettingsAgentTabPage } from '../src/pages/SettingsAgentTabPage.js';
import { type FetchCall, type FetchHandler, inSettings, inShell, renderPage, stubFetch } from './dom.js';
import { boardHandler, settingsBoard } from './settings-board.js';

/**
 * The agent operate pages over a stubbed board: tabs, Run now and tokens. The routes' real answers are the server
 * suites'; the browser half is e2e/agents-operate.spec.ts.
 */

afterEach(cleanup);

const AT = '2026-12-01T00:00:00.000Z';

const agent = (over: Partial<AgentView> = {}): AgentView => ({
    id: 'a1',
    slug: 'triage',
    name: 'Triage',
    description: '',
    promptTemplate: 'Look at {{param.issue}}',
    params: [{ name: 'issue', type: 'string', required: true, untrusted: false }],
    workflow: null,
    paramMap: null,
    repos: ['acme/web'],
    repo: 'acme/web',
    baseBranch: null,
    executor: 'org-exec',
    skills: [],
    model: null,
    botUserId: null,
    enabled: true,
    createdBy: null,
    createdAt: AT,
    updatedAt: AT,
    ...over,
});

const TaskStub = () => <p>Task page</p>;

/** The agent read answers by id and slug; `answer` goes first and `undefined` falls through to it. */
const mount = (path: string, answer: FetchHandler = () => undefined, role: Role = ADMIN_ROLE, stored = agent()) => {
    const calls = stubFetch(
        boardHandler(settingsBoard({ role }), (call) => {
            const own = answer(call);
            if (own !== undefined) return own;
            return call.method === 'GET' && /^\/api\/agents\/(a1|triage)$/.test(call.url) ? stored : undefined;
        })
    );
    renderPage(path, [
        inShell(
            inSettings(
                { path: 'agents/:id', element: <SettingsAgentPage /> },
                { path: 'agents/:id/:tab', element: <SettingsAgentTabPage /> }
            )
        ),
        { path: '/tasks/:id', element: <TaskStub /> },
    ]);
    return { calls, user: userEvent.setup() };
};

const sent = (calls: FetchCall[], method: string, url: string) =>
    calls.filter((call) => call.method === method && call.url === url);

const noTokens: FetchHandler = (call) =>
    call.method === 'GET' && call.url === '/api/agents/a1/tokens' ? { tokens: [] } : undefined;

const accepted = { invocation_id: 'i1', task_id: 't1', url: null };

describe('the agent operate pages — Run now and tokens', () => {
    const invoke: FetchHandler = (call) =>
        call.method === 'POST' && call.url === '/api/agents/a1/invoke' ? { status: 202, body: accepted } : undefined;
    const answerAll =
        (...handlers: FetchHandler[]): FetchHandler =>
        (call) => {
            for (const handler of handlers) {
                const reply = handler(call);
                if (reply !== undefined) return reply;
            }
        };

    /** The tab page and the form page each render their own strip, so the link is read again after the redirect. */
    const configurationIsCurrent = () =>
        waitFor(() =>
            expect(screen.getByRole('link', { name: 'Configuration' }).getAttribute('aria-current')).toBe('page')
        );

    it('sends a member from Tokens, and anyone from an unknown tab, to Configuration', async () => {
        mount('/settings/agents/a1/tokens', undefined, MEMBER_ROLE);
        await configurationIsCurrent();
        expect(screen.queryByRole('link', { name: 'Tokens' })).toBeNull();
        cleanup();
        mount('/settings/agents/a1/nope');
        await configurationIsCurrent();
    });

    it('starts the agent from Run now and opens its task', async () => {
        const { calls, user } = mount('/settings/agents/a1/tokens', answerAll(noTokens, invoke), MEMBER_ROLE);
        await user.click(await screen.findByRole('button', { name: 'Run now' }));
        const dialog = await screen.findByRole('dialog', { name: 'Run Triage now' });
        await user.type(within(dialog).getByRole('textbox', { name: 'issue' }), '42');
        await user.click(within(dialog).getByRole('button', { name: 'Run now' }));
        await screen.findByText('Task page');
        const posts = sent(calls, 'POST', '/api/agents/a1/invoke');
        expect(posts).toHaveLength(1);
        expect(posts[0]?.body).toEqual({ input: { issue: '42' }, dedupe_key: expect.stringMatching(/^ui-/) });
    });

    it('keeps the dialog and the key after a refused run', async () => {
        const refuse: FetchHandler = (call) =>
            call.method === 'POST' && call.url === '/api/agents/a1/invoke'
                ? { status: 409, body: { error: 'Agent is disabled', code: 'AGENT_DISABLED' } }
                : undefined;
        const { calls, user } = mount('/settings/agents/a1/tokens', answerAll(noTokens, refuse));
        await user.click(await screen.findByRole('button', { name: 'Run now' }));
        const dialog = await screen.findByRole('dialog', { name: 'Run Triage now' });
        await user.type(within(dialog).getByRole('textbox', { name: 'issue' }), '42');
        await user.click(within(dialog).getByRole('button', { name: 'Run now' }));
        expect((await within(dialog).findByRole('alert')).textContent).toContain('Agent is disabled');
        await user.click(within(dialog).getByRole('button', { name: 'Run now' }));
        await waitFor(() => expect(sent(calls, 'POST', '/api/agents/a1/invoke')).toHaveLength(2));
        const [first, second] = sent(calls, 'POST', '/api/agents/a1/invoke').map(
            (call) => (call.body as { dedupe_key: string }).dedupe_key
        );
        expect(first).toMatch(/^ui-/);
        expect(second).toBe(first);
        expect(screen.queryByText('Task page')).toBeNull();
        expect(screen.getByRole('dialog', { name: 'Run Triage now' })).toBeTruthy();
    });

    it('checks the input against the declared parameters before posting', async () => {
        const { calls, user } = mount('/settings/agents/a1/tokens', answerAll(noTokens, invoke));
        await user.click(await screen.findByRole('button', { name: 'Run now' }));
        const dialog = await screen.findByRole('dialog', { name: 'Run Triage now' });
        await user.click(within(dialog).getByRole('button', { name: 'Run now' }));
        expect((await within(dialog).findByRole('alert')).textContent).toContain('input.issue is required');
        expect(sent(calls, 'POST', '/api/agents/a1/invoke')).toHaveLength(0);
    });

    it('builds a field for each declared parameter type and posts typed strings', async () => {
        const params: AgentView['params'] = [
            { name: 'issue', type: 'string', required: true, untrusted: false },
            { name: 'count', type: 'integer', required: false, untrusted: false },
            { name: 'dry', type: 'boolean', required: false, untrusted: false },
            { name: 'mode', type: 'enum', required: false, untrusted: false, values: ['fast', 'full'] },
        ];
        const { calls, user } = mount(
            '/settings/agents/a1/tokens',
            answerAll(noTokens, invoke),
            ADMIN_ROLE,
            agent({ params })
        );
        await user.click(await screen.findByRole('button', { name: 'Run now' }));
        const dialog = await screen.findByRole('dialog', { name: 'Run Triage now' });
        await user.type(within(dialog).getByRole('textbox', { name: 'count' }), '3');
        await user.click(within(dialog).getByRole('checkbox', { name: 'dry' }));
        await user.click(within(dialog).getByRole('button', { name: /^mode: / }));
        await user.click(await screen.findByRole('option', { name: 'full' }));
        await user.type(within(dialog).getByRole('textbox', { name: 'issue' }), 'x');
        await user.click(within(dialog).getByRole('button', { name: 'Run now' }));
        await screen.findByText('Task page');
        expect(sent(calls, 'POST', '/api/agents/a1/invoke')[0]?.body).toEqual({
            input: { issue: 'x', count: '3', dry: 'true', mode: 'full' },
            dedupe_key: expect.stringMatching(/^ui-/),
        });
    });

    it('disables Run now for a disabled agent', async () => {
        mount('/settings/agents/a1/tokens', noTokens, ADMIN_ROLE, agent({ enabled: false }));
        const button = await screen.findByRole('button', { name: 'Run now' });
        expect((button as HTMLButtonElement).disabled).toBe(true);
        expect(button.getAttribute('title')).toBe('Enable the agent to run it.');
    });

    it('issues an agent token and shows it only until Done', async () => {
        const tokens: object[] = [
            {
                id: 'k1',
                agentId: 'a1',
                label: 'ci',
                createdBy: null,
                createdAt: AT,
                lastUsedAt: null,
                expiresAt: null,
                revokedAt: null,
            },
        ];
        const { calls, user } = mount('/settings/agents/a1/tokens', (call) => {
            if (call.url !== '/api/agents/a1/tokens') return;
            if (call.method === 'GET') return { tokens };
            tokens.push({
                id: 'k2',
                agentId: 'a1',
                label: 'deploy',
                createdBy: null,
                createdAt: AT,
                lastUsedAt: null,
                expiresAt: null,
                revokedAt: null,
            });
            return {
                status: 201,
                body: { id: 'k2', token: 'agt_secret', agentId: 'a1', label: 'deploy', expiresAt: null, createdAt: AT },
            };
        });
        await screen.findByText('ci');
        const reads = sent(calls, 'GET', '/api/agents/a1/tokens').length;
        await user.click(await screen.findByRole('button', { name: 'New token' }));
        const dialog = await screen.findByRole('dialog', { name: 'New agent access token' });
        await user.type(within(dialog).getByRole('textbox', { name: 'Label' }), 'deploy');
        await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
        await within(dialog).findByText('Token created: deploy');
        expect(within(dialog).getByText('agt_secret')).toBeTruthy();
        expect(within(dialog).getByText(/^Shown once/)).toBeTruthy();
        await user.click(within(dialog).getByRole('button', { name: 'Done' }));
        await waitFor(() => expect(screen.queryByText('agt_secret')).toBeNull());
        await waitFor(() => expect(sent(calls, 'GET', '/api/agents/a1/tokens').length).toBeGreaterThan(reads));
    });

    it('revokes an agent token after a confirmation', async () => {
        const { calls, user } = mount('/settings/agents/a1/tokens', (call) => {
            if (call.url === '/api/agents/a1/tokens/k1/revoke') return { id: 'k1', revoked: true };
            if (call.method === 'GET' && call.url === '/api/agents/a1/tokens') {
                return {
                    tokens: [
                        {
                            id: 'k1',
                            agentId: 'a1',
                            label: 'ci',
                            createdBy: null,
                            createdAt: AT,
                            lastUsedAt: null,
                            expiresAt: null,
                            revokedAt: null,
                        },
                    ],
                };
            }
        });
        await user.click(await screen.findByRole('button', { name: 'Revoke ci' }));
        const dialog = await screen.findByRole('dialog');
        const reads = sent(calls, 'GET', '/api/agents/a1/tokens').length;
        await user.click(within(dialog).getByRole('button', { name: 'Revoke' }));
        await waitFor(() => expect(sent(calls, 'POST', '/api/agents/a1/tokens/k1/revoke')).toHaveLength(1));
        await waitFor(() => expect(sent(calls, 'GET', '/api/agents/a1/tokens').length).toBeGreaterThan(reads));
    });

    it('says a failed token read as an alert, never as an empty list', async () => {
        mount('/settings/agents/a1/tokens', (call) =>
            call.method === 'GET' && call.url === '/api/agents/a1/tokens'
                ? { status: 503, body: { error: 'Agents are unavailable', code: 'AGENTS_UNAVAILABLE' } }
                : undefined
        );
        const alert = await screen.findByRole('alert');
        expect(alert.textContent).toContain('Agents are unavailable');
        expect(screen.queryByText(/No tokens yet/)).toBeNull();
        expect(screen.queryByRole('button', { name: 'New token' })).toBeNull();
    });
});
