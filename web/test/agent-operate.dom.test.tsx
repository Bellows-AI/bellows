import { ADMIN_ROLE, type AgentView, MEMBER_ROLE, type Role } from '@factory-ai/core/contract';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthorRef, Job, JobAgent, JobIntegrationRequirement } from '../src/api/useJobs.js';
import { AccessTokenDialog } from '../src/panels/AccessTokenDialog.js';
import { SettingsAgentPage } from '../src/pages/SettingsAgentPage.js';
import { SettingsAgentTabPage } from '../src/pages/SettingsAgentTabPage.js';
import { TaskConnect } from '../src/panels/TaskConnect.js';
import type { FollowUpViewer } from '../src/task-outcome.js';
import { type FetchCall, type FetchHandler, inSettings, inShell, renderAt, renderPage, stubFetch } from './dom.js';
import { boardHandler, connection, orgConnection, type SettingsBoard, settingsBoard } from './settings-board.js';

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
    createdAt: AT,
    updatedAt: AT,
    ...over,
});

const TaskStub = () => <p>Task page</p>;

/** The agent read answers by id and slug; `answer` goes first and `undefined` falls through to it. */
const mount = (
    path: string,
    answer: FetchHandler = () => undefined,
    role: Role = ADMIN_ROLE,
    { stored = agent(), board = {} }: { stored?: AgentView; board?: Partial<SettingsBoard> } = {}
) => {
    const calls = stubFetch(
        boardHandler(settingsBoard({ role, ...board }), (call) => {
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
        const { calls, user } = mount('/settings/agents/a1/tokens', answerAll(noTokens, invoke), ADMIN_ROLE, {
            stored: agent({ params }),
        });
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
        mount('/settings/agents/a1/tokens', noTokens, ADMIN_ROLE, { stored: agent({ enabled: false }) });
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

type User = ReturnType<typeof userEvent.setup>;

const pick = async (user: User, field: string, option: string) => {
    await user.click(await screen.findByRole('button', { name: new RegExp(`^${field}: `) }));
    await user.click(await screen.findByRole('option', { name: option }));
};

const answers =
    (routes: Record<string, unknown>): FetchHandler =>
    (call) =>
        call.method === 'GET' ? routes[call.url] : undefined;

describe('the agent operate pages — tabs', () => {
    it('renders the tab strip with the current tab marked', async () => {
        mount(
            '/settings/agents/a1/invocations',
            answers({ '/api/agents/a1/invocations?limit=20': { invocations: [], next_before: null } })
        );
        const nav = await screen.findByRole('navigation', { name: 'Agent sections' });
        // Admin-only, so it joins the strip when the session answers, which can be after the agent does.
        await within(nav).findByRole('link', { name: 'Tokens' });
        const links = within(nav).getAllByRole('link');
        expect(links.map((link) => link.textContent)).toEqual([
            'Configuration',
            'Tokens',
            'Triggers',
            'Connections',
            'Invocations',
        ]);
        expect(within(nav).getByRole('link', { name: 'Invocations' }).getAttribute('aria-current')).toBe('page');
    });
});

const trigger = (over: Record<string, unknown> = {}) => ({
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
    ...over,
});
const TRIGGERS = '/api/agents/a1/triggers';

describe('the triggers tab', () => {
    const list = (...triggers: object[]) => answers({ [TRIGGERS]: { triggers } });

    it('lists the triggers of an agent with their settings', async () => {
        const { user } = mount(
            '/settings/agents/a1/triggers',
            list(
                trigger(),
                trigger({
                    id: 't2',
                    command: 'review',
                    on: 'pr',
                    repos: ['acme/web', 'acme/api'],
                    minPermission: 'maintain',
                    enabled: false,
                })
            )
        );
        const table = await screen.findByRole('table', { name: 'Triggers' });
        expect(
            within(table)
                .getAllByRole('columnheader')
                .map((th) => th.textContent)
        ).toEqual(['Command', 'On', 'Repositories', 'Minimum permission', 'Enabled', 'Actions']);
        const [one, two] = within(table).getAllByRole('row').slice(1);
        for (const text of ['@bellows triage', 'Pull requests and issues', 'acme/web', 'Write']) {
            expect(one?.textContent).toContain(text);
        }
        for (const text of ['@bellows review', 'Pull requests', 'acme/web, acme/api', 'Maintain']) {
            expect(two?.textContent).toContain(text);
        }
        expect((screen.getByRole('switch', { name: 'Enable @bellows review' }) as HTMLInputElement).checked).toBe(
            false
        );
        expect(screen.getByRole('button', { name: 'Add trigger' })).toBeTruthy();
        expect(screen.getAllByRole('button', { name: /^Edit/ })).toHaveLength(2);
        expect(user).toBeTruthy();
    });

    it('adds a trigger with the agent slug as the default command', async () => {
        const { calls, user } = mount(
            '/settings/agents/a1/triggers',
            (call) =>
                call.method === 'POST' && call.url === TRIGGERS ? { status: 201, body: trigger() } : list()(call),
            ADMIN_ROLE,
            { stored: agent({ repos: ['acme/web', 'acme/api'], repo: 'acme/web' }) }
        );
        await user.click(await screen.findByRole('button', { name: 'Add trigger' }));
        expect((screen.getByRole('textbox', { name: 'Command' }) as HTMLInputElement).value).toBe('triage');
        await user.click(screen.getByRole('checkbox', { name: 'acme/api' }));
        await pick(user, 'Minimum permission', 'Maintain');
        await user.click(screen.getByRole('button', { name: 'Save trigger' }));
        await waitFor(() => expect(sent(calls, 'POST', TRIGGERS)).toHaveLength(1));
        expect(sent(calls, 'POST', TRIGGERS)[0]?.body).toEqual({
            kind: 'github_comment',
            on: 'both',
            repos: ['acme/web'],
            command: 'triage',
            minPermission: 'maintain',
            enabled: true,
        });
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Save trigger' })).toBeNull());
    });

    it('edits a trigger with a full replacement body', async () => {
        const { calls, user } = mount('/settings/agents/a1/triggers', (call) =>
            call.method === 'PUT' && call.url === `${TRIGGERS}/t1` ? trigger({ command: 'fix' }) : list(trigger())(call)
        );
        await user.click(await screen.findByRole('button', { name: /^Edit/ }));
        const command = screen.getByRole('textbox', { name: 'Command' });
        await user.clear(command);
        await user.type(command, 'fix');
        await user.click(screen.getByRole('button', { name: 'Save trigger' }));
        await waitFor(() => expect(sent(calls, 'PUT', `${TRIGGERS}/t1`)).toHaveLength(1));
        expect(sent(calls, 'PUT', `${TRIGGERS}/t1`)[0]?.body).toEqual({
            kind: 'github_comment',
            on: 'both',
            repos: ['acme/web'],
            command: 'fix',
            minPermission: 'write',
            enabled: true,
        });
    });

    it('toggles a trigger with a full body and shows a refusal inline', async () => {
        const { calls, user } = mount('/settings/agents/a1/triggers', (call) =>
            call.method === 'PUT' && call.url === `${TRIGGERS}/t1`
                ? {
                      status: 409,
                      body: { error: 'Another trigger already uses this command', code: 'AGENT_TRIGGER_CONFLICT' },
                  }
                : list(trigger())(call)
        );
        const toggle = await screen.findByRole('switch', { name: 'Enable @bellows triage' });
        await user.click(toggle);
        await waitFor(() => expect(sent(calls, 'PUT', `${TRIGGERS}/t1`)).toHaveLength(1));
        expect(sent(calls, 'PUT', `${TRIGGERS}/t1`)[0]?.body).toEqual({
            kind: 'github_comment',
            on: 'both',
            repos: ['acme/web'],
            command: 'triage',
            minPermission: 'write',
            enabled: false,
        });
        expect((await screen.findByRole('alert')).textContent).toBe(
            'Could not disable “@bellows triage”: Another trigger already uses this command'
        );
        expect((screen.getByRole('switch', { name: 'Enable @bellows triage' }) as HTMLInputElement).checked).toBe(true);
    });

    it('deletes a trigger after a confirmation', async () => {
        const { calls, user } = mount('/settings/agents/a1/triggers', (call) =>
            call.method === 'DELETE' && call.url === `${TRIGGERS}/t1`
                ? { id: 't1', removed: true }
                : list(trigger())(call)
        );
        await user.click(await screen.findByRole('button', { name: 'Actions for @bellows triage' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        const reads = sent(calls, 'GET', TRIGGERS).length;
        await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete trigger' }));
        await waitFor(() => expect(sent(calls, 'DELETE', `${TRIGGERS}/t1`)).toHaveLength(1));
        await waitFor(() => expect(sent(calls, 'GET', TRIGGERS).length).toBeGreaterThan(reads));
    });

    it('checks the trigger draft and shows a refusal under the form', async () => {
        const { calls, user } = mount('/settings/agents/a1/triggers', (call) =>
            call.method === 'POST' && call.url === TRIGGERS
                ? {
                      status: 400,
                      body: {
                          error: 'command must be lower-case letters, digits and hyphens',
                          code: 'BAD_AGENT_TRIGGER',
                      },
                  }
                : list()(call)
        );
        await user.click(await screen.findByRole('button', { name: 'Add trigger' }));
        const command = screen.getByRole('textbox', { name: 'Command' });
        await user.clear(command);
        await user.click(screen.getByRole('button', { name: 'Save trigger' }));
        expect((await screen.findByRole('alert')).textContent).toBe('Command is required.');
        await user.type(command, 'x');
        await user.click(screen.getByRole('checkbox', { name: 'acme/web' }));
        await user.click(screen.getByRole('button', { name: 'Save trigger' }));
        await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Pick at least one repository.'));
        expect(sent(calls, 'POST', TRIGGERS)).toHaveLength(0);
        await user.click(screen.getByRole('checkbox', { name: 'acme/web' }));
        await user.click(screen.getByRole('button', { name: 'Save trigger' }));
        await waitFor(() =>
            expect(screen.getByRole('alert').textContent).toBe('command must be lower-case letters, digits and hyphens')
        );
        expect(sent(calls, 'POST', TRIGGERS)).toHaveLength(1);
        expect((screen.getByRole('textbox', { name: 'Command' }) as HTMLInputElement).value).toBe('x');
    });

    it('shows a member the triggers read-only', async () => {
        const { calls, user } = mount('/settings/agents/a1/triggers', list(trigger()), MEMBER_ROLE);
        const view = await screen.findByRole('button', { name: /^View/ });
        expect(screen.queryByRole('button', { name: 'Add trigger' })).toBeNull();
        expect((screen.getByRole('switch', { name: 'Enable @bellows triage' }) as HTMLInputElement).disabled).toBe(
            true
        );
        expect(screen.queryByRole('button', { name: 'Actions for @bellows triage' })).toBeNull();
        await user.click(view);
        expect(screen.queryByRole('button', { name: 'Save trigger' })).toBeNull();
        const close = screen.getByRole('button', { name: 'Close' });
        expect((close as HTMLButtonElement).disabled).toBe(false);
        // A disabled fieldset disables its controls without setting their own `disabled` property.
        expect(screen.getByRole('textbox', { name: 'Command' }).matches(':disabled')).toBe(true);
        expect(screen.getByRole('checkbox', { name: 'acme/web' }).matches(':disabled')).toBe(true);
        expect(screen.getByRole('checkbox', { name: 'Enabled' }).matches(':disabled')).toBe(true);
        await user.click(close);
        expect(screen.queryByRole('textbox', { name: 'Command' })).toBeNull();
        expect(calls.filter((call) => call.method !== 'GET')).toHaveLength(0);
    });

    it('says a failed trigger read as an alert, never as an empty list', async () => {
        mount('/settings/agents/a1/triggers', (call) =>
            call.method === 'GET' && call.url === TRIGGERS
                ? { status: 503, body: { error: 'Triggers are unavailable' } }
                : undefined
        );
        expect((await screen.findByRole('alert')).textContent).toContain('Triggers are unavailable');
        expect(screen.queryByText(/No triggers yet/)).toBeNull();
    });
});

const delegation = {
    connectionId: 'c1',
    provider: 'jira',
    site: 'acme.example.net',
    status: 'active',
    ownerLogin: 'alice',
    delegatedByLogin: 'alice',
    delegatedAt: AT,
    bindable: true,
};
const CONNECTIONS = '/api/agents/a1/connections';

describe('the connections tab', () => {
    const list = answers({ [CONNECTIONS]: { connections: [delegation] } });

    it('lists the connections delegated to the agent', async () => {
        mount('/settings/agents/a1/connections', list);
        const table = await screen.findByRole('table', { name: 'Delegated connections' });
        expect(
            within(table)
                .getAllByRole('columnheader')
                .map((th) => th.textContent)
        ).toEqual(['Provider', 'Site', 'Owner', 'Delegated by', 'Status', 'Actions']);
        const row = within(table).getAllByRole('row')[1];
        expect(
            within(row as HTMLElement)
                .getAllByRole('cell')
                .slice(0, 5)
                .map((cell) => cell.textContent)
        ).toEqual(['jira', 'acme.example.net', 'alice', 'alice', 'active']);
        expect(screen.getByRole('button', { name: 'Revoke jira' })).toBeTruthy();
    });

    it('does not offer the organization connection for delegation, since a bot uses it without one', async () => {
        const board = {
            connections: [
                connection('acme.example.net', { id: 'c2', provider: 'jira' }),
                orgConnection('corp.example.net', { id: 'c9' }),
            ],
        };
        const { user } = mount('/settings/agents/a1/connections', list, ADMIN_ROLE, { board });
        await screen.findByRole('table', { name: 'Delegated connections' });
        await user.click(await screen.findByRole('button', { name: /^Connection: / }));
        const options = await screen.findAllByRole('option');
        expect(options.map((option) => option.textContent)).toEqual(['jira · stub-account-a@example.com']);
    });

    it("delegates one of the admin's own active connections that is not yet delegated", async () => {
        const board = {
            connections: [
                connection('acme.example.net', { id: 'c1', provider: 'jira' }),
                connection('acme.example.net', { id: 'c2', provider: 'jira' }),
                connection('acme.example.net', { id: 'c3', provider: 'jira', needsReconnect: true }),
            ],
        };
        const refuse = { status: 404, body: { error: 'No such connection', code: 'CONNECTION_NOT_AUTHORIZED' } };
        let refused = false;
        const { calls, user } = mount(
            '/settings/agents/a1/connections',
            (call) => {
                if (call.method === 'PUT' && call.url === `${CONNECTIONS}/c2`) {
                    return refused ? { status: 201, body: { connectionId: 'c2', delegated: true } } : refuse;
                }
                return list(call);
            },
            ADMIN_ROLE,
            { board }
        );
        await screen.findByRole('table', { name: 'Delegated connections' });
        await waitFor(() => expect(sent(calls, 'GET', '/api/connections').length).toBeGreaterThan(0));
        await user.click(await screen.findByRole('button', { name: /^Connection: / }));
        expect(await screen.findAllByRole('option')).toHaveLength(1);
        await user.click(screen.getByRole('option'));
        await user.click(screen.getByRole('button', { name: 'Delegate connection' }));
        expect((await screen.findByRole('alert')).textContent).toBe('Could not delegate: No such connection');
        refused = true;
        const reads = sent(calls, 'GET', CONNECTIONS).length;
        await user.click(screen.getByRole('button', { name: 'Delegate connection' }));
        await waitFor(() => expect(sent(calls, 'PUT', `${CONNECTIONS}/c2`)).toHaveLength(2));
        await waitFor(() => expect(sent(calls, 'GET', CONNECTIONS).length).toBeGreaterThan(reads));
    });

    it('revokes a delegation after a confirmation', async () => {
        const { calls, user } = mount('/settings/agents/a1/connections', (call) =>
            call.method === 'DELETE' && call.url === `${CONNECTIONS}/c1`
                ? { connectionId: 'c1', revoked: true }
                : list(call)
        );
        await user.click(await screen.findByRole('button', { name: 'Revoke jira' }));
        const reads = sent(calls, 'GET', CONNECTIONS).length;
        await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Revoke delegation' }));
        await waitFor(() => expect(sent(calls, 'DELETE', `${CONNECTIONS}/c1`)).toHaveLength(1));
        await waitFor(() => expect(sent(calls, 'GET', CONNECTIONS).length).toBeGreaterThan(reads));
    });

    it('shows a member the delegated connections read-only', async () => {
        const { calls } = mount('/settings/agents/a1/connections', list, MEMBER_ROLE);
        await screen.findByRole('table', { name: 'Delegated connections' });
        expect(screen.getByText('acme.example.net')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Revoke jira' })).toBeNull();
        expect(screen.queryByRole('button', { name: /^Connection: / })).toBeNull();
        expect(sent(calls, 'GET', '/api/connections')).toHaveLength(0);
    });

    it('says a failed delegation read as an alert, never as an empty list', async () => {
        mount('/settings/agents/a1/connections', (call) =>
            call.method === 'GET' && call.url === CONNECTIONS
                ? { status: 503, body: { error: 'Connections are unavailable' } }
                : undefined
        );
        expect((await screen.findByRole('alert')).textContent).toContain('Connections are unavailable');
        expect(screen.queryByText(/No connections delegated/)).toBeNull();
    });
});

const invocation = (over: Record<string, unknown> = {}) => ({
    invocation_id: 'i1',
    agent_id: 'a1',
    status: 'succeeded',
    source: 'github_action',
    source_ref: null,
    task_id: 't1',
    url: null,
    summary: null,
    pr_url: null,
    reply: null,
    created_at: AT,
    ...over,
});
const INVOCATIONS = '/api/agents/a1/invocations?limit=20';

describe('the invocations tab', () => {
    it('lists invocations with source, status, reply state and a task link', async () => {
        const reply = {
            state: 'delivered',
            comment_url: 'https://github.com/acme/web/pull/7#issuecomment-1',
            error: null,
            version: 1,
            posted_version: 1,
            updated_at: AT,
        };
        mount(
            '/settings/agents/a1/invocations',
            answers({
                [INVOCATIONS]: {
                    invocations: [
                        invocation({ reply }),
                        invocation({ invocation_id: 'i2', status: 'running', source: 'ui', task_id: 't2' }),
                        invocation({ invocation_id: 'i3', status: 'failed', task_id: null }),
                    ],
                    next_before: null,
                },
            })
        );
        const table = await screen.findByRole('table', { name: 'Invocations' });
        expect(
            within(table)
                .getAllByRole('columnheader')
                .map((th) => th.textContent)
        ).toEqual(['Started', 'Source', 'Status', 'Reply', 'Task']);
        const [one, two, three] = within(table).getAllByRole('row').slice(1) as HTMLElement[];
        // A row with a task is one link stretched over the row; a row without one is plain.
        expect(one?.classList.contains('row-link')).toBe(true);
        expect(two?.classList.contains('row-link')).toBe(true);
        expect(three?.className).toBe('');
        expect(within(three!).queryByRole('link', { name: /^Open task/ })).toBeNull();
        expect(one?.textContent).toContain('GitHub Action');
        expect(one?.textContent).toContain('Succeeded');
        expect(within(one!).getByRole('link', { name: 'Reply posted' }).getAttribute('href')).toBe(
            'https://github.com/acme/web/pull/7#issuecomment-1'
        );
        expect(within(one!).getByRole('link', { name: 'Open task from 2026-12-01 00:00' }).getAttribute('href')).toBe(
            '/tasks/t1'
        );
        expect(two?.textContent).toContain('Dashboard');
        expect(two?.textContent).toContain('Running');
        expect(two?.textContent).toContain('—');
        expect(within(two!).getByRole('link', { name: 'Open task from 2026-12-01 00:00' }).getAttribute('href')).toBe(
            '/tasks/t2'
        );
    });

    it('loads the next page of invocations with the cursor', async () => {
        const { calls, user } = mount(
            '/settings/agents/a1/invocations',
            answers({
                [INVOCATIONS]: {
                    invocations: [invocation(), invocation({ invocation_id: 'i2', task_id: 't2' })],
                    next_before: 'i2',
                },
                [`${INVOCATIONS}&before=i2`]: {
                    invocations: [invocation({ invocation_id: 'i3', task_id: 't3' })],
                    next_before: null,
                },
            })
        );
        await user.click(await screen.findByRole('button', { name: 'Load more' }));
        await waitFor(() =>
            expect(within(screen.getByRole('table', { name: 'Invocations' })).getAllByRole('row')).toHaveLength(4)
        );
        expect(sent(calls, 'GET', `${INVOCATIONS}&before=i2`)).toHaveLength(1);
        expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    });

    it('says a failed read as an alert, then an empty history as empty after Refresh', async () => {
        let reads = 0;
        const { user } = mount('/settings/agents/a1/invocations', (call) => {
            if (call.method !== 'GET' || call.url !== INVOCATIONS) return;
            reads += 1;
            return reads === 1
                ? { status: 503, body: { error: 'Invocations are unavailable' } }
                : { invocations: [], next_before: null };
        });
        expect((await screen.findByRole('alert')).textContent).toContain('Invocations are unavailable');
        expect(screen.queryByText(/No invocations yet/)).toBeNull();
        await user.click(screen.getByRole('button', { name: 'Refresh' }));
        expect(await screen.findByText('No invocations yet.')).toBeTruthy();
    });
});

describe('the agent operate pages — roles and malformed answers', () => {
    it('mounts nothing admin-only before the session is confirmed, then sends a member away', async () => {
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const session = boardHandler(settingsBoard({ role: MEMBER_ROLE }));
        const { calls } = mount('/settings/agents/a1/tokens', (call) =>
            call.method === 'GET' && call.url === '/api/auth/me'
                ? held.then(() => session(call))
                : call.url === '/api/agents/a1/tokens'
                  ? { tokens: [] }
                  : undefined
        );
        await waitFor(() => expect(sent(calls, 'GET', '/api/agents/a1').length).toBeGreaterThan(0));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByRole('button', { name: 'New token' })).toBeNull();
        expect(sent(calls, 'GET', '/api/agents/a1/tokens')).toHaveLength(0);
        release();
        await waitFor(() =>
            expect(screen.getByRole('link', { name: 'Configuration' }).getAttribute('aria-current')).toBe('page')
        );
        expect(sent(calls, 'GET', '/api/agents/a1/tokens')).toHaveLength(0);
    });

    it.each([
        ['tokens', '/api/agents/a1/tokens', { tokens: null }, /No tokens yet/],
        ['tokens', '/api/agents/a1/tokens', {}, /No tokens yet/],
        ['tokens', '/api/agents/a1/tokens', { tokens: [{ id: 1 }] }, /No tokens yet/],
        ['triggers', '/api/agents/a1/triggers', { triggers: null }, /No triggers yet/],
        ['connections', '/api/agents/a1/connections', {}, /No connections delegated/],
        ['invocations', '/api/agents/a1/invocations?limit=20', { invocations: null }, /No invocations yet/],
    ])(
        'shows a malformed %s answer as an error with Refresh, never as an empty list',
        async (tab, url, body, empty) => {
            mount(`/settings/agents/a1/${tab}`, (call) =>
                call.method === 'GET' && call.url === url ? body : undefined
            );
            expect((await screen.findByRole('alert')).textContent).toMatch(/unexpected response/i);
            expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
            expect(screen.queryByText(empty)).toBeNull();
        }
    );

    it.each(['agent', 'org', 'personal'] as const)(
        'clears the %s token plaintext from the dialog when Done is pressed',
        async (scope) => {
            const user = userEvent.setup();
            // `open` stays true after Done, so only the dialog's own state can have dropped the secret.
            render(
                <AccessTokenDialog
                    open
                    scope={scope}
                    purpose=""
                    onCreate={async () => ({ ok: true, token: 'secret_plaintext' })}
                    onCancel={() => undefined}
                    onDone={() => undefined}
                />
            );
            await user.type(screen.getByRole('textbox', { name: 'Label' }), 'ci');
            await user.click(screen.getByRole('button', { name: 'Create token' }));
            expect(await screen.findByText('secret_plaintext')).toBeTruthy();
            await user.click(screen.getByRole('button', { name: 'Done' }));
            await waitFor(() => expect(screen.queryByText('secret_plaintext')).toBeNull());
        }
    );

    it('never turns a failed refresh after a create into "No tokens yet"', async () => {
        let reads = 0;
        const { user } = mount('/settings/agents/a1/tokens', (call) => {
            if (call.url !== '/api/agents/a1/tokens') return;
            if (call.method === 'GET') {
                reads += 1;
                return reads === 1 ? { tokens: [] } : { status: 503, body: { error: 'Agents are unavailable' } };
            }
            return {
                status: 201,
                body: { id: 'k2', token: 'agt_secret', agentId: 'a1', label: 'deploy', expiresAt: null, createdAt: AT },
            };
        });
        await screen.findByText(/No tokens yet/);
        await user.click(screen.getAllByRole('button', { name: 'New token' })[0]!);
        const dialog = await screen.findByRole('dialog', { name: 'New agent access token' });
        await user.type(within(dialog).getByRole('textbox', { name: 'Label' }), 'deploy');
        await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
        await within(dialog).findByText('Token created: deploy');
        await waitFor(() => expect(reads).toBeGreaterThan(1));
        // The dialog stays mounted, plaintext and all, until Done.
        expect(within(dialog).getByText('agt_secret')).toBeTruthy();
        await user.click(within(dialog).getByRole('button', { name: 'Done' }));
        await waitFor(() => expect(screen.queryByText('agt_secret')).toBeNull());
        expect((await screen.findByRole('alert')).textContent).toContain('Agents are unavailable');
        expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
        expect(screen.queryByText(/No tokens yet/)).toBeNull();
    });

    it('shows a failed trigger refresh after a delete as an error with Refresh, never "No triggers yet"', async () => {
        let deleted = false;
        const { user } = mount('/settings/agents/a1/triggers', (call) => {
            if (call.method === 'DELETE') {
                deleted = true;
                return { id: 't1', removed: true };
            }
            if (call.method !== 'GET' || call.url !== '/api/agents/a1/triggers') return;
            return deleted ? { status: 503, body: { error: 'Triggers are unavailable' } } : { triggers: [trigger()] };
        });
        await user.click(await screen.findByRole('button', { name: 'Actions for @bellows triage' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete trigger' }));
        expect((await screen.findByRole('alert')).textContent).toContain('Triggers are unavailable');
        expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
        expect(screen.queryByText(/No triggers yet/)).toBeNull();
    });

    it('keeps New token off until the first list read succeeds, and keeps the plaintext through a failed refresh', async () => {
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let reads = 0;
        const { user } = mount('/settings/agents/a1/tokens', (call) => {
            if (call.url !== '/api/agents/a1/tokens') return;
            if (call.method === 'GET') {
                reads += 1;
                return reads === 1
                    ? held.then(() => ({ tokens: [] }))
                    : { status: 503, body: { error: 'Agents are unavailable' } };
            }
            return {
                status: 201,
                body: { id: 'k2', token: 'agt_secret', agentId: 'a1', label: 'deploy', expiresAt: null, createdAt: AT },
            };
        });
        const newToken = await screen.findByRole('button', { name: 'New token' });
        expect((newToken as HTMLButtonElement).disabled).toBe(true);
        release();
        await screen.findByText(/No tokens yet/);
        await waitFor(() =>
            expect((screen.getAllByRole('button', { name: 'New token' })[0] as HTMLButtonElement).disabled).toBe(false)
        );
        await user.click(screen.getAllByRole('button', { name: 'New token' })[0]!);
        const dialog = await screen.findByRole('dialog', { name: 'New agent access token' });
        await user.type(within(dialog).getByRole('textbox', { name: 'Label' }), 'deploy');
        await user.click(within(dialog).getByRole('button', { name: 'Create token' }));
        await within(dialog).findByText('Token created: deploy');
        await waitFor(() => expect(reads).toBeGreaterThan(1));
        expect(within(dialog).getByText('agt_secret')).toBeTruthy();
        await user.click(within(dialog).getByRole('button', { name: 'Done' }));
        await waitFor(() => expect(screen.queryByText('agt_secret')).toBeNull());
    });

    it('offers no New token when the first list read failed, and the panel stays for Refresh', async () => {
        mount('/settings/agents/a1/tokens', (call) =>
            call.method === 'GET' && call.url === '/api/agents/a1/tokens'
                ? { status: 503, body: { error: 'Agents are unavailable' } }
                : undefined
        );
        expect((await screen.findByRole('alert')).textContent).toContain('Agents are unavailable');
        expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'New token' })).toBeNull();
    });
});

/**
 * Who may answer a connection requirement. The execution user always; an org admin too when the execution user is an
 * agent's bot (it cannot sign in), choosing among the connections lent to that bot. A human-owned task keeps the owner
 * only. The server applies the same rule (server/test-db/agent-bot.test.ts).
 */

const BOT: AuthorRef = { id: 'bot-1', login: 'agent:triage', name: 'Triage', avatarUrl: null };
const HUMAN: AuthorRef = { id: 'human-1', login: 'octo', name: 'Octo Owner', avatarUrl: null };
const AGENT: JobAgent = {
    id: 'agent-1',
    name: 'Triage',
    invocationId: null,
    source: null,
    sourceRef: null,
    replyTarget: null,
};
const requirement: JobIntegrationRequirement = {
    provider: 'jira',
    label: 'Jira',
    reason: 'missing',
    source: 'runtime',
    connectionId: null,
    target: null,
    createdAt: '2026-09-01T12:05:00.000Z',
};
const admin: FollowUpViewer = { loading: false, id: 'admin-1', admin: true };
const member: FollowUpViewer = { loading: false, id: 'member-1', admin: false };

const lent = (connectionId: string, site: string, status = 'active', bindable = status === 'active') => ({
    connectionId,
    provider: 'jira',
    site,
    status,
    ownerLogin: 'admin-login',
    delegatedByLogin: 'admin-login',
    delegatedAt: '2026-09-01T00:00:00.000Z',
    bindable,
});

const board = (): FetchHandler => (call) => {
    if (call.method === 'GET' && call.url === '/api/agents/agent-1/connections') {
        return {
            connections: [
                lent('c-1', 'one.example.test'),
                lent('c-2', 'two.example.test', 'disconnected'),
                lent('c-3', 'three.example.test', 'active', false),
            ],
        };
    }
    if (call.method === 'GET' && call.url === '/api/connections') return { connections: [] };
    if (call.method === 'POST' && call.url === '/api/jobs/t-1/connections') return { bindingRevision: 3 };
    if (call.method === 'POST' && call.url === '/api/jobs/t-1/requirements/jira/dismiss') return {};
};

const mountTask = (
    viewer: FollowUpViewer,
    owned: { executionUser: AuthorRef; agent: JobAgent | null },
    held: JobIntegrationRequirement = requirement
) => {
    const calls = stubFetch(board());
    let changed = 0;
    renderAt(
        <TaskConnect
            job={
                // Only what the connection block reads of a job; the rest of the view is not its concern.
                {
                    id: 't-1',
                    rootJobId: 't-1',
                    bindingRevision: 2,
                    integrationRequirements: [held],
                    connections: [],
                    ...owned,
                } as unknown as Job
            }
            viewer={viewer}
            onChanged={() => {
                changed += 1;
            }}
        />
    );
    return { calls, changed: () => changed, user: userEvent.setup() };
};

describe('the connection block on a bot-owned task', () => {
    it('lets an admin pick a connection lent to the bot and bind it', async () => {
        const { calls, changed, user } = mountTask(admin, { executionUser: BOT, agent: AGENT });
        const lentOne = await screen.findByRole('radio', { name: /one\.example\.test/ });
        expect(screen.queryByRole('radio', { name: /two\.example\.test/ })).toBeNull();
        // Active, but its grant needs reconnecting: the bind would refuse it, so it is not offered.
        expect(screen.queryByRole('radio', { name: /three\.example\.test/ })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Connect Jira' })).toBeNull();
        expect(calls.some((c) => c.url === '/api/connections')).toBe(true);
        await user.click(lentOne);
        await user.click(screen.getByRole('button', { name: 'Use selected connection' }));
        await waitFor(() => expect(changed()).toBe(1));
        expect(calls.find((c) => c.method === 'POST')).toMatchObject({
            url: '/api/jobs/t-1/connections',
            body: { connectionId: 'c-1', bindingRevision: 2 },
        });
    });

    it('lets an admin pick a usable replacement for a reconnect requirement', async () => {
        const { calls, changed, user } = mountTask(
            admin,
            { executionUser: BOT, agent: AGENT },
            { ...requirement, reason: 'reconnect', connectionId: 'c-old' }
        );
        await user.click(await screen.findByRole('radio', { name: /one\.example\.test/ }));
        expect(screen.queryByRole('button', { name: /Reconnect Jira/ })).toBeNull();
        await user.click(screen.getByRole('button', { name: 'Use selected connection' }));
        await waitFor(() => expect(changed()).toBe(1));
        expect(calls.find((c) => c.method === 'POST')).toMatchObject({ body: { connectionId: 'c-1' } });
    });

    it('lets an admin continue without it', async () => {
        const { calls, changed, user } = mountTask(admin, { executionUser: BOT, agent: AGENT });
        await user.click(await screen.findByRole('button', { name: 'Continue without it' }));
        await waitFor(() => expect(changed()).toBe(1));
        expect(calls.some((c) => c.url === '/api/jobs/t-1/requirements/jira/dismiss')).toBe(true);
    });

    it('offers a member who is not an admin nothing, and says who has to act', async () => {
        const { calls } = mountTask(member, { executionUser: BOT, agent: AGENT });
        expect(await screen.findByText(/Waiting for Triage to connect their Jira account/)).toBeTruthy();
        expect(screen.queryAllByRole('button')).toHaveLength(0);
        expect(calls).toEqual([]);
    });
});

describe('the connection block on a person’s task', () => {
    it('keeps the owner-only rule: an admin who is not the owner sees it read-only', async () => {
        const { calls } = mountTask(admin, { executionUser: HUMAN, agent: null });
        expect(await screen.findByText(/Waiting for Octo Owner to connect/)).toBeTruthy();
        expect(screen.queryAllByRole('button')).toHaveLength(0);
        expect(calls).toEqual([]);
    });

    it('keeps the owner’s reconnect requirement to Reconnect: no picker for a person', async () => {
        mountTask(
            { loading: false, id: HUMAN.id, admin: false },
            { executionUser: HUMAN, agent: null },
            { ...requirement, reason: 'reconnect', connectionId: 'c-old' }
        );
        expect(await screen.findByRole('button', { name: 'Reconnect Jira' })).toBeTruthy();
        expect(screen.queryByRole('radio')).toBeNull();
    });

    it('still offers the owner their own connections and Connect', async () => {
        const { calls } = mountTask(
            { loading: false, id: HUMAN.id, admin: false },
            { executionUser: HUMAN, agent: null }
        );
        expect(await screen.findByRole('button', { name: 'Connect Jira' })).toBeTruthy();
        await waitFor(() => expect(calls.some((c) => c.url === '/api/connections')).toBe(true));
    });
});
