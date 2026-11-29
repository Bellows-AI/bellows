import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SITE_HELP } from '../src/components/JiraConnectionDialog.js';
import { LINEAR_WORKSPACE_HELP } from '../src/components/LinearConnectionDialog.js';
import { ALLOW_COMMENTS_LABEL } from '../src/components/WriteConsentDialog.js';
import { SettingsIntegrationsCatalogPage } from '../src/pages/SettingsIntegrationsCatalogPage.js';
import { inSettings, inShell, renderAt, renderPage, stubFetch, type FetchHandler } from './dom.js';
import { boardHandler, connection, settingsBoard } from './settings-board.js';

const renderPageAt = (path: string) =>
    renderPage(path, [
        inShell(inSettings({ path: 'integrations/available', element: <SettingsIntegrationsCatalogPage /> })),
    ]);

/** The Browse integrations catalog on its real route over a stubbed board. */

const PATH = '/settings/integrations/available';
const CONSENT_URL = 'https://auth.example.test/authorize?state=s';

afterEach(() => vi.unstubAllGlobals());

const spyNavigation = () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    return assign;
};

/** Either oauth provider's authorization start. */
const START = /^\/api\/integrations\/(jira|linear)\/authorizations$/;

/** The board with `GET /api/integrations` and/or `GET /api/connections` answered by hand. */
const board = (replies: { config?: unknown; connections?: unknown; start?: unknown } = {}): FetchHandler =>
    boardHandler(settingsBoard(), ({ method, url }) => {
        if (method === 'GET' && url === '/api/integrations' && replies.config !== undefined) return replies.config;
        if (method === 'GET' && url === '/api/connections' && replies.connections !== undefined) {
            return replies.connections as never;
        }
        if (method === 'POST' && START.test(url) && replies.start !== undefined) {
            return replies.start as never;
        }
    });

/** The category filter buttons, the only buttons with a pressed state. */
const filterNames = () =>
    screen
        .getAllByRole('button')
        .filter((button) => button.hasAttribute('aria-pressed'))
        .map((button) => button.textContent);

const card = async (name: string) => within(await screen.findByRole('listitem', { name }));

describe('the integrations catalog', () => {
    it('has the page heading, a Back link and a pressed-state filter per category it lists', async () => {
        stubFetch(board());
        renderPageAt(PATH);

        expect(await screen.findByRole('heading', { level: 1, name: 'Browse integrations' })).toBeTruthy();
        expect(screen.getByRole('link', { name: /Back/ }).getAttribute('href')).toBe('/settings/integrations');
        expect(filterNames()).toEqual(['All', 'Issue tracking', 'CI / DevOps']);
        for (const name of ['All', 'Issue tracking', 'CI / DevOps']) {
            expect(screen.getByRole('button', { name }).getAttribute('aria-pressed')).toBe(
                name === 'All' ? 'true' : 'false'
            );
        }
    });

    it('filters to one category and marks the pressed button', async () => {
        const user = userEvent.setup();
        stubFetch(board());
        renderPageAt(PATH);

        await user.click(await screen.findByRole('button', { name: 'CI / DevOps' }));
        const list = within(screen.getByRole('list', { name: 'Available integrations' }));
        const names = list.getAllByRole('listitem').map((item) => item.getAttribute('aria-label'));
        expect(names).toEqual(['GitHub']);
        expect(screen.getByRole('button', { name: 'CI / DevOps' }).getAttribute('aria-pressed')).toBe('true');
        expect(screen.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('false');
    });

    it('lists only the providers something is behind, never a planned one', async () => {
        stubFetch(board());
        renderPageAt(PATH);

        await card('Jira');
        const list = within(screen.getByRole('list', { name: 'Available integrations' }));
        expect(list.getAllByRole('listitem').map((item) => item.getAttribute('aria-label'))).toEqual([
            'Jira',
            'Linear',
            'GitHub',
        ]);
        expect(screen.queryByText('Planned')).toBeNull();
    });

    it('offers Connect for a configured Jira with no connection, and posts the integrations page as returnTo', async () => {
        const user = userEvent.setup();
        const assign = spyNavigation();
        const calls = stubFetch(board({ start: { status: 201, body: { authorizeUrl: CONSENT_URL } } }));
        renderPageAt(PATH);

        await user.click((await card('Jira')).getByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
        await user.click(within(dialog).getByRole('button', { name: 'Continue to Atlassian' }));

        await waitFor(() => expect(assign).toHaveBeenCalledWith(CONSENT_URL));
        const post = calls.find((call) => call.method === 'POST');
        expect(post?.url).toBe('/api/integrations/jira/authorizations');
        expect(post?.body).toMatchObject({ access: 'read', returnTo: '/settings/integrations' });
    });

    it('shows Connected, a Manage link to the overview and Connect another for a provider with rows', async () => {
        stubFetch(
            boardHandler(
                settingsBoard({
                    connections: [connection('acme-example.atlassian.net'), connection('beta-example.atlassian.net')],
                })
            )
        );
        renderPageAt(PATH);

        const jira = await card('Jira');
        expect(await jira.findByText('Connected')).toBeTruthy();
        expect(jira.getByRole('link', { name: /Manage/ }).getAttribute('href')).toBe('/settings/integrations');
        expect(jira.getByRole('button', { name: 'Connect another' })).toBeTruthy();
    });

    it('says Not configured on this deployment, with no Connect, when Jira is not configured', async () => {
        stubFetch(boardHandler(settingsBoard({ jiraConfigured: false })));
        renderPageAt(PATH);

        const jira = await card('Jira');
        expect(await jira.findByText('Not configured on this deployment')).toBeTruthy();
        expect(jira.queryByRole('button', { name: /Connect/ })).toBeNull();
    });

    it.each([
        ['a 500', { status: 500, body: { error: 'database is down' } }],
        ['a 404', { status: 404, body: { error: 'No such route' } }],
        ['a 401', { status: 401, body: { error: 'no session' } }],
        ['a malformed body', { integrations: [{ provider: 'jira', configured: 'yes' }] }],
        ['a body that is not a list', { integrations: 'nope' }],
        ['an answer with no Jira entry', { integrations: [] }],
    ])(
        'says it could not check, with a retry and neither Connect nor Not configured, after %s',
        async (_name, config) => {
            const user = userEvent.setup();
            stubFetch(board({ config }));
            renderPageAt(PATH);

            const jira = await card('Jira');
            expect(await jira.findByText('Could not check whether Jira is available')).toBeTruthy();
            expect(jira.queryByRole('button', { name: /Connect/ })).toBeNull();
            expect(jira.queryByText('Not configured on this deployment')).toBeNull();
            expect(jira.getByRole('button', { name: 'Retry' }).className).toBe('tertiary');
            // The retry asks again.
            stubFetch(board());
            await user.click(jira.getByRole('button', { name: 'Retry' }));
            expect(await jira.findByRole('button', { name: 'Connect' })).toBeTruthy();
        }
    );

    it('shows neither Connected nor Manage when the connections read fails', async () => {
        stubFetch(board({ connections: { status: 500, body: { error: 'database is down' } } }));
        renderPageAt(PATH);

        const jira = await card('Jira');
        await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('database is down'));
        expect(jira.queryByText('Connected')).toBeNull();
        expect(jira.queryByRole('link', { name: /Manage/ })).toBeNull();
    });

    it('offers a filter only for a category it has a provider in', async () => {
        stubFetch(board());
        const { INTEGRATION_CATALOG } = await import('@factory-ai/core/integrations');
        renderAt(
            <SettingsIntegrationsCatalogPage providers={INTEGRATION_CATALOG.filter((p) => p.id === 'jira')} />,
            PATH
        );

        await card('Jira');
        expect(filterNames()).toEqual(['All', 'Issue tracking']);
    });

    it('a second oauth provider gets its own state: its own configuration entry and only its own rows', async () => {
        const { INTEGRATION_CATALOG } = await import('@factory-ai/core/integrations');
        const jira = INTEGRATION_CATALOG.find((p) => p.id === 'jira')!;
        const fake = {
            id: 'fake',
            label: 'Fake Tracker',
            category: jira.category,
            availability: jira.availability,
            description: 'A stand-in.',
        };
        stubFetch(
            board({
                config: {
                    integrations: [
                        { provider: 'jira', configured: false },
                        { provider: 'fake', configured: true },
                    ],
                },
                connections: { connections: [connection('acme-example.atlassian.net')] },
            })
        );
        renderAt(<SettingsIntegrationsCatalogPage providers={[jira, fake]} />, PATH);

        const jiraCard = await card('Jira');
        expect(await jiraCard.findByText('Connected')).toBeTruthy();
        expect(await jiraCard.findByText('Not configured on this deployment')).toBeTruthy();
        const fakeCard = await card('Fake Tracker');
        expect(fakeCard.queryByText('Connected')).toBeNull();
        expect(fakeCard.queryByText('Not configured on this deployment')).toBeNull();
        expect(fakeCard.queryByText(/Could not check/)).toBeNull();
        // No connect dialog is registered for it, so it offers no Connect.
        expect(fakeCard.queryByRole('button', { name: /Connect/ })).toBeNull();
    });

    it('lists GitHub as an organization integration linking to Repositories, never connectable or Connected', async () => {
        stubFetch(boardHandler(settingsBoard({ connections: [connection('acme-example.atlassian.net')] })));
        renderPageAt(PATH);

        const github = await card('GitHub');
        expect(github.getByText('Organization')).toBeTruthy();
        expect(github.getByRole('link').getAttribute('href')).toBe('/settings/repos');
        expect(github.queryByRole('button', { name: /Connect/ })).toBeNull();
        expect(github.queryByText('Connected')).toBeNull();
    });

    it('Connect posts the site and write access from the dialog', async () => {
        const user = userEvent.setup();
        const assign = spyNavigation();
        const calls = stubFetch(board({ start: { status: 201, body: { authorizeUrl: CONSENT_URL } } }));
        renderPageAt(PATH);

        await user.click((await card('Jira')).getByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
        expect(dialog.textContent).toContain(SITE_HELP);
        await user.type(within(dialog).getByLabelText('Jira site (optional)'), 'e2e-site.atlassian.net');
        await user.click(within(dialog).getByRole('checkbox', { name: ALLOW_COMMENTS_LABEL }));
        await user.click(within(dialog).getByRole('button', { name: 'Continue to Atlassian' }));

        await waitFor(() => expect(assign).toHaveBeenCalledWith(CONSENT_URL));
        expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
            access: 'write',
            site: 'e2e-site.atlassian.net',
            returnTo: '/settings/integrations',
        });
    });

    it('shows a start refusal beside the control and lets the member try again', async () => {
        const user = userEvent.setup();
        spyNavigation();
        stubFetch(
            board({ start: { status: 503, body: { error: 'Jira OAuth is not configured on this deployment' } } })
        );
        renderPageAt(PATH);

        await user.click((await card('Jira')).getByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
        await user.click(within(dialog).getByRole('button', { name: 'Continue to Atlassian' }));

        expect((await within(dialog).findByRole('alert')).textContent).toContain('not configured on this deployment');
        expect(
            (within(dialog).getByRole('button', { name: 'Continue to Atlassian' }) as HTMLButtonElement).disabled
        ).toBe(false);
    });

    it('Connect on a configured Linear opens its own dialog, with no site field, and posts no site', async () => {
        const user = userEvent.setup();
        const assign = spyNavigation();
        const calls = stubFetch(board({ start: { status: 201, body: { authorizeUrl: CONSENT_URL } } }));
        renderPageAt(PATH);

        const linear = await card('Linear');
        expect(linear.getByText('Let tasks look up and comment on your Linear issues.')).toBeTruthy();
        await user.click(linear.getByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Linear' });
        expect(within(dialog).queryByRole('textbox')).toBeNull();
        expect(dialog.textContent).toContain(LINEAR_WORKSPACE_HELP);
        await user.click(within(dialog).getByRole('checkbox', { name: ALLOW_COMMENTS_LABEL }));
        await user.click(within(dialog).getByRole('button', { name: 'Continue to Linear' }));

        await waitFor(() => expect(assign).toHaveBeenCalledWith(CONSENT_URL));
        const post = calls.find((call) => call.method === 'POST');
        expect(post?.url).toBe('/api/integrations/linear/authorizations');
        expect(post?.body).toEqual({ access: 'write', returnTo: '/settings/integrations' });
    });

    it('Linear asks for read access by default, and Cancel closes the dialog having sent nothing', async () => {
        const user = userEvent.setup();
        const calls = stubFetch(board());
        renderPageAt(PATH);

        await user.click((await card('Linear')).getByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Linear' });
        expect((within(dialog).getByRole('checkbox', { name: ALLOW_COMMENTS_LABEL }) as HTMLInputElement).checked).toBe(
            false
        );
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Connect Linear' })).toBeNull());
        expect(calls.some((call) => call.method === 'POST')).toBe(false);
    });

    it('says Not configured for an unconfigured Linear while Jira keeps its own Connect', async () => {
        stubFetch(boardHandler(settingsBoard({ linearConfigured: false })));
        renderPageAt(PATH);

        const linear = await card('Linear');
        expect(await linear.findByText('Not configured on this deployment')).toBeTruthy();
        expect(linear.queryByRole('button', { name: /Connect/ })).toBeNull();
        const jira = await card('Jira');
        expect(await jira.findByRole('button', { name: 'Connect' })).toBeTruthy();
        expect(jira.queryByText('Not configured on this deployment')).toBeNull();
    });

    it('an answer with no Linear entry is could-not-check for Linear only, never Not configured', async () => {
        stubFetch(board({ config: { integrations: [{ provider: 'jira', configured: true }] } }));
        renderPageAt(PATH);

        const linear = await card('Linear');
        expect(await linear.findByText('Could not check whether Linear is available')).toBeTruthy();
        expect(linear.queryByText('Not configured on this deployment')).toBeNull();
        expect(linear.queryByRole('button', { name: /Connect/ })).toBeNull();
        expect(await (await card('Jira')).findByRole('button', { name: 'Connect' })).toBeTruthy();
    });

    it('shows a Linear start refusal inside its dialog', async () => {
        const user = userEvent.setup();
        spyNavigation();
        stubFetch(
            board({ start: { status: 503, body: { error: 'Linear OAuth is not configured on this deployment' } } })
        );
        renderPageAt(PATH);

        await user.click((await card('Linear')).getByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Linear' });
        await user.click(within(dialog).getByRole('button', { name: 'Continue to Linear' }));
        expect((await within(dialog).findByRole('alert')).textContent).toContain('not configured on this deployment');
    });
});
