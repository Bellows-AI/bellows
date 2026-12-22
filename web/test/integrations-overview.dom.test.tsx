import { MEMBER_ROLE } from '@factory-ai/core/contract';
import userEvent from '@testing-library/user-event';
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SettingsIntegrationsPage } from '../src/pages/SettingsIntegrationsPage.js';
import { SettingsIntegrationsCatalogPage } from '../src/pages/SettingsIntegrationsCatalogPage.js';
import { SettingsIntegrationDetailPage } from '../src/pages/SettingsIntegrationDetailPage.js';
import { inSettings, inShell, OPEN_BOARD_SESSION, renderPage, stubFetch, type FetchHandler } from './dom.js';
import { boardHandler, connection, orgConnection, settingsBoard } from './settings-board.js';

const renderPageAt = (path: string) =>
    renderPage(path, [
        inShell(
            inSettings(
                { path: 'integrations', element: <SettingsIntegrationsPage /> },
                { path: 'integrations/available', element: <SettingsIntegrationsCatalogPage /> },
                { path: 'integrations/:provider/:connectionId', element: <SettingsIntegrationDetailPage /> }
            )
        ),
    ]);

/** The Integrations overview mounted on its real route over a stubbed board. */

const PATH = '/settings/integrations';

const withConnections = (reply: unknown): FetchHandler =>
    boardHandler(settingsBoard(), ({ method, url }) =>
        method === 'GET' && url === '/api/connections' ? (reply as never) : undefined
    );

describe('the Integrations overview', () => {
    it('lists each connection as a link to its own page, distinguishing two sites of one provider', async () => {
        const first = connection('acme-example.atlassian.net', { account: 'dev@acme-example.test' });
        const second = connection('beta-example.atlassian.net', { account: 'ops@beta-example.test' });
        stubFetch(withConnections({ connections: [first, second] }));
        renderPageAt(PATH);

        expect(await screen.findByRole('heading', { level: 1, name: 'Integrations' })).toBeTruthy();
        const one = await screen.findByRole('link', {
            name: /Jira.*acme-example\.atlassian\.net.*dev@acme-example\.test/,
        });
        const two = await screen.findByRole('link', {
            name: /Jira.*beta-example\.atlassian\.net.*ops@beta-example\.test/,
        });
        expect(one.getAttribute('href')).toBe(`/settings/integrations/jira/${first.id}`);
        expect(two.getAttribute('href')).toBe(`/settings/integrations/jira/${second.id}`);
        expect(within(one).getByText('Connected')).toBeTruthy();
        expect(within(two).getByText('Connected')).toBeTruthy();
    });

    it('lists a Linear connection beside a Jira one, each linking to its own provider page', async () => {
        const jira = connection('acme-example.atlassian.net', { account: 'dev@acme-example.test' });
        const linear = connection('acme', { provider: 'linear', account: 'dev@acme-example.test' });
        stubFetch(withConnections({ connections: [jira, linear] }));
        renderPageAt(PATH);

        const jiraLink = await screen.findByRole('link', { name: /Jira.*acme-example\.atlassian\.net/ });
        const linearLink = await screen.findByRole('link', { name: /Linear.*acme.*dev@acme-example\.test/ });
        expect(jiraLink.getAttribute('href')).toBe(`/settings/integrations/jira/${jira.id}`);
        expect(linearLink.getAttribute('href')).toBe(`/settings/integrations/linear/${linear.id}`);
        expect(within(linearLink).getByText('Connected')).toBeTruthy();
    });

    it('shows the Linear connected sentence for its callback', async () => {
        stubFetch(withConnections({ connections: [] }));
        renderPageAt(`${PATH}?integration=linear&result=connected`);

        expect(await screen.findByText('Linear connected.')).toBeTruthy();
    });

    it('says Needs reconnect for a connection whose grant needs reconnecting', async () => {
        stubFetch(
            withConnections({ connections: [connection('acme-example.atlassian.net', { needsReconnect: true })] })
        );
        renderPageAt(PATH);

        const link = await screen.findByRole('link', { name: /acme-example\.atlassian\.net/ });
        expect(within(link).getByText('Needs reconnect')).toBeTruthy();
        expect(within(link).queryByText('Connected')).toBeNull();
    });

    it('announces a failed read as an alert, with no empty-state sentence', async () => {
        stubFetch(withConnections({ status: 500, body: { error: 'database is down' } }));
        renderPageAt(PATH);

        expect((await screen.findByRole('alert')).textContent).toContain('database is down');
        expect(screen.queryByText('No integrations connected yet.')).toBeNull();
    });

    it('treats a malformed row as an error, not as an empty list', async () => {
        stubFetch(withConnections({ connections: [{ id: 'x', provider: 'jira' }] }));
        renderPageAt(PATH);

        expect((await screen.findByRole('alert')).textContent).toMatch(/unexpected response shape/);
        expect(screen.queryByText('No integrations connected yet.')).toBeNull();
    });

    it('treats a row without needsReconnect as malformed', async () => {
        const { needsReconnect: _needsReconnect, ...old } = connection('acme-example.atlassian.net');
        stubFetch(withConnections({ connections: [old] }));
        renderPageAt(PATH);

        expect((await screen.findByRole('alert')).textContent).toMatch(/unexpected response shape/);
    });

    it('says the session expired on a 401, not that nothing is connected', async () => {
        stubFetch(withConnections({ status: 401, body: { error: 'no session' } }));
        renderPageAt(PATH);

        expect((await screen.findByRole('alert')).textContent).toContain('Your session expired');
        expect(screen.queryByText('No integrations connected yet.')).toBeNull();
    });

    it('offers Browse as the way to connect when nothing is connected', async () => {
        stubFetch(withConnections({ connections: [] }));
        renderPageAt(PATH);

        expect(await screen.findByText('No integrations connected yet.')).toBeTruthy();
        const links = screen.getAllByRole('link', { name: /Browse integrations/ });
        expect(links.length).toBeGreaterThan(1);
        for (const link of links) expect(link.getAttribute('href')).toBe('/settings/integrations/available');
    });

    it('has a Browse integrations call to action in the header', async () => {
        stubFetch(withConnections({ connections: [connection('acme-example.atlassian.net')] }));
        renderPageAt(PATH);

        await screen.findByRole('link', { name: /acme-example\.atlassian\.net/ });
        const browse = screen.getByRole('link', { name: 'Browse integrations' });
        expect(browse.getAttribute('href')).toBe('/settings/integrations/available');
    });

    it('previews the organization providers read-only, and never a planned one', async () => {
        stubFetch(withConnections({ connections: [connection('acme-example.atlassian.net')] }));
        renderPageAt(PATH);

        await screen.findByRole('link', { name: /acme-example\.atlassian\.net/ });
        const preview = within(screen.getByRole('list', { name: 'Available integrations' }));
        expect(preview.getAllByRole('listitem').map((item) => item.getAttribute('aria-label'))).toEqual(['GitHub']);
        expect(preview.getByText('Organization')).toBeTruthy();
        expect(screen.queryByText('Planned')).toBeNull();
        expect(preview.queryByRole('button')).toBeNull();
        expect(preview.queryByRole('link')).toBeNull();
    });

    it('shows the connected sentence once for a successful callback, then drops it from the URL', async () => {
        stubFetch(withConnections({ connections: [] }));
        const { router } = renderPageAt(`${PATH}?integration=jira&result=connected`);

        expect(await screen.findByText('Jira connected.')).toBeTruthy();
        await waitFor(() => expect(router.state.location.search).toBe(''));
        expect(screen.getAllByText('Jira connected.')).toHaveLength(1);
    });

    it.each(['error', 'state-mismatch'])('shows a failed callback (%s) in the bad banner', async (result) => {
        stubFetch(withConnections({ connections: [] }));
        renderPageAt(`${PATH}?integration=jira&result=${result}`);

        const banner = await screen.findByText(`Jira connection failed (${result}).`);
        expect(banner.closest('.banner-bad')).not.toBeNull();
    });

    it('reads and renders the list for the open-mode local caller', async () => {
        const row = connection('acme-example.atlassian.net');
        const calls = stubFetch(
            boardHandler(settingsBoard({ connections: [row] }), ({ method, url }) =>
                method === 'GET' && url === '/api/auth/me' ? (OPEN_BOARD_SESSION as never) : undefined
            )
        );
        renderPageAt(PATH);

        expect(await screen.findByRole('link', { name: /acme-example\.atlassian\.net/ })).toBeTruthy();
        await waitFor(() => expect(calls.some((call) => call.url === '/api/connections')).toBe(true));
    });
});

describe('the organization connections', () => {
    it('lists the organization Jira connection in its own section, apart from personal ones', async () => {
        const mine = connection('acme-example.atlassian.net', { account: 'dev@acme-example.test' });
        const shared = orgConnection('corp-example.atlassian.net');
        stubFetch(withConnections({ connections: [mine, shared] }));
        renderPageAt(PATH);

        const section = await screen.findByRole('region', { name: 'Organization connections' });
        expect(within(section).getByText('corp-example.atlassian.net')).toBeTruthy();
        expect(within(section).getByText('svc-bot@example.com')).toBeTruthy();
        expect(within(section).getByText('Added by Admin A on 2026-09-01')).toBeTruthy();
        expect(within(section).getByText('Connected')).toBeTruthy();
        expect(within(section).queryByRole('link')).toBeNull();
        const personal = screen.getByRole('list', { name: 'Connected integrations' });
        expect(within(personal).queryByText(/corp-example/)).toBeNull();
        expect(within(personal).getByRole('link', { name: /acme-example\.atlassian\.net/ })).toBeTruthy();
    });

    it('says Needs attention for an organization connection whose token Jira rejected', async () => {
        const shared = orgConnection('corp-example.atlassian.net', { needsReconnect: true });
        stubFetch(withConnections({ connections: [shared] }));
        renderPageAt(PATH);

        const section = await screen.findByRole('region', { name: 'Organization connections' });
        expect(within(section).getByText('Needs attention')).toBeTruthy();
        expect(within(section).getByText(/^Jira rejected the token\./)).toBeTruthy();
    });

    it('says only when an organization connection was added once the board no longer knows who added it', async () => {
        stubFetch(withConnections({ connections: [orgConnection('corp-example.atlassian.net', { createdBy: null })] }));
        renderPageAt(PATH);

        const section = await screen.findByRole('region', { name: 'Organization connections' });
        expect(within(section).getByText('Added on 2026-09-01')).toBeTruthy();
    });

    it('treats a row without ownership as malformed', async () => {
        const { ownership: _ownership, ...old } = connection('acme-example.atlassian.net');
        stubFetch(withConnections({ connections: [old] }));
        renderPageAt(PATH);

        expect((await screen.findByRole('alert')).textContent).toMatch(/unexpected response shape/);
    });

    it('an admin adds the organization Jira connection with a site, the service account email and a token', async () => {
        const board = settingsBoard();
        const calls = stubFetch(
            boardHandler(board, (call) => {
                if (call.method !== 'POST' || call.url !== '/api/connections/organization') return;
                board.connections = [orgConnection('corp-example.atlassian.net')];
                return { status: 201, body: {} };
            })
        );
        renderPageAt(PATH);
        const user = userEvent.setup();

        await user.click(await screen.findByRole('button', { name: 'Add organization Jira connection' }));
        const dialog = await screen.findByRole('dialog', { name: 'Add organization Jira connection' });
        await user.type(within(dialog).getByLabelText('Jira site'), 'corp-example.atlassian.net');
        await user.type(within(dialog).getByLabelText('Service account email'), 'svc-bot@example.com');
        await user.type(within(dialog).getByLabelText('API token'), 'stub-token-1');
        await user.click(within(dialog).getByRole('button', { name: 'Save connection' }));

        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(calls.find((c) => c.method === 'POST' && c.url === '/api/connections/organization')?.body).toEqual({
            provider: 'jira',
            site: 'corp-example.atlassian.net',
            email: 'svc-bot@example.com',
            token: 'stub-token-1',
        });
        const section = screen.getByRole('region', { name: 'Organization connections' });
        expect(await within(section).findByText('corp-example.atlassian.net')).toBeTruthy();
        expect(document.body.textContent).not.toContain('stub-token-1');
    });

    it('a rejected token keeps the dialog open with the board message and clears the token field', async () => {
        stubFetch(
            boardHandler(settingsBoard(), (call) =>
                call.method === 'POST' && call.url === '/api/connections/organization'
                    ? { status: 422, body: { error: 'Jira rejected the token.', code: 'JIRA_TOKEN_REJECTED' } }
                    : undefined
            )
        );
        renderPageAt(PATH);
        const user = userEvent.setup();

        await user.click(await screen.findByRole('button', { name: 'Add organization Jira connection' }));
        const dialog = await screen.findByRole('dialog', { name: 'Add organization Jira connection' });
        await user.type(within(dialog).getByLabelText('Jira site'), 'corp-example.atlassian.net');
        await user.type(within(dialog).getByLabelText('Service account email'), 'svc-bot@example.com');
        await user.type(within(dialog).getByLabelText('API token'), 'stub-token-1');
        await user.click(within(dialog).getByRole('button', { name: 'Save connection' }));

        expect((await within(dialog).findByRole('alert')).textContent).toBe('Jira rejected the token.');
        expect((within(dialog).getByLabelText('API token') as HTMLInputElement).value).toBe('');
    });

    it('an admin replaces the token of the organization connection', async () => {
        const shared = orgConnection('corp-example.atlassian.net');
        const calls = stubFetch(
            boardHandler(settingsBoard({ connections: [shared] }), (call) =>
                call.method === 'PUT' && call.url === `/api/connections/organization/${shared.id}`
                    ? { status: 204 }
                    : undefined
            )
        );
        renderPageAt(PATH);
        const user = userEvent.setup();

        await user.click(await screen.findByRole('button', { name: 'Replace token for corp-example.atlassian.net' }));
        const dialog = await screen.findByRole('dialog', { name: 'Replace token for corp-example.atlassian.net' });
        expect((within(dialog).getByLabelText('Service account email') as HTMLInputElement).value).toBe(
            'svc-bot@example.com'
        );
        expect(within(dialog).queryByLabelText('Jira site')).toBeNull();
        await user.type(within(dialog).getByLabelText('API token'), 'stub-token-2');
        await user.click(within(dialog).getByRole('button', { name: 'Replace token' }));

        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
            email: 'svc-bot@example.com',
            token: 'stub-token-2',
        });
    });

    it('an admin removes the organization connection after confirming', async () => {
        const shared = orgConnection('corp-example.atlassian.net');
        const calls = stubFetch(boardHandler(settingsBoard({ connections: [shared] })));
        renderPageAt(PATH);
        const user = userEvent.setup();

        await user.click(await screen.findByRole('button', { name: 'Remove corp-example.atlassian.net' }));
        await user.click(await screen.findByRole('button', { name: 'Disconnect' }));

        await waitFor(() =>
            expect(calls.some((c) => c.method === 'DELETE' && c.url === `/api/connections/${shared.id}`)).toBe(true)
        );
        await waitFor(() => expect(screen.queryByText('corp-example.atlassian.net')).toBeNull());
    });

    it('a member sees the organization connection read-only', async () => {
        const shared = orgConnection('corp-example.atlassian.net', { needsReconnect: true });
        stubFetch(boardHandler(settingsBoard({ role: MEMBER_ROLE, connections: [shared] })));
        renderPageAt(PATH);

        const section = await screen.findByRole('region', { name: 'Organization connections' });
        expect(within(section).getByText('Only an admin can change the organization connection.')).toBeTruthy();
        expect(within(section).getByText('Jira rejected the token. An admin has to replace it.')).toBeTruthy();
        expect(within(section).queryByRole('button')).toBeNull();
    });
});
