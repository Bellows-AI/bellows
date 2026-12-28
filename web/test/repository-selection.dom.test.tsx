import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { SettingsRepositoriesPage } from '../src/pages/SettingsRepositoriesPage.js';
import {
    expectQuietSettingsCopy,
    inSettings,
    inShell,
    renderPage,
    stubFetch,
    stubIntersectionObserver,
} from './dom.js';
import { boardHandler, installationRepo, settingsBoard } from './settings-board.js';

const renderPageAt = (path: string) =>
    renderPage(path, [inShell(inSettings({ path: 'repos', element: <SettingsRepositoriesPage /> }))]);

/**
 * The repositories page mounted through the real route table over a stubbed board tracking one
 * repository: the list, with no selection, save or checkout surface, and Configure's focus and
 * inline environment editor. The rows' markup is `repository-setup.render.test.tsx`'s.
 */

const REPO = 'Bellows-AI/bellows.ai';

describe('the repositories page', () => {
    it('lists the tracked repositories and opens an environment editor from the repository name', async () => {
        stubFetch(boardHandler(settingsBoard({ installationRepos: [installationRepo('Bellows-AI', 'bellows.ai')] })));
        const user = userEvent.setup();
        renderPageAt('/settings/repos');

        await screen.findByText(REPO);
        screen.getByLabelText('Search repositories');
        expect(screen.queryByRole('checkbox')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Save selection' })).toBeNull();
        expect(document.querySelector('.banner-warn')).toBeNull();
        expectQuietSettingsCopy();

        await user.click(screen.getByRole('button', { name: REPO }));
        const heading = await screen.findByRole('heading', { name: `Selected repository: ${REPO}` });
        await waitFor(() => expect(document.activeElement).toBe(heading));
        const detail = document.querySelector('.repo-detail') as HTMLElement;
        const editor = within(await within(detail).findByRole('region', { name: REPO }));
        expect(editor.getByText('No variables yet.')).toBeTruthy();
        expect(editor.queryByRole('button', { name: 'Save changes' })).toBeNull();
        expect(detail.textContent).not.toContain('Not checked out');
        expect(detail.textContent).not.toContain('Not available');
        expect(document.querySelectorAll('tr.repo-row-configured')).toHaveLength(1);
        expect(screen.queryByText('Discard unsaved changes?')).toBeNull();
    });

    it('asks before opening another repository drops the open editor’s unsaved edits', async () => {
        stubFetch(
            boardHandler(
                settingsBoard({
                    installationRepos: [
                        installationRepo('Bellows-AI', 'bellows.ai'),
                        installationRepo('octo', 'hooks'),
                    ],
                })
            )
        );
        const user = userEvent.setup();
        renderPageAt('/settings/repos');
        await screen.findByText(REPO);

        await user.click(screen.getByRole('button', { name: 'Bellows-AI/bellows.ai' }));
        const editor = within(await screen.findByRole('region', { name: /^(Bellows-AI\/bellows\.ai|octo\/hooks)$/ }));
        await user.click(editor.getByRole('button', { name: 'New variable' }));
        await user.type(editor.getByLabelText('Variable name'), 'E2E_UNSAVED{Enter}');

        await user.click(screen.getByRole('button', { name: 'octo/hooks' }));
        // The edits live in the draft the settings area guards: switching must not lose them silently.
        expect(await screen.findByText('Discard unsaved changes?')).toBeTruthy();
    });

    it('lists the tracked repositories with their branch and the name as the one button, and nothing to select', async () => {
        stubFetch(
            boardHandler(
                settingsBoard({
                    installationRepos: [
                        { ...installationRepo('acme', 'web'), defaultBranch: 'main' },
                        { ...installationRepo('acme', 'api'), defaultBranch: 'main' },
                    ],
                })
            )
        );
        renderPageAt('/settings/repos');
        await screen.findByText('acme/api');
        const html = document.body.innerHTML;
        expect(html).toContain('acme/web');
        expect(html).toContain('>main<');
        expect(html).not.toContain('Configure');
        expect(html.match(/<button[^>]*row-link-target/g)?.length).toBe(2);
        for (const gone of [
            'type="checkbox"',
            'Save selection',
            'Selection limited to',
            'Checkout status',
            'Selection summary',
            'ORG_WORKSPACE_ROOT',
            'Not checked out',
            'Enable ',
        ]) {
            expect(html, gone).not.toContain(gone);
        }
    });

    it('names a failed read, rather than stating the list is empty', async () => {
        stubFetch((call) =>
            call.url.split('?')[0] === '/api/repos'
                ? { status: 503, body: { error: 'Request failed' } }
                : boardHandler(settingsBoard())(call)
        );
        renderPageAt('/settings/repos');
        await screen.findByText(/^Could not reach GitHub: /);
        expect(document.body.textContent).not.toContain('not installed on any repositories');
    });

    describe('over a board paged two rows at a time', () => {
        const paged = () =>
            stubFetch(
                boardHandler(
                    settingsBoard({
                        repoPageSize: 2,
                        installationRepos: [
                            installationRepo('acme', 'web'),
                            installationRepo('acme', 'api'),
                            installationRepo('other', 'tool'),
                        ],
                    })
                )
            );
        const rows = () => document.querySelectorAll('.repo-table tbody tr');

        it('loads the next page when the end of the list scrolls into view', async () => {
            const io = stubIntersectionObserver();
            const calls = paged();
            renderPageAt('/settings/repos');
            await waitFor(() => expect(rows()).toHaveLength(2));
            await screen.findByText('2 of 3 shown');
            act(() => io.reachEnd());
            await waitFor(() => expect(rows()).toHaveLength(3));
            await screen.findByText('3 of 3 shown');
            expect(calls.some((call) => call.url.includes('cursor=2'))).toBe(true);
        });

        it('searches on the server and counts the matches', async () => {
            const user = userEvent.setup();
            const calls = paged();
            renderPageAt('/settings/repos');
            await waitFor(() => expect(rows()).toHaveLength(2));
            await user.type(screen.getByLabelText('Search repositories'), 'tool');
            await waitFor(() => expect(rows()).toHaveLength(1));
            expect(rows()[0]?.textContent).toContain('other/tool');
            await screen.findByText('1 match · 1 shown');
            expect(calls.some((call) => call.url === '/api/repos?q=tool')).toBe(true);
        });
    });
});
