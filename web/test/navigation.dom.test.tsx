import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { mockedActivityOf, publishedThread } from '../../e2e/fixtures/threads.js';
import type { TaskListResponse } from '../src/api/useTasks.js';
import { taskLine, taskTree, treeAnswer } from './fixtures.js';
import { renderApp } from './dom-app.js';
import { inShell, OPEN_BOARD_SESSION, renderPage, stubFetch } from './dom.js';

/** Every page the shell routes to, plus a task detail. */
const ROUTES = [
    '/',
    '/tasks',
    '/tasks/new',
    '/settings',
    '/settings/workspace',
    '/settings/repos',
    '/settings/providers',
    '/settings/organization',
    '/account',
    `/tasks/${publishedThread[0]!.id}`,
];

/** The board as the shell reads it: the session, a thread for the detail route; every other read refused. */
function board() {
    return stubFetch((call) => {
        if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
        if (/\/api\/jobs\/[^/]+\/thread/.test(call.url)) return { jobs: publishedThread };
        if (/\/api\/jobs\/[^/]+\/activity/.test(call.url)) return mockedActivityOf(publishedThread);
    });
}

/** Lets the page's first reads land, so the count reads the settled page and not the first paint. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

describe('every routed page', () => {
    for (const path of ROUTES) {
        it(`${path} answers with one main region and at most one h1`, async () => {
            board();
            const { container } = renderApp(path);
            await settle();
            expect(container.querySelectorAll('main#main-content')).toHaveLength(1);
            // The dashboard's PageHeader owns the page's one h1; other routes keep the at-most-one
            // check because several render h2 section headings without a page title.
            const h1s = container.querySelectorAll('main h1').length;
            if (path === '/') expect(h1s).toBe(1);
            else expect(h1s).toBeLessThanOrEqual(1);
        });
    }

    it('carries the dashboard telemetry only on the dashboard', async () => {
        board();
        const dashboard = renderApp('/');
        await settle();
        expect(dashboard.container.querySelectorAll('.updated-at')).toHaveLength(1);
        dashboard.unmount();
        for (const path of ['/tasks', '/settings/workspace']) {
            const { container, unmount } = renderApp(path);
            await settle();
            expect(container.querySelectorAll('main#main-content'), path).toHaveLength(1);
            expect(container.querySelectorAll('.updated-at'), path).toHaveLength(0);
            unmount();
        }
    });
});

const PAGE_SIZE = 25;
const SECOND_PAGE = 15;
/** Past the inbox's idle poll (30s with nothing running). */
const PAST_IDLE_POLL_MS = 31_000;

function summary(n: number) {
    const stamp = new Date(Date.UTC(2026, 8, 1, 12, 0, 0) - n * 60_000).toISOString();
    return taskTree({
        id: `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`,
        command: `inbox task ${n}`,
        status: 'succeeded',
        repo: 'acme/widgets',
        createdAt: stamp,
        activityAt: stamp,
        treeActivityAt: stamp,
        state: 'past',
    });
}

/** Two keyset pages; page two repeats page one's last row, the straddle the merge dedupes. */
function inboxPages(url: string): TaskListResponse | undefined {
    if (!url.startsWith('/api/tasks')) return undefined;
    const navigation = {
        counts: { running: 0, review: 0, past: PAGE_SIZE + SECOND_PAGE, archived: 0 },
        running: [],
        review: [],
        open: null,
    };
    if (url.includes('cursor=')) {
        const items = Array.from({ length: SECOND_PAGE + 1 }, (_, i) => summary(PAGE_SIZE + i));
        return { navigation, asking: null, page: { items, nextCursor: null } };
    }
    const items = Array.from({ length: PAGE_SIZE }, (_, i) => summary(i + 1));
    return { navigation, asking: { total: 0, items: [] }, page: { items, nextCursor: 'page-two' } };
}

describe('the task inbox poll', () => {
    it('keeps the loaded depth, each row once, and the focused field', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const calls = stubFetch((call) => inboxPages(call.url));
        const { container } = renderApp('/tasks');
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        const rows = () => container.querySelectorAll('.inbox-row');

        await waitFor(() => expect(rows()).toHaveLength(PAGE_SIZE));
        // The first page landing is not an append: the polite note stays silent.
        expect(container.querySelector('.inbox-note')!.textContent).toBe('');
        await user.click(screen.getByRole('button', { name: 'Load more' }));
        await waitFor(() => expect(rows().length).toBeGreaterThan(PAGE_SIZE));
        const loaded = rows().length;
        expect(container.querySelector('.inbox-footer')!.textContent).toContain(`Showing ${loaded} loaded tasks`);

        const search = within(container.querySelector<HTMLElement>('.inbox-search')!).getByLabelText('Search');
        await user.click(search);
        await user.type(search, 'half-typed');

        // Past the idle poll interval: a refresh must neither collapse the depth nor steal focus.
        // At depth two the rebuild reads page two by cursor — that read is the rebuild landing.
        const before = calls.filter((call) => call.url.includes('cursor=')).length;
        await act(() => vi.advanceTimersByTimeAsync(PAST_IDLE_POLL_MS));
        await waitFor(() =>
            expect(calls.filter((call) => call.url.includes('cursor=')).length).toBeGreaterThan(before)
        );
        await act(() => vi.advanceTimersByTimeAsync(500));

        expect(document.activeElement).toBe(search);
        expect((search as HTMLInputElement).value).toBe('half-typed');
        expect(rows().length).toBeGreaterThanOrEqual(loaded);
        const hrefs = [...container.querySelectorAll('.inbox-row a')].map((a) => a.getAttribute('href'));
        expect(new Set(hrefs).size, 'each loaded task renders once').toBe(hrefs.length);
    });
});

describe('a list opened again', () => {
    const counted = (review: number) => ({
        counts: { running: 0, review, past: 0, archived: 0 },
        running: [],
        review: [],
        open: null,
    });

    it('has its rows at once, under the counts that are on screen and not the older ones it was read with', async () => {
        let silent = false;
        stubFetch((call) => {
            if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
            if (!call.url.startsWith('/api/tasks')) return;
            if (silent) return new Promise(() => {}) as never;
            return call.url.includes('state=past')
                ? treeAnswer({ navigation: counted(6) })
                : treeAnswer({ navigation: counted(7), page: { items: [summary(1)], nextCursor: null } });
        });
        const { container, router } = renderApp('/tasks');
        const sidebar = () => container.querySelector('.sidenav')?.textContent ?? '';
        await waitFor(() => expect(container.querySelectorAll('.inbox-row')).toHaveLength(1));
        expect(sidebar()).toContain('(7)');
        await act(() => router.navigate('/tasks?state=past'));
        await waitFor(() => expect(sidebar()).toContain('(6)'));

        silent = true;
        await act(() => router.navigate('/tasks'));
        expect(container.querySelectorAll('.inbox-row')).toHaveLength(1);
        expect(sidebar()).toContain('(6)');
    });
});

describe('the task poll names the open task page', () => {
    it('opening a task sends open; going back shows the rows at once', async () => {
        const user = userEvent.setup();
        const calls = stubFetch((call) => {
            if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
            if (/\/api\/jobs\/[^/]+\/(thread|activity)/.test(call.url)) return { jobs: publishedThread };
            return inboxPages(call.url);
        });
        const { container, router } = renderApp('/tasks');
        const rows = () => container.querySelectorAll('.inbox-row');
        await waitFor(() => expect(rows()).toHaveLength(PAGE_SIZE));
        const taskReads = () => calls.filter((call) => call.url.startsWith('/api/tasks?view=tree'));
        expect(taskReads().every((call) => !call.url.includes('open='))).toBe(true);

        const id = `aaaaaaaa-0000-4000-8000-${String(1).padStart(12, '0')}`;
        await user.click(container.querySelector<HTMLAnchorElement>(`.inbox-row a[href="/tasks/${id}"]`)!);
        await waitFor(() => expect(taskReads().some((call) => call.url.includes(`open=${id}`))).toBe(true));
        // Leaving the inbox cleared nothing: the rows come back with no skeleton in between.
        await act(() => router.navigate(-1));
        expect(container.querySelector('.skeleton')).toBeNull();
        expect(rows()).toHaveLength(PAGE_SIZE);
    });
});

describe('the side navigation marks only the page that is open', () => {
    const TOP = 'bbbbbbbb-0000-4000-8000-0000000000a1';
    const NESTED = 'bbbbbbbb-0000-4000-8000-0000000000a2';
    const OTHER = 'bbbbbbbb-0000-4000-8000-0000000000b1';
    const top = taskTree({ id: TOP, command: 'the top task', state: 'running', below: { lines: [] } });
    const other = taskTree({ id: OTHER, command: 'the other task', state: 'running' });
    const line = taskLine({
        id: NESTED,
        parentTaskId: TOP,
        title: 'the nested task',
        status: 'running',
        finished: false,
    });
    const withLine = { ...top, below: { total: 1, finished: 0, asking: 0, lines: [line] } };

    function serve(mode: { read: 'ok' | 'hold' | 'fail' }) {
        stubFetch((call) => {
            if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
            if (/\/api\/jobs\/[^/]+\/thread/.test(call.url)) return { jobs: publishedThread };
            if (/\/api\/jobs\/[^/]+\/activity/.test(call.url)) return mockedActivityOf(publishedThread);
            if (!call.url.startsWith('/api/tasks')) return;
            if (mode.read === 'hold') return new Promise(() => undefined);
            if (mode.read === 'fail') return { status: 503, body: { error: 'down' } };
            const open = new URL(call.url, 'http://x').searchParams.get('open');
            const nested = open === NESTED;
            return treeAnswer({
                navigation: {
                    counts: { running: 2, review: 0, past: 0, archived: 0 },
                    running: [top, other],
                    review: [],
                    open: nested
                        ? { tree: top, line }
                        : open === null
                          ? null
                          : { tree: open === TOP ? top : other, line: null },
                },
                page: { items: [nested ? withLine : top, other], nextCursor: null },
            });
        });
    }
    const current = (container: HTMLElement) =>
        [...container.querySelectorAll('.sidenav [aria-current="page"]')].map((el) => el.textContent);

    for (const read of ['hold', 'fail'] as const) {
        it(`drops the nested row when the page changes, before the next read lands (${read})`, async () => {
            const mode: { read: 'ok' | 'hold' | 'fail' } = { read: 'ok' };
            serve(mode);
            const { container, router } = renderApp(`/tasks/${NESTED}`);
            await waitFor(() => expect(container.querySelector('.sidenav-child')).not.toBeNull());
            expect(current(container).some((text) => text?.includes('the nested task'))).toBe(true);
            for (const target of ['/tasks', `/tasks/${TOP}`, `/tasks/${OTHER}`]) {
                mode.read = 'ok';
                await act(() => router.navigate(`/tasks/${NESTED}`));
                await waitFor(() => expect(container.querySelector('.sidenav-child')).not.toBeNull());
                mode.read = read;
                await act(() => router.navigate(target));
                expect(container.querySelector('.sidenav-child'), target).toBeNull();
                expect(
                    current(container).some((text) => text?.includes('the nested task')),
                    target
                ).toBe(false);
            }
        });
    }
});

describe('the drawer and the desktop column', () => {
    it('list the same primary items, in the same order, with the same hrefs', async () => {
        board();
        const { container } = renderApp('/tasks');
        await settle();
        const links = (root: ParentNode) =>
            [...root.querySelectorAll<HTMLAnchorElement>('a.sidenav-link')].map((a) => [
                a.textContent?.replace(/\d+$/, '').trim(),
                a.getAttribute('href'),
            ]);
        const desktop = links(container.querySelector('.sidenav')!);
        await userEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
        const drawer = links(screen.getByRole('dialog', { name: 'Navigation' }));
        expect(drawer).toEqual(desktop);
        expect(desktop.length).toBeGreaterThan(2);
    });
});

/** The web learns the board's GitHub credential from `/api/auth/me` and warns on every shell page when it is a PAT. */
const renderShellAt = (path: string) =>
    renderPage(path, [
        inShell({ index: true, element: <p>home page</p> }, { path: 'other', element: <p>other page</p> }),
    ]);

/** The open board's session with `githubCredential` set, or the key deleted (an older server). */
function patBoard(githubCredential: 'app' | 'pat' | 'none' | 'missing') {
    const session: Record<string, unknown> = { ...OPEN_BOARD_SESSION };
    if (githubCredential === 'missing') delete session.githubCredential;
    else session.githubCredential = githubCredential;
    return stubFetch((call) => (call.url === '/api/auth/me' ? session : undefined));
}

describe('PAT demo-mode banner', () => {
    it('shows the demo-mode banner on every shell page when the board runs on a PAT', async () => {
        for (const [path, page] of [
            ['/', 'home page'],
            ['/other', 'other page'],
        ] as const) {
            patBoard('pat');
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
            const calls = patBoard(label);
            renderShellAt('/');
            await screen.findByText('home page');
            await settle();
            expect(calls.some((call) => call.url === '/api/auth/me')).toBe(true);
            expect(screen.queryByRole('region', { name: 'Demo mode' })).toBeNull();
        });
    }
});
