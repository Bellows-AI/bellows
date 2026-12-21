import { act, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { inShell, OPEN_BOARD_SESSION, renderPage, stubFetch } from './dom.js';

/** The web learns the board's GitHub credential from `/api/auth/me` and warns on every shell page when it is a PAT. */
const renderShellAt = (path: string) =>
    renderPage(path, [
        inShell({ index: true, element: <p>home page</p> }, { path: 'other', element: <p>other page</p> }),
    ]);

/** The open board's session with `githubCredential` set, or the key deleted (an older server). */
function board(githubCredential: 'app' | 'pat' | 'none' | 'missing') {
    const session: Record<string, unknown> = { ...OPEN_BOARD_SESSION };
    if (githubCredential === 'missing') delete session.githubCredential;
    else session.githubCredential = githubCredential;
    return stubFetch((call) => (call.url === '/api/auth/me' ? session : undefined));
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

describe('PAT demo-mode banner', () => {
    it('shows the demo-mode banner on every shell page when the board runs on a PAT', async () => {
        for (const [path, page] of [
            ['/', 'home page'],
            ['/other', 'other page'],
        ] as const) {
            board('pat');
            const { container, unmount } = renderShellAt(path);
            const banner = await screen.findByRole('region', { name: 'Demo mode' });
            expect(container.querySelector('main#main-content')?.contains(banner)).toBe(true);
            expect(banner.className).toBe('banner-warn');
            expect(banner.textContent).toContain('This board runs on a GitHub personal access token (demo mode)');
            const link = within(banner).getByRole('link', { name: 'Read the limits' });
            expect(link.getAttribute('href')).toBe('https://docs.bellows.cloud/self-host/configuration');
            expect(link.getAttribute('target')).toBe('_blank');
            expect(link.getAttribute('rel')).toBe('noopener noreferrer');
            expect(screen.getByText(page)).toBeTruthy();
            expect(screen.getAllByRole('region', { name: 'Demo mode' })).toHaveLength(1);
            unmount();
        }
    });

    for (const label of ['app', 'none', 'missing'] as const) {
        it(`shows no demo-mode banner when githubCredential is ${label}`, async () => {
            const calls = board(label);
            renderShellAt('/');
            await screen.findByText('home page');
            await settle();
            expect(calls.some((call) => call.url === '/api/auth/me')).toBe(true);
            expect(screen.queryByRole('region', { name: 'Demo mode' })).toBeNull();
        });
    }
});
