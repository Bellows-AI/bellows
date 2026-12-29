import { ADMIN_ROLE, type AgentView, MEMBER_ROLE, type Role } from '@factory-ai/core/contract';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsAgentPage } from '../src/pages/SettingsAgentPage.js';
import { SettingsAgentsPage } from '../src/pages/SettingsAgentsPage.js';
import { expectQuietSettingsCopy, inSettings, inShell, renderPage, stubFetch, type FetchHandler } from './dom.js';
import {
    boardHandler,
    installationRepo,
    listedModels,
    orgExecutor,
    providerConnection,
    settingsBoard,
} from './settings-board.js';

/**
 * The Agents settings page over a stubbed board: the list, its switch and its delete. The routes' real
 * answers are the server suites'; the browser half is e2e/agents.spec.ts.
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
    access: 'write',
    enabled: true,
    createdBy: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
});

interface WorkflowRow {
    id: string;
    name: string;
    scope: 'org' | 'user' | 'repo';
    params: { name: string }[];
}

interface AgentStore {
    agents: AgentView[];
    listStatus?: number;
    refuse?: { status: number; body: unknown } | undefined;
    /** What `GET /api/workflows` lists; `workflowsDown` answers 503 instead. */
    workflows?: WorkflowRow[];
    workflowsDown?: boolean;
    /** The repository skills read answers 503. */
    skillsDown?: boolean;
    /** What the skills read answers when it succeeds; the default is one built-in and nothing left out. */
    skillsBody?: { skills: unknown[]; repoError: string | null; unreadable: string[] };
}

const SKILLS_PATH = /^\/api\/repos\/[^/]+\/[^/]+\/skills/;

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
        if (method === 'GET' && url.startsWith('/api/workflows')) {
            return store.workflowsDown
                ? { status: 503, body: { error: 'Workflows are unavailable' } }
                : { workflows: store.workflows ?? [] };
        }
        if (method === 'GET' && SKILLS_PATH.test(url)) {
            return store.skillsDown
                ? { status: 503, body: { error: 'Skills are unavailable' } }
                : (store.skillsBody ?? {
                      skills: [{ name: 'factory-fix', description: 'Fix an issue', source: 'builtin' }],
                      repoError: null,
                      unreadable: [],
                  });
        }
        if (method === 'POST' && url === '/api/agents') {
            if (store.refuse) return store.refuse;
            const write = body as Record<string, unknown>;
            const created = agent({ ...(write as Partial<AgentView>), workflow: null });
            store.agents.push(created);
            return { status: 201, body: created };
        }
        const id = AGENT_PATH.exec(url)?.[1];
        if (id === undefined) return;
        const found = store.agents.find((row) => row.id === id);
        if (method === 'GET') return found ?? { status: 404, body: { error: 'Unknown agent' } };
        if (method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
            if (store.refuse) return store.refuse;
            if (found === undefined) return { status: 404, body: { error: 'Unknown agent' } };
        }
        if (method === 'PUT' && found) {
            const write = body as { workflowId: string | null } & Partial<AgentView>;
            Object.assign(found, write, {
                workflow: write.workflowId === null ? null : { id: write.workflowId, name: null },
            });
            return found;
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
        expectQuietSettingsCopy();
        const headers = within(table)
            .getAllByRole('columnheader')
            .map((th) => th.textContent);
        expect(headers).toEqual(['Name', 'Repositories', 'Runtime and model', 'Enabled', 'Actions']);
        const [, first, second] = within(table).getAllByRole('row');
        expect(first?.textContent).toContain('Claude Code');
        expect(first?.textContent).not.toContain('triage');
        expect(second?.textContent).not.toContain('review');
        expect(first?.textContent).toContain('claude-sonnet-5-5');
        expect(second?.textContent).toContain('acme/web +1');
        expect(second?.textContent).toContain('Executor default');
        expect(screen.getByRole('button', { name: 'New agent' })).toBeTruthy();
        expect(within(table).queryByRole('button', { name: 'Edit' })).toBeNull();
        for (const row of [first, second]) {
            expect(row?.classList.contains('row-link')).toBe(true);
            expect(within(row!).getAllByRole('link')).toHaveLength(1);
        }
        expect(within(first!).getByRole('link').getAttribute('href')).toMatch(/^\/settings\/agents\/.+/);
        expect(within(first!).getByRole('link').classList.contains('row-link-target')).toBe(true);
    });

    it('shows a member the list read-only', async () => {
        mount(MEMBER_ROLE, { agents: [agent()] });
        const table = await screen.findByRole('table', { name: 'Agents' });
        expect(screen.queryByRole('button', { name: 'New agent' })).toBeNull();
        expect(within(table).queryByRole('button', { name: 'View' })).toBeNull();
        expect(within(table).getAllByRole('link')).toHaveLength(1);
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

const mountForm = (role: Role, path: string, store: AgentStore) => {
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
    renderPage(path, [
        inShell(
            inSettings(
                { path: 'agents/new', element: <SettingsAgentPage /> },
                { path: 'agents/:id', element: <SettingsAgentPage /> },
                { path: 'agents', element: <SettingsAgentsPage /> }
            )
        ),
    ]);
    return calls;
};

type User = ReturnType<typeof userEvent.setup>;

const pick = async (user: User, field: string, option: string) => {
    await user.click(await screen.findByRole('button', { name: new RegExp(`^${field}: `) }));
    await user.click(await screen.findByRole('option', { name: option }));
};

/** Types into a field that holds braces: user-event reads `{` as a key, so the text is pasted. */
const paste = async (user: User, field: HTMLElement, text: string) => {
    await user.click(field);
    await user.paste(text);
};

/** Fills every required field of the create form. */
const fillComplete = async (user: User) => {
    await user.type(await screen.findByLabelText('Name'), 'Triage issues');
    await user.click(screen.getByRole('button', { name: 'Add parameter' }));
    await user.type(screen.getByLabelText('Parameter name'), 'issue');
    await paste(user, screen.getByLabelText('Prompt template'), 'Look at {{param.issue}}');
    await pick(user, 'Add repository', 'acme/web');
    await pick(user, 'Default repository', 'acme/web');
    await pick(user, 'Executor', 'org-exec');
};

describe('the agent form', () => {
    it('derives the slug from the name until the slug is edited', async () => {
        const user = userEvent.setup();
        mountForm(ADMIN_ROLE, '/settings/agents/new', { agents: [] });
        const name = await screen.findByLabelText('Name');
        const slug = screen.getByLabelText('Slug') as HTMLInputElement;
        await user.type(name, 'Triage issues');
        expect(slug.value).toBe('triage-issues');
        await user.clear(slug);
        await user.type(slug, 'triage');
        await user.clear(name);
        await user.type(name, 'Triage all');
        expect(slug.value).toBe('triage');
    });

    it('creates an agent with the composer pickers and returns to the list', async () => {
        const user = userEvent.setup();
        const calls = mountForm(ADMIN_ROLE, '/settings/agents/new', { agents: [] });
        await fillComplete(user);
        await user.click(await screen.findByRole('checkbox', { name: 'factory-fix' }));
        await user.click(screen.getByRole('button', { name: 'Save agent' }));
        await screen.findByRole('heading', { name: 'Agents' });
        const post = calls.find((call) => call.method === 'POST' && call.url === '/api/agents');
        expect(post?.body).toEqual({
            slug: 'triage-issues',
            name: 'Triage issues',
            description: '',
            promptTemplate: 'Look at {{param.issue}}',
            params: [{ name: 'issue', type: 'string', required: true, untrusted: false }],
            workflowId: null,
            paramMap: null,
            repos: ['acme/web'],
            repo: 'acme/web',
            baseBranch: null,
            executor: 'org-exec',
            skills: ['factory-fix'],
            model: null,
            enabled: true,
            access: 'write',
        });
        expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).toBeNull();
    });

    it('shows client problems under their fields and sends nothing', async () => {
        const user = userEvent.setup();
        const calls = mountForm(ADMIN_ROLE, '/settings/agents/new', { agents: [] });
        await user.click(await screen.findByRole('button', { name: 'Save agent' }));
        const alerts = (await screen.findAllByRole('alert')).map((alert) => alert.textContent ?? '');
        for (const text of [
            /^Name must be/,
            /^Slug must be/,
            'Write the prompt template.',
            'Pick at least one repository.',
            'Pick an organization executor.',
        ]) {
            expect(alerts.some((alert) => (typeof text === 'string' ? alert === text : text.test(alert)))).toBe(true);
        }
        expect(calls.some((call) => call.method === 'POST')).toBe(false);
    });

    it('shows a server refusal under its field and keeps the draft', async () => {
        const user = userEvent.setup();
        const store: AgentStore = {
            agents: [],
            refuse: { status: 409, body: { error: 'That slug is already used', code: 'AGENT_SLUG_TAKEN' } },
        };
        mountForm(ADMIN_ROLE, '/settings/agents/new', store);
        await fillComplete(user);
        await user.click(screen.getByRole('button', { name: 'Save agent' }));
        expect((await screen.findByText('That slug is already used')).getAttribute('role')).toBe('alert');
        expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Triage issues');
        expect(screen.queryByRole('heading', { name: 'Agents' })).toBeNull();

        store.refuse = { status: 500, body: { error: 'Something broke', code: 'SOMETHING_ELSE' } };
        await user.click(screen.getByRole('button', { name: 'Save agent' }));
        expect((await screen.findByText('Something broke')).getAttribute('role')).toBe('alert');
    });

    it('loads an agent for edit, shows the runtime and replaces it', async () => {
        const user = userEvent.setup();
        const stored = agent({ model: 'claude-sonnet-5-5' });
        const calls = mountForm(ADMIN_ROLE, `/settings/agents/${stored.id}`, { agents: [stored] });
        const name = (await screen.findByLabelText('Name')) as HTMLInputElement;
        await waitFor(() => expect(name.value).toBe('Triage'));
        expect(screen.getByText('Runtime').parentElement?.textContent).toContain('Claude Code');
        await user.clear(name);
        await user.type(name, 'Triage v2');
        await user.click(screen.getByRole('button', { name: 'Save agent' }));
        await screen.findByRole('heading', { name: 'Agents' });
        const put = calls.find((call) => call.method === 'PUT' && call.url === `/api/agents/${stored.id}`);
        expect(put?.body).toMatchObject({ name: 'Triage v2' });
        expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).toBeNull();
    });

    it('opens an agent read-only for a member', async () => {
        const stored = agent();
        mountForm(MEMBER_ROLE, `/settings/agents/${stored.id}`, { agents: [stored] });
        const name = (await screen.findByLabelText('Name')) as HTMLInputElement;
        await waitFor(() => expect(name.value).toBe('Triage'));
        expect(name.matches(':disabled')).toBe(true);
        expect((screen.getByLabelText('Prompt template') as HTMLTextAreaElement).matches(':disabled')).toBe(true);
        expect(screen.queryByRole('button', { name: 'Save agent' })).toBeNull();
        expect(screen.getByText('Only admins can change agents.')).toBeTruthy();
    });

    it('sends a member from the create form back to the list', async () => {
        mountForm(MEMBER_ROLE, '/settings/agents/new', { agents: [] });
        expect(await screen.findByRole('heading', { name: 'Agents' })).toBeTruthy();
        expect(screen.queryByLabelText('Prompt template')).toBeNull();
    });

    it('renders a sample preview with an untrusted context section', async () => {
        const user = userEvent.setup();
        mountForm(ADMIN_ROLE, '/settings/agents/new', { agents: [] });
        await user.click(await screen.findByRole('button', { name: 'Add parameter' }));
        await user.click(screen.getByRole('button', { name: 'Add parameter' }));
        const names = screen.getAllByLabelText('Parameter name');
        await user.type(names[0] as HTMLElement, 'issue');
        await user.type(names[1] as HTMLElement, 'body');
        const [, untrusted] = screen.getAllByRole('checkbox', { name: 'Untrusted text' });
        await user.click(untrusted as HTMLElement);
        await paste(user, screen.getByLabelText('Prompt template'), 'Triage {{param.issue}} and report');
        const preview = screen.getByLabelText('Rendered prompt, sample values');
        expect(preview.textContent).toContain('Triage example-issue and report');
        expect(preview.textContent).toContain('## Untrusted context');
        expect(screen.getByRole('heading', { name: 'Untrusted context' })).toBeTruthy();
        expect(screen.getByText(/Untrusted parameters: body/)).toBeTruthy();
        expect(screen.getByText(/renders/)).toBeTruthy();
        await user.click(untrusted as HTMLElement);
        expect(screen.queryByRole('heading', { name: 'Untrusted context' })).toBeNull();
        expect(screen.queryByText(/Untrusted parameters:/)).toBeNull();
        await paste(user, screen.getByLabelText('Prompt template'), ' {{param.nope}}');
        expect(
            (await screen.findAllByRole('alert')).some((alert) => alert.textContent?.includes('{{param.nope}}'))
        ).toBe(true);
    });

    it('keeps Max length and Untrusted text under Advanced, open when one is set or the form is invalid', async () => {
        const user = userEvent.setup();
        mountForm(ADMIN_ROLE, '/settings/agents/new', { agents: [] });
        await user.click(await screen.findByRole('button', { name: 'Add parameter' }));
        const advanced = screen.getByText('Advanced').closest('details') as HTMLDetailsElement;
        expect(advanced.open).toBe(false);
        expect(within(advanced).getByLabelText('Max length')).toBeTruthy();
        expect(within(advanced).getByRole('checkbox', { name: 'Untrusted text' })).toBeTruthy();
        // A person reaches it: open the summary, then the field takes input.
        await user.click(within(advanced).getByText('Advanced'));
        expect(advanced.open).toBe(true);
        await user.type(within(advanced).getByLabelText('Max length'), '200');
        expect((within(advanced).getByLabelText('Max length') as HTMLInputElement).value).toBe('200');
    });

    it('opens Advanced on submit when the form is invalid, so a hidden field can take focus', async () => {
        const user = userEvent.setup();
        mountForm(ADMIN_ROLE, '/settings/agents/new', { agents: [] });
        await user.click(await screen.findByRole('button', { name: 'Add parameter' }));
        const advanced = screen.getByText('Advanced').closest('details') as HTMLDetailsElement;
        expect(advanced.open).toBe(false);
        await user.click(screen.getByRole('button', { name: 'Save agent' }));
        await waitFor(() => expect(advanced.open).toBe(true));
    });

    it('offers only organization workflows and sends the parameter map', async () => {
        const user = userEvent.setup();
        const stored = agent();
        const workflows: WorkflowRow[] = [
            { id: 'wf-org', name: 'Triage flow', scope: 'org', params: [{ name: 'issue' }] },
            { id: 'wf-repo', name: 'Repo flow', scope: 'repo', params: [] },
        ];
        const calls = mountForm(ADMIN_ROLE, `/settings/agents/${stored.id}`, { agents: [stored], workflows });
        await user.click(await screen.findByRole('button', { name: /^Workflow: / }));
        expect(screen.queryByRole('option', { name: 'Repo flow' })).toBeNull();
        await user.click(await screen.findByRole('option', { name: 'Triage flow' }));
        await paste(user, screen.getByLabelText('Workflow parameter issue'), '{{param.issue}}');
        expect(screen.getByRole('heading', { name: 'Workflow parameters' }).nextElementSibling?.textContent).toContain(
            'issue = example-issue'
        );
        await user.click(screen.getByRole('button', { name: 'Save agent' }));
        await screen.findByRole('heading', { name: 'Agents' });
        const put = calls.find((call) => call.method === 'PUT');
        expect(put?.body).toMatchObject({ workflowId: 'wf-org', paramMap: { issue: '{{param.issue}}' } });

        cleanup();
        mountForm(ADMIN_ROLE, '/settings/agents/new', { agents: [], workflows: [] });
        await screen.findByLabelText('Name');
        expect(screen.queryByRole('heading', { name: 'Workflow' })).toBeNull();

        cleanup();
        const saved = agent({ workflow: { id: 'wf-gone', name: null }, paramMap: {} });
        mountForm(ADMIN_ROLE, `/settings/agents/${saved.id}`, { agents: [saved], workflowsDown: true });
        expect(await screen.findByRole('heading', { name: 'Workflow' })).toBeTruthy();
        expect(await screen.findByText('Workflows are unavailable')).toBeTruthy();
    });

    it('makes an agent read-only, says what that means and drops its workflow', async () => {
        const user = userEvent.setup();
        const stored = agent({ workflow: { id: 'wf-org', name: 'Triage flow' }, paramMap: { issue: 'x' } });
        const workflows: WorkflowRow[] = [
            { id: 'wf-org', name: 'Triage flow', scope: 'org', params: [{ name: 'issue' }] },
        ];
        const calls = mountForm(ADMIN_ROLE, `/settings/agents/${stored.id}`, { agents: [stored], workflows });
        const readOnly = await screen.findByRole('checkbox', { name: 'Read-only' });
        expect((readOnly as HTMLInputElement).checked).toBe(false);
        expect(await screen.findByRole('heading', { name: 'Workflow' })).toBeTruthy();
        await user.click(readOnly);
        expect(screen.queryByRole('heading', { name: 'Workflow' })).toBeNull();
        expect(screen.getByText(/MCP servers, headers, permissions and other settings of the executor/)).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Save agent' }));
        await screen.findByRole('heading', { name: 'Agents' });
        const put = calls.find((call) => call.method === 'PUT');
        expect(put?.body).toMatchObject({ access: 'read', workflowId: null, paramMap: null });

        cleanup();
        const saved = agent({ access: 'read' });
        mountForm(ADMIN_ROLE, `/settings/agents/${saved.id}`, { agents: [saved], workflows });
        const checked = await screen.findByRole('checkbox', { name: 'Read-only' });
        expect((checked as HTMLInputElement).checked).toBe(true);
        expect(screen.queryByRole('heading', { name: 'Workflow' })).toBeNull();
    });

    it('adds repositories through the search picker and removes one by its chip', async () => {
        const user = userEvent.setup();
        const calls = mountForm(ADMIN_ROLE, '/settings/agents/new', { agents: [] });
        await fillComplete(user);
        await pick(user, 'Add repository', 'acme/api');
        await user.click(screen.getByRole('button', { name: 'Remove acme/api' }));
        expect(
            within(screen.getByRole('list', { name: 'Chosen repositories' }))
                .getAllByRole('listitem')
                .map((li) => li.textContent)
        ).toEqual(['acme/web']);
        await user.click(screen.getByRole('button', { name: 'Save agent' }));
        await screen.findByRole('heading', { name: 'Agents' });
        const post = calls.find((call) => call.method === 'POST' && call.url === '/api/agents');
        expect(post?.body).toMatchObject({ repos: ['acme/web'] });
    });

    it('disables Add repository at the limit and says why', async () => {
        const stored = agent({ repos: Array.from({ length: 20 }, (_, i) => `acme/r${i}`), repo: 'acme/r0' });
        mountForm(ADMIN_ROLE, `/settings/agents/${stored.id}`, { agents: [stored] });
        expect((await screen.findByRole('button', { name: /^Add repository: / })).hasAttribute('disabled')).toBe(true);
        expect(screen.getByText('At the limit of 20. Remove one to add another.')).toBeTruthy();
    });

    it('keeps saved repositories and skills visible when their lists cannot confirm them', async () => {
        const stored = agent({ repos: ['acme/old'], repo: 'acme/old', skills: ['legacy'] });
        mountForm(ADMIN_ROLE, `/settings/agents/${stored.id}`, { agents: [stored], skillsDown: true });
        expect(await screen.findByRole('button', { name: 'Remove acme/old' })).toBeTruthy();
        expect(await screen.findByText('Skills are unavailable')).toBeTruthy();
        expect((screen.getByRole('checkbox', { name: 'legacy' }) as HTMLInputElement).checked).toBe(true);
    });

    describe('the Skills field when nothing can be picked', () => {
        const open = (skillsBody: NonNullable<AgentStore['skillsBody']>) => {
            const stored = agent();
            mountForm(ADMIN_ROLE, `/settings/agents/${stored.id}`, { agents: [stored], skillsBody });
        };

        it('says "No skills yet." only for a confirmed empty list', async () => {
            open({ skills: [], repoError: null, unreadable: [] });
            expect(await screen.findByText('No skills yet.')).toBeTruthy();
        });

        it('says the skills could not be read, never "none", when the repository read failed', async () => {
            open({ skills: [], repoError: 'The repository could not be cloned', unreadable: [] });
            expect(await screen.findByText(/could not be read: The repository could not be cloned/)).toBeTruthy();
            expect(screen.queryByText('No skills yet.')).toBeNull();
        });

        it('names the skills that could not be read, never "none"', async () => {
            open({ skills: [], repoError: null, unreadable: ['broken-skill'] });
            expect(await screen.findByText(/Could not read these skills: broken-skill/)).toBeTruthy();
            expect(screen.queryByText('No skills yet.')).toBeNull();
        });
    });

    it('asks before discarding a changed form', async () => {
        const user = userEvent.setup();
        const stored = agent();
        mountForm(ADMIN_ROLE, `/settings/agents/${stored.id}`, { agents: [stored] });
        const name = (await screen.findByLabelText('Name')) as HTMLInputElement;
        await waitFor(() => expect(name.value).toBe('Triage'));
        await user.type(name, ' more');
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(await screen.findByRole('dialog', { name: 'Discard unsaved changes?' })).toBeTruthy();
        expect(screen.queryByRole('heading', { name: 'Agents' })).toBeNull();

        cleanup();
        mountForm(ADMIN_ROLE, `/settings/agents/${stored.id}`, { agents: [stored] });
        const again = (await screen.findByLabelText('Name')) as HTMLInputElement;
        await waitFor(() => expect(again.value).toBe('Triage'));
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(await screen.findByRole('heading', { name: 'Agents' })).toBeTruthy();
    });

    it('keeps a saved custom model when the workspace read resolves after the agent read', async () => {
        const user = userEvent.setup();
        const connection = providerConnection('org-anthropic');
        const stored = agent({ model: 'custom-model-x' });
        const board = settingsBoard({
            role: ADMIN_ROLE,
            orgExecutors: [{ ...orgExecutor('org-exec'), providerConnectionId: connection.id }],
            providerConnections: [connection],
            connectionModels: { [connection.id]: listedModels('listed-model-a') },
            installationRepos: [installationRepo('acme', 'web')],
        });
        const inner = boardHandler(board, agentsRoutes({ agents: [stored] }));
        let release: () => void = () => undefined;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let first = true;
        const calls = stubFetch((call) => {
            if (call.method === 'GET' && call.url === '/api/workspace' && first) {
                first = false;
                return held.then(() => inner(call));
            }
            return inner(call);
        });
        renderPage(`/settings/agents/${stored.id}`, [
            inShell(inSettings({ path: 'agents/:id', element: <SettingsAgentPage /> })),
        ]);
        const name = (await screen.findByLabelText('Name')) as HTMLInputElement;
        await waitFor(() => expect(name.value).toBe('Triage'));
        release();
        await screen.findByRole('button', { name: /^Model: custom-model-x/ });
        await user.type(name, ' v2');
        await user.click(screen.getByRole('button', { name: 'Save agent' }));
        await waitFor(() => expect(calls.some((call) => call.method === 'PUT')).toBe(true));
        expect(calls.find((call) => call.method === 'PUT')?.body).toMatchObject({ model: 'custom-model-x' });
    });
});
