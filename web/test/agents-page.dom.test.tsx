import { ADMIN_ROLE, type AgentView, MEMBER_ROLE, type Role } from '@factory-ai/core/contract';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsAgentsPage } from '../src/pages/SettingsAgentsPage.js';
import { inSettings, inShell, renderPage, stubFetch, type FetchHandler } from './dom.js';
import { boardHandler, installationRepo, orgExecutor, settingsBoard } from './settings-board.js';

/**
 * The Agents settings page over a stubbed board: the list, its switch and its delete. The routes' real
 * answers are BEL-766's server suites; the browser half is e2e/agents.spec.ts.
 */

afterEach(cleanup);

let nextId = 0;
const uuid = () => `00000000-0000-4000-8000-${(++nextId).toString().padStart(12, '0')}`;

const agent = (overrides: Partial<AgentView> = {}): AgentView => ({
    id: uuid(),
    slug: 'triage',
    name: 'Triage',
    description: '',
    promptTemplate: 'Look at {{param.issue}}',
    params: [{ name: 'issue', type: 'string', required: true, maxLength: 1024, untrusted: false }],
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
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
});

interface AgentStore {
    agents: AgentView[];
    listStatus?: number;
    refuse?: { status: number; body: unknown };
}

const AGENT_PATH = /^\/api\/agents\/([^/?]+)$/;

/** The agents routes over `store`, stateful enough that a write is visible to the next read. */
const agentsRoutes =
    (store: AgentStore): FetchHandler =>
    ({ method, url, body }) => {
        if (method === 'GET' && url === '/api/agents') {
            if (store.listStatus !== undefined) {
                return {
                    status: store.listStatus,
                    body: { error: 'Agents are unavailable', code: 'AGENTS_UNAVAILABLE' },
                };
            }
            return { agents: store.agents };
        }
        if (method === 'GET' && url.startsWith('/api/workflows')) return { workflows: [] };
        const id = AGENT_PATH.exec(url)?.[1];
        if (id === undefined) return;
        const found = store.agents.find((row) => row.id === id);
        if (method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
            if (store.refuse) return store.refuse;
            if (found === undefined) return { status: 404, body: { error: 'Unknown agent' } };
        }
        if (method === 'PATCH' && found) {
            found.enabled = (body as { enabled: boolean }).enabled;
            return found;
        }
        if (method === 'DELETE') {
            store.agents = store.agents.filter((row) => row.id !== id);
            return { id, removed: true };
        }
    };

const mount = (role: Role, store: AgentStore) => {
    const calls = stubFetch(
        boardHandler(
            settingsBoard({
                role,
                orgExecutors: [orgExecutor('org-exec')],
                installationRepos: [installationRepo('acme', 'web'), installationRepo('acme', 'api')],
            }),
            agentsRoutes(store)
        )
    );
    renderPage('/settings/agents', [inShell(inSettings({ path: 'agents', element: <SettingsAgentsPage /> }))]);
    return calls;
};

describe('the agents list', () => {
    it('lists agents with runtime and model and gives an admin New agent and Edit', async () => {
        mount(ADMIN_ROLE, {
            agents: [
                agent({ name: 'Triage', model: 'claude-sonnet-5-5' }),
                agent({ name: 'Review', slug: 'review', repos: ['acme/web', 'acme/api'], model: null }),
            ],
        });
        const table = await screen.findByRole('table', { name: 'Agents' });
        const headers = within(table)
            .getAllByRole('columnheader')
            .map((th) => th.textContent);
        expect(headers).toEqual(['Name', 'Repositories', 'Runtime and model', 'Enabled', 'Actions']);
        const [, first, second] = within(table).getAllByRole('row');
        expect(first?.textContent).toContain('Claude Code');
        expect(first?.textContent).toContain('claude-sonnet-5-5');
        expect(second?.textContent).toContain('acme/web +1');
        expect(second?.textContent).toContain('Executor default');
        expect(screen.getByRole('button', { name: 'New agent' })).toBeTruthy();
        expect(within(table).getAllByRole('button', { name: 'Edit' })).toHaveLength(2);
    });

    it('shows a member the list read-only', async () => {
        mount(MEMBER_ROLE, { agents: [agent()] });
        const table = await screen.findByRole('table', { name: 'Agents' });
        expect(screen.queryByRole('button', { name: 'New agent' })).toBeNull();
        expect(within(table).getByRole('button', { name: 'View' })).toBeTruthy();
        expect((screen.getByRole('switch', { name: 'Enable Triage' }) as HTMLInputElement).disabled).toBe(true);
        expect(screen.queryByRole('button', { name: /^Actions for/ })).toBeNull();
    });

    it('says a failed read as an alert, never as an empty list', async () => {
        mount(ADMIN_ROLE, { agents: [], listStatus: 503 });
        expect(await screen.findByText('Agents are unavailable')).toBeTruthy();
        expect(screen.queryByText(/No agents yet/)).toBeNull();
    });

    it('explains an empty list and offers New agent to an admin', async () => {
        mount(ADMIN_ROLE, { agents: [] });
        expect(
            await screen.findByText(
                'No agents yet. Create one to save a reusable prompt, its repositories and its runtime.'
            )
        ).toBeTruthy();
        expect(screen.getByRole('button', { name: 'New agent' })).toBeTruthy();
    });

    it('disables an agent with a patch of the flag only', async () => {
        const user = userEvent.setup();
        const calls = mount(ADMIN_ROLE, { agents: [agent()] });
        await user.click(await screen.findByRole('switch', { name: 'Enable Triage' }));
        await waitFor(() =>
            expect((screen.getByRole('switch', { name: 'Enable Triage' }) as HTMLInputElement).checked).toBe(false)
        );
        const writes = calls.filter((call) => call.method !== 'GET');
        expect(writes).toHaveLength(1);
        expect(writes[0]?.method).toBe('PATCH');
        expect(writes[0]?.body).toEqual({ enabled: false });
    });

    it('shows a refused toggle inline and keeps the switch', async () => {
        const user = userEvent.setup();
        mount(ADMIN_ROLE, {
            agents: [agent()],
            refuse: { status: 409, body: { error: 'Executor org-exec is suspended', code: 'EXECUTOR_SUSPENDED' } },
        });
        await user.click(await screen.findByRole('switch', { name: 'Enable Triage' }));
        const alert = await screen.findByText('Could not disable “Triage”: Executor org-exec is suspended');
        expect(alert).toBeTruthy();
        expect((screen.getByRole('switch', { name: 'Enable Triage' }) as HTMLInputElement).checked).toBe(true);
    });

    it('confirms a delete and explains an agent that is in use', async () => {
        const user = userEvent.setup();
        const store: AgentStore = {
            agents: [agent({ name: 'Triage' }), agent({ name: 'Review', slug: 'review' })],
            refuse: { status: 409, body: { error: 'in use', code: 'AGENT_IN_USE' } },
        };
        mount(ADMIN_ROLE, store);
        await user.click(await screen.findByRole('button', { name: 'Actions for Triage' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        await user.click(await screen.findByRole('button', { name: 'Delete agent' }));
        expect(
            await screen.findByText('This agent is in use, so it cannot be deleted. Disable it instead.')
        ).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.getByRole('table', { name: 'Agents' }).textContent).toContain('Triage');

        store.refuse = undefined;
        await user.click(screen.getByRole('button', { name: 'Actions for Review' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        await user.click(await screen.findByRole('button', { name: 'Delete agent' }));
        await waitFor(() => expect(screen.getByRole('table', { name: 'Agents' }).textContent).not.toContain('Review'));
    });
});
