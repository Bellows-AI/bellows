import { MEMBER_ROLE } from '@factory-ai/core/contract';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SITE_HELP } from '../src/components/JiraConnectionDialog.js';
import { LINEAR_WORKSPACE_HELP } from '../src/components/LinearConnectionDialog.js';
import { ALLOW_COMMENTS_LABEL } from '../src/components/WriteConsentDialog.js';
import { SettingsIntegrationDetailPage } from '../src/pages/SettingsIntegrationDetailPage.js';
import { SettingsIntegrationsPage } from '../src/pages/SettingsIntegrationsPage.js';
import { inSettings, inShell, OPEN_BOARD_SESSION, renderPage, stubFetch, type FetchHandler } from './dom.js';
import { boardHandler, connection, orgConnection, settingsBoard, type SettingsBoard } from './settings-board.js';

/** The one Integrations page on its real route over a stubbed board. */

const renderPageAt = (path: string) =>
    renderPage(path, [
        inShell(
            inSettings(
                { path: 'integrations', element: <SettingsIntegrationsPage /> },
                { path: 'integrations/:provider/:connectionId', element: <SettingsIntegrationDetailPage /> }
            )
        ),
    ]);

const PATH = '/settings/integrations';
const CONSENT_URL = 'https://auth.example.test/authorize?state=s';
const START = /^\/api\/integrations\/(jira|linear)\/authorizations$/;
const never = new Promise<unknown>(() => undefined);

afterEach(() => vi.unstubAllGlobals());

const spyNavigation = () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    return assign;
};

interface Reads {
    board?: Partial<SettingsBoard>;
    config?: unknown;
    connections?: unknown;
    start?: unknown;
}

const handler = ({ board, config, connections, start }: Reads = {}): FetchHandler =>
    boardHandler(settingsBoard(board), ({ method, url }) => {
        if (method === 'GET' && url === '/api/integrations' && config !== undefined) return config;
        if (method === 'GET' && url === '/api/connections' && connections !== undefined) return connections as never;
        if (method === 'POST' && START.test(url) && start !== undefined) return start as never;
    });

const row = async (name: string | RegExp) => within(await screen.findByRole('listitem', { name }));

describe('the Integrations page', () => {
    it('is one list: GitHub, Jira, Linear in order, and no Browse', async () => {
        stubFetch(handler());
        renderPageAt(PATH);

        expect(await screen.findByRole('heading', { level: 1, name: 'Integrations' })).toBeTruthy();
        expect(screen.getByText('The services your tasks can use.')).toBeTruthy();
        await row('Jira');
        const list = screen.getByRole('list', { name: 'Integrations' });
        expect(
            within(list)
                .getAllByRole('listitem')
                .map((item) => item.getAttribute('aria-label'))
        ).toEqual(['GitHub', 'Jira', 'Linear']);
        expect(screen.queryByText(/Browse/)).toBeNull();
        expect(screen.queryByText('Available')).toBeNull();
    });

    it('says GitHub is connected for the organization, with a link to repositories', async () => {
        stubFetch(handler());
        renderPageAt(PATH);

        const github = await row('GitHub');
        expect(github.getByText('Connected for the organization')).toBeTruthy();
        expect(github.getByRole('link', { name: 'Manage repositories' }).getAttribute('href')).toBe('/settings/repos');
        expect(github.queryByRole('button')).toBeNull();
    });

    it('offers Connect for an unconnected Jira and Linear, each with one line', async () => {
        stubFetch(handler());
        renderPageAt(PATH);

        for (const name of ['Jira', 'Linear']) {
            const item = await row(name);
            expect(item.getByText('Look up and comment on issues')).toBeTruthy();
            expect(await item.findByRole('button', { name: 'Connect' })).toBeTruthy();
        }
    });

    it('lists two Jira connections as two rows, each opening its own detail page', async () => {
        const first = connection('acme-example.atlassian.net', { account: 'dev@acme-example.test' });
        const second = connection('beta-example.atlassian.net', { account: 'ops@beta-example.test' });
        stubFetch(handler({ board: { connections: [first, second] } }));
        renderPageAt(PATH);

        const one = await screen.findByRole('link', {
            name: /Jira.*acme-example\.atlassian\.net.*dev@acme-example\.test/,
        });
        const two = await screen.findByRole('link', {
            name: /Jira.*beta-example\.atlassian\.net.*ops@beta-example\.test/,
        });
        expect(one.getAttribute('href')).toBe(`/settings/integrations/jira/${first.id}`);
        expect(two.getAttribute('href')).toBe(`/settings/integrations/jira/${second.id}`);
        expect(one.className).toContain('row-link-target');
        expect(screen.getAllByRole('listitem', { name: /^Jira/ })).toHaveLength(2);
    });

    it('links a Linear connection to its own provider page', async () => {
        const linear = connection('acme', { provider: 'linear', account: 'dev@acme-example.test' });
        stubFetch(handler({ board: { connections: [linear] } }));
        renderPageAt(PATH);

        const link = await screen.findByRole('link', { name: /Linear.*acme.*dev@acme-example\.test/ });
        expect(link.getAttribute('href')).toBe(`/settings/integrations/linear/${linear.id}`);
    });

    it('says nothing of state on a healthy row, and Needs reconnect on one that needs it', async () => {
        stubFetch(
            handler({
                board: {
                    connections: [
                        connection('acme-example.atlassian.net'),
                        connection('beta-example.atlassian.net', { needsReconnect: true }),
                    ],
                },
            })
        );
        renderPageAt(PATH);

        const healthy = await row(/acme-example/);
        const broken = await row(/beta-example/);
        expect(healthy.queryByText('Connected')).toBeNull();
        expect(broken.getByText('Needs reconnect')).toBeTruthy();
    });

    it('a failed connections read shows the error and neither Connect nor Connected', async () => {
        stubFetch(handler({ connections: { status: 500, body: { error: 'database is down' } } }));
        renderPageAt(PATH);

        expect((await screen.findByRole('alert')).textContent).toContain('database is down');
        const jira = await row('Jira');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(jira.queryByRole('button', { name: /Connect/ })).toBeNull();
        expect(jira.queryByText(/not connected/i)).toBeNull();
    });

    it('treats a malformed connection row as an error, never an empty list', async () => {
        stubFetch(handler({ connections: { connections: [{ id: 'x', provider: 'jira' }] } }));
        renderPageAt(PATH);

        expect((await screen.findByRole('alert')).textContent).toMatch(/unexpected response shape/);
        expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
    });

    it('says the session expired on a 401, not that nothing is connected', async () => {
        stubFetch(handler({ connections: { status: 401, body: { error: 'no session' } } }));
        renderPageAt(PATH);

        expect((await screen.findByRole('alert')).textContent).toContain('Your session expired');
        expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
    });

    it('shows Checking… and no Connect while either read is pending', async () => {
        stubFetch(handler({ config: never }));
        renderPageAt(PATH);
        const jira = await row('Jira');
        expect((await jira.findByRole('button', { name: 'Checking…' })).hasAttribute('disabled')).toBe(true);
        expect(jira.queryByRole('button', { name: 'Connect' })).toBeNull();
    });

    it('holds a polite loading status, with no Jira row and no Connect, while the connections read is pending', async () => {
        stubFetch(handler({ connections: never }));
        renderPageAt(PATH);
        expect(await screen.findByRole('status')).toBeTruthy();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.queryByRole('listitem', { name: 'Jira' })).toBeNull();
        expect(screen.queryByRole('button', { name: /Connect/ })).toBeNull();
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('says Not configured on this deployment, with no Connect, for an unconfigured provider only', async () => {
        stubFetch(handler({ board: { jiraConfigured: false } }));
        renderPageAt(PATH);

        const jira = await row('Jira');
        expect(await jira.findByText('Not configured on this deployment')).toBeTruthy();
        expect(jira.queryByRole('button', { name: /Connect/ })).toBeNull();
        expect(await (await row('Linear')).findByRole('button', { name: 'Connect' })).toBeTruthy();
    });

    it.each([
        ['a 500', { status: 500, body: { error: 'database is down' } }],
        ['a 404', { status: 404, body: { error: 'No such route' } }],
        ['a malformed body', { integrations: [{ provider: 'jira', configured: 'yes' }] }],
        ['an answer with no Jira entry', { integrations: [{ provider: 'linear', configured: true }] }],
    ])('says it could not check, with Retry and no Connect, after %s', async (_name, config) => {
        const user = userEvent.setup();
        stubFetch(handler({ config }));
        renderPageAt(PATH);

        const jira = await row('Jira');
        expect(await jira.findByText('Could not check whether Jira is available')).toBeTruthy();
        expect(jira.queryByRole('button', { name: /Connect/ })).toBeNull();
        expect(jira.queryByText('Not configured on this deployment')).toBeNull();
        stubFetch(handler());
        await user.click(jira.getByRole('button', { name: 'Retry' }));
        expect(await jira.findByRole('button', { name: 'Connect' })).toBeTruthy();
    });

    it('Connect posts the site and write access from the dialog, returning to this page', async () => {
        const user = userEvent.setup();
        const assign = spyNavigation();
        const calls = stubFetch(handler({ start: { status: 201, body: { authorizeUrl: CONSENT_URL } } }));
        renderPageAt(PATH);

        await user.click(await (await row('Jira')).findByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
        expect(dialog.textContent).toContain(SITE_HELP);
        await user.type(within(dialog).getByLabelText('Jira site (optional)'), 'e2e-site.atlassian.net');
        await user.click(within(dialog).getByRole('checkbox', { name: ALLOW_COMMENTS_LABEL }));
        await user.click(within(dialog).getByRole('button', { name: 'Continue to Atlassian' }));

        await waitFor(() => expect(assign).toHaveBeenCalledWith(CONSENT_URL));
        const post = calls.find((call) => call.method === 'POST');
        expect(post?.url).toBe('/api/integrations/jira/authorizations');
        expect(post?.body).toEqual({ access: 'write', site: 'e2e-site.atlassian.net', returnTo: PATH });
    });

    it('shows a start refusal inside the dialog and lets the member try again', async () => {
        const user = userEvent.setup();
        spyNavigation();
        stubFetch(
            handler({ start: { status: 503, body: { error: 'Jira OAuth is not configured on this deployment' } } })
        );
        renderPageAt(PATH);

        await user.click(await (await row('Jira')).findByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Jira' });
        await user.click(within(dialog).getByRole('button', { name: 'Continue to Atlassian' }));
        expect((await within(dialog).findByRole('alert')).textContent).toContain('not configured on this deployment');
        expect(
            (within(dialog).getByRole('button', { name: 'Continue to Atlassian' }) as HTMLButtonElement).disabled
        ).toBe(false);
    });

    it('Connect on Linear opens its own dialog with no site field and posts no site', async () => {
        const user = userEvent.setup();
        const assign = spyNavigation();
        const calls = stubFetch(handler({ start: { status: 201, body: { authorizeUrl: CONSENT_URL } } }));
        renderPageAt(PATH);

        await user.click(await (await row('Linear')).findByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Linear' });
        expect(within(dialog).queryByRole('textbox')).toBeNull();
        expect(dialog.textContent).toContain(LINEAR_WORKSPACE_HELP);
        await user.click(within(dialog).getByRole('checkbox', { name: ALLOW_COMMENTS_LABEL }));
        await user.click(within(dialog).getByRole('button', { name: 'Continue to Linear' }));

        await waitFor(() => expect(assign).toHaveBeenCalledWith(CONSENT_URL));
        const post = calls.find((call) => call.method === 'POST');
        expect(post?.url).toBe('/api/integrations/linear/authorizations');
        expect(post?.body).toEqual({ access: 'write', returnTo: PATH });
    });

    it('Cancel closes a connect dialog having sent nothing', async () => {
        const user = userEvent.setup();
        const calls = stubFetch(handler());
        renderPageAt(PATH);

        await user.click(await (await row('Linear')).findByRole('button', { name: 'Connect' }));
        const dialog = await screen.findByRole('dialog', { name: 'Connect Linear' });
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(calls.some((call) => call.method === 'POST')).toBe(false);
    });

    it('a connected row keeps Connect another in its menu', async () => {
        const user = userEvent.setup();
        stubFetch(handler({ board: { connections: [connection('acme-example.atlassian.net')] } }));
        renderPageAt(PATH);

        const jira = await row(/acme-example/);
        await user.click(await jira.findByRole('button', { name: /Actions for/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Connect another' }));
        expect(await screen.findByRole('dialog', { name: 'Connect Jira' })).toBeTruthy();
    });

    it.each([
        ['a failed read', { status: 500, body: { error: 'database is down' } }],
        ['an answer with no Jira entry', { integrations: [{ provider: 'linear', configured: true }] }],
    ])(
        'a connected row says it could not check after %s, and Retry brings Connect another back',
        async (_n, config) => {
            const user = userEvent.setup();
            stubFetch(handler({ config, board: { connections: [connection('acme-example.atlassian.net')] } }));
            renderPageAt(PATH);

            const jira = await row(/acme-example/);
            expect(await jira.findByText('Could not check whether Jira is available')).toBeTruthy();
            await user.click(jira.getByRole('button', { name: /Actions for/ }));
            expect(screen.queryByRole('menuitem', { name: 'Connect another' })).toBeNull();
            // The organization item does not rest on the configuration read: it stays.
            expect(screen.getByRole('menuitem', { name: 'Connect for the whole organization' })).toBeTruthy();
            await user.keyboard('{Escape}');
            stubFetch(handler({ board: { connections: [connection('acme-example.atlassian.net')] } }));
            await user.click(jira.getByRole('button', { name: 'Retry' }));
            await waitFor(() => expect(jira.queryByText(/Could not check/)).toBeNull());
            await user.click(jira.getByRole('button', { name: /Actions for/ }));
            expect(await screen.findByRole('menuitem', { name: 'Connect another' })).toBeTruthy();
        }
    );

    it('a connected row says Checking… while the configuration read is pending', async () => {
        stubFetch(handler({ config: never, board: { connections: [connection('acme-example.atlassian.net')] } }));
        renderPageAt(PATH);

        const jira = await row(/acme-example/);
        expect((await jira.findByRole('button', { name: 'Checking…' })).hasAttribute('disabled')).toBe(true);
    });

    it('no row leaves an empty actions wrapper behind a lone button', async () => {
        stubFetch(handler({ board: { role: MEMBER_ROLE } }));
        renderPageAt(PATH);

        const linear = await row('Linear');
        await linear.findByRole('button', { name: 'Connect' });
        expect(document.querySelector('.row-actions')).toBeNull();
    });

    it("an admin's Jira menu offers Connect for the whole organization; a member's does not", async () => {
        const user = userEvent.setup();
        stubFetch(handler());
        renderPageAt(PATH);
        await user.click(await (await row('Jira')).findByRole('button', { name: /Actions for/ }));
        expect(await screen.findByRole('menuitem', { name: 'Connect for the whole organization' })).toBeTruthy();
    });

    it("a member's unconnected Jira row has no menu", async () => {
        stubFetch(handler({ board: { role: MEMBER_ROLE } }));
        renderPageAt(PATH);

        const jira = await row('Jira');
        expect(await jira.findByRole('button', { name: 'Connect' })).toBeTruthy();
        expect(jira.queryByRole('button', { name: /Actions for/ })).toBeNull();
    });

    it('no full-width Add organization Jira connection button remains', async () => {
        stubFetch(handler());
        renderPageAt(PATH);
        await row('Jira');
        expect(screen.queryByRole('button', { name: 'Add organization Jira connection' })).toBeNull();
    });

    it('reads the open-mode local caller', async () => {
        const calls = stubFetch(
            boardHandler(
                settingsBoard({ connections: [connection('acme-example.atlassian.net')] }),
                ({ method, url }) =>
                    method === 'GET' && url === '/api/auth/me' ? (OPEN_BOARD_SESSION as never) : undefined
            )
        );
        renderPageAt(PATH);

        expect(await screen.findByRole('link', { name: /acme-example\.atlassian\.net/ })).toBeTruthy();
        await waitFor(() => expect(calls.some((call) => call.url === '/api/connections')).toBe(true));
    });
});

describe('the OAuth return', () => {
    it('shows the connected sentence once, then drops it from the URL', async () => {
        stubFetch(handler());
        const { router } = renderPageAt(`${PATH}?integration=jira&result=connected`);

        expect(await screen.findByText('Jira connected.')).toBeTruthy();
        await waitFor(() => expect(router.state.location.search).toBe(''));
        expect(screen.getAllByText('Jira connected.')).toHaveLength(1);
    });

    it('shows the Linear connected sentence', async () => {
        stubFetch(handler());
        renderPageAt(`${PATH}?integration=linear&result=connected`);
        expect(await screen.findByText('Linear connected.')).toBeTruthy();
    });

    it.each(['error', 'state-mismatch'])('shows a failed callback (%s) in the bad banner', async (result) => {
        stubFetch(handler());
        renderPageAt(`${PATH}?integration=jira&result=${result}`);

        const banner = await screen.findByText(`Jira connection failed (${result}).`);
        expect(banner.closest('.banner-bad')).not.toBeNull();
    });
});

describe('the organization connection row', () => {
    it('is its own row: Connected for the organization, the site, no link', async () => {
        const mine = connection('acme-example.atlassian.net');
        const shared = orgConnection('corp-example.atlassian.net');
        stubFetch(handler({ board: { connections: [mine, shared] } }));
        renderPageAt(PATH);

        const org = await row(/corp-example/);
        expect(org.getByText('Connected for the organization')).toBeTruthy();
        expect(org.getByText('corp-example.atlassian.net')).toBeTruthy();
        expect(org.queryByRole('link')).toBeNull();
        const personal = await row(/acme-example/);
        expect(personal.queryByText(/corp-example/)).toBeNull();
    });

    it('still offers a personal Connect beside an organization-only Jira', async () => {
        stubFetch(handler({ board: { connections: [orgConnection('corp-example.atlassian.net')] } }));
        renderPageAt(PATH);

        await row(/corp-example/);
        expect(screen.getAllByRole('listitem', { name: /^Jira/ })).toHaveLength(2);
        expect(
            await within(await screen.findByRole('listitem', { name: 'Jira' })).findByRole('button', {
                name: 'Connect',
            })
        ).toBeTruthy();
    });

    it('says Needs attention and who has to act when the token was rejected', async () => {
        stubFetch(
            handler({ board: { connections: [orgConnection('corp-example.atlassian.net', { needsReconnect: true })] } })
        );
        renderPageAt(PATH);

        const org = await row(/corp-example/);
        expect(org.getByText('Needs attention')).toBeTruthy();
        expect(org.getByText('Jira rejected the token. Replace it to resume tasks.')).toBeTruthy();
    });

    it("a member reads the rejected token's sentence and has no menu", async () => {
        stubFetch(
            handler({
                board: {
                    role: MEMBER_ROLE,
                    connections: [orgConnection('corp-example.atlassian.net', { needsReconnect: true })],
                },
            })
        );
        renderPageAt(PATH);

        const org = await row(/corp-example/);
        expect(org.getByText('Jira rejected the token. An admin has to replace it.')).toBeTruthy();
        expect(org.queryByRole('button')).toBeNull();
    });

    it('an admin adds the organization connection from the Jira menu', async () => {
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

        await user.click(await (await row('Jira')).findByRole('button', { name: /Actions for/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Connect for the whole organization' }));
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
        expect(await row(/corp-example/)).toBeTruthy();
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

        await user.click(await (await row('Jira')).findByRole('button', { name: /Actions for/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Connect for the whole organization' }));
        const dialog = await screen.findByRole('dialog', { name: 'Add organization Jira connection' });
        await user.type(within(dialog).getByLabelText('Jira site'), 'corp-example.atlassian.net');
        await user.type(within(dialog).getByLabelText('Service account email'), 'svc-bot@example.com');
        await user.type(within(dialog).getByLabelText('API token'), 'stub-token-1');
        await user.click(within(dialog).getByRole('button', { name: 'Save connection' }));

        expect((await within(dialog).findByRole('alert')).textContent).toBe('Jira rejected the token.');
        expect((within(dialog).getByLabelText('API token') as HTMLInputElement).value).toBe('');
    });

    it('an admin replaces the token from the row menu', async () => {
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

        await user.click(await (await row(/corp-example/)).findByRole('button', { name: /Actions for/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Replace token' }));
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

    it('an admin removes it from the row menu after confirming', async () => {
        const shared = orgConnection('corp-example.atlassian.net');
        const calls = stubFetch(boardHandler(settingsBoard({ connections: [shared] })));
        renderPageAt(PATH);
        const user = userEvent.setup();

        await user.click(await (await row(/corp-example/)).findByRole('button', { name: /Actions for/ }));
        await user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
        await user.click(await screen.findByRole('button', { name: 'Disconnect' }));

        await waitFor(() =>
            expect(calls.some((c) => c.method === 'DELETE' && c.url === `/api/connections/${shared.id}`)).toBe(true)
        );
        await waitFor(() => expect(screen.queryByText('corp-example.atlassian.net')).toBeNull());
    });
});
