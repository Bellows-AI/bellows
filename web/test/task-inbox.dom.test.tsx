import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskListResponse } from '../src/api/useTasks.js';
import { TaskInboxPage } from '../src/pages/TaskInboxPage.js';
import { TaskComposerPage } from '../src/pages/TaskComposerPage.js';
import { TaskDetailPage } from '../src/pages/TaskDetailPage.js';
import { inShell, inTasks, renderPage, stubFetch } from './dom.js';
import { taskLine, taskTree, treeAnswer } from './fixtures.js';

const renderPageAt = (path: string) =>
    renderPage(path, [
        inShell(
            inTasks(
                { index: true, element: <TaskInboxPage /> },
                { path: 'new', element: <TaskComposerPage /> },
                { path: ':id', element: <TaskDetailPage /> }
            )
        ),
    ]);

/**
 * The inbox toolbar in jsdom: the quiet triggers open their lists, a pick writes the URL at once
 * (no Filter button), the author panel takes any login, and `/` focuses the search.
 */

const stamp = new Date().toISOString();

const summary = (id: string, login: string) =>
    taskTree({
        id,
        command: `task ${id}`,
        status: 'succeeded',
        repo: 'acme/web',
        author: { id: login, login, name: null, avatarUrl: null },
        createdAt: stamp,
        activityAt: stamp,
        treeActivityAt: stamp,
        state: 'review',
    });

const tasksAnswer: TaskListResponse = treeAnswer({
    navigation: { counts: { running: 0, review: 2, past: 0, archived: 0 }, running: [], review: [], open: null },
    page: {
        items: [
            summary('11111111-1111-4111-8111-111111111111', 'octocat'),
            summary('22222222-2222-4222-8222-222222222222', 'hubot'),
        ],
        nextCursor: null,
    },
});

const reposAnswer = {
    repos: [{ owner: 'acme', name: 'web', private: false, defaultBranch: 'main', pushedAt: null }],
    cursor: null,
    total: 1,
    matched: 1,
    installation: null,
    meta: { fetchedAt: null, error: null },
};

function mount(path: string) {
    stubFetch(({ url }) => {
        if (url.startsWith('/api/tasks')) return tasksAnswer;
        if (url.split('?')[0] === '/api/repos') return reposAnswer;
    });
    const view = renderPageAt(path);
    const params = () => new URLSearchParams(view.router.state.location.search);
    return { ...view, params };
}

const toolbar = (container: HTMLElement) => within(container.querySelector<HTMLElement>('.inbox-toolbar')!);

describe('the inbox toolbar', () => {
    it('searches every tracked repository from the filter, keeps a vanished filter named, and applies a pick at once', async () => {
        const user = userEvent.setup();
        const { container, params } = mount('/tasks?repo=acme%2Fgone');
        await waitFor(() => expect(container.querySelectorAll('.inbox-row')).toHaveLength(2));
        await user.click(toolbar(container).getByRole('button', { name: 'Repository: acme/gone' }));
        await waitFor(() =>
            expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['All repositories', 'acme/web'])
        );
        await user.click(screen.getByRole('option', { name: 'acme/web' }));
        await waitFor(() => expect(params().get('repo')).toBe('acme/web'));
    });

    it('sorts on pick', async () => {
        const user = userEvent.setup();
        const { container, params } = mount('/tasks');
        await waitFor(() => expect(container.querySelectorAll('.inbox-row')).toHaveLength(2));
        await user.click(toolbar(container).getByRole('button', { name: 'Sort: Newest' }));
        await user.click(await screen.findByRole('option', { name: 'Oldest first' }));
        await waitFor(() => expect(params().get('sort')).toBe('oldest'));
    });

    it('offers the loaded authors, and applies any typed login on Enter', async () => {
        const user = userEvent.setup();
        const { container, params } = mount('/tasks');
        await waitFor(() => expect(container.querySelectorAll('.inbox-row')).toHaveLength(2));
        await user.click(toolbar(container).getByRole('button', { name: 'Author: Anyone' }));
        await screen.findByRole('button', { name: 'hubot' });
        await user.click(screen.getByRole('button', { name: 'octocat' }));
        await waitFor(() => expect(params().get('author')).toBe('octocat'));

        await user.click(toolbar(container).getByRole('button', { name: 'Author: octocat' }));
        const field = await screen.findByLabelText('Author login');
        await user.clear(field);
        await user.type(field, 'someone-else{Enter}');
        await waitFor(() => expect(params().get('author')).toBe('someone-else'));
    });

    it('applies the search on Enter, and / focuses it', async () => {
        const user = userEvent.setup();
        const { container, params } = mount('/tasks');
        await waitFor(() => expect(container.querySelectorAll('.inbox-row')).toHaveLength(2));
        const search = toolbar(container).getByLabelText('Search');
        await user.keyboard('/');
        expect(document.activeElement).toBe(search);
        await user.type(search, 'login{Enter}');
        await waitFor(() => expect(params().get('q')).toBe('login'));
    });
});

describe('the inbox first read', () => {
    it('holds a skeleton while the read is pending', async () => {
        stubFetch(({ url }) => {
            if (url.startsWith('/api/tasks')) return new Promise(() => undefined);
        });
        const { container } = renderPageAt('/tasks');
        expect((await screen.findByRole('status')).textContent).toContain('Loading tasks…');
        expect(container.querySelector('.skeleton')).not.toBeNull();
    });

    it('says a rejected first read as an alert, never as a skeleton', async () => {
        stubFetch(({ url }) => {
            if (url.startsWith('/api/tasks')) return { status: 500, body: { error: 'boom' } };
        });
        const { container } = renderPageAt('/tasks');
        expect((await screen.findAllByRole('alert')).length).toBeGreaterThan(0);
        expect(container.querySelector('.skeleton')).toBeNull();
    });
});

/** The tasks below a task, inside its row. The answer is a variable, so a test can change what the next poll says. */
describe('the tasks below a task', () => {
    const TOP = 'aaaaaaaa-0000-4000-8000-000000000001';
    const POLL_MS = 31_000;
    afterEach(() => vi.useRealTimers());

    const open = (title: string, over: Parameters<typeof taskLine>[0] = {}) =>
        taskLine({ title, status: 'running', finished: false, ...over });
    const done = (title: string, over: Parameters<typeof taskLine>[0] = {}) => taskLine({ title, ...over });
    const tree = (lines: ReturnType<typeof taskLine>[], over: Parameters<typeof taskTree>[0] = {}) =>
        taskTree({ id: TOP, command: 'Ship the filters', state: 'review', ...over, below: { lines } });
    const answer = (rows: ReturnType<typeof taskTree>[], over: Parameters<typeof treeAnswer>[0] = {}) =>
        treeAnswer({
            navigation: {
                counts: { running: 0, review: rows.length, past: 0, archived: 0 },
                running: [],
                review: [],
                open: null,
            },
            page: { items: rows, nextCursor: null },
            ...over,
        });

    function mountTree(path: string, first: () => unknown) {
        stubFetch(({ url }) => {
            if (url.startsWith('/api/tasks')) return first();
            if (url.split('?')[0] === '/api/repos') return reposAnswer;
        });
        return renderPageAt(path);
    }
    const lineNames = (container: HTMLElement) =>
        [...container.querySelectorAll('.inbox-line a')].map((a) => a.textContent);

    it('shows open and failed tasks below as nested lines; finished ones behind Show 2 finished', async () => {
        const user = userEvent.setup();
        const { container } = mountTree('/tasks', () =>
            answer([
                tree([
                    open('Build the menu'),
                    open('Measure the query', { status: 'failed' }),
                    done('Compare libraries'),
                    done('Check storage'),
                ]),
            ])
        );
        const list = await screen.findByRole('list', { name: 'Tasks below Ship the filters' });
        expect(lineNames(container)).toEqual(['Build the menu', 'Measure the query']);
        expect(within(list).getAllByRole('link')).toHaveLength(2);
        const show = screen.getByRole('button', { name: 'Show 2 finished' });
        await user.click(show);
        expect(lineNames(container)).toEqual([
            'Build the menu',
            'Measure the query',
            'Compare libraries',
            'Check storage',
        ]);
        const hide = screen.getByRole('button', { name: 'Hide 2 finished' });
        expect(document.activeElement).toBe(hide);
        expect(container.querySelectorAll('.inbox-row')).toHaveLength(1);
    });

    it('a finished task stays while something below it is open', async () => {
        const parent = open('Prepare the API', { status: 'succeeded', id: 'bbbbbbbb-0000-4000-8000-000000000001' });
        const child = open('Measure', { parentTaskId: parent.id });
        const { container } = mountTree('/tasks', () => answer([tree([parent, child])]));
        await screen.findByRole('list', { name: 'Tasks below Ship the filters' });
        expect(lineNames(container)).toEqual(['Prepare the API', 'Measure']);
        expect(screen.queryByRole('button', { name: /finished/ })).toBeNull();
    });

    it('the number folds and unfolds, says so, and keeps focus', async () => {
        const user = userEvent.setup();
        const { container } = mountTree('/tasks', () =>
            answer([tree([open('Build the menu', { needsAnswer: true }), open('Add the API')])])
        );
        const fold = await screen.findByRole('button', { name: '2 tasks below Ship the filters, 1 needs an answer' });
        expect(fold.getAttribute('aria-expanded')).toBe('true');
        expect(fold.getAttribute('aria-controls')).toBe(`inbox-below-${TOP}`);
        await user.click(fold);
        expect(fold.getAttribute('aria-expanded')).toBe('false');
        expect(fold.hasAttribute('aria-controls')).toBe(false);
        expect(container.querySelector('.inbox-below')).toBeNull();
        expect(document.activeElement).toBe(fold);
        await user.keyboard('{Enter}');
        expect(container.querySelectorAll('.inbox-line')).toHaveLength(2);
        expect(document.activeElement).toBe(fold);
    });

    it('Past starts folded; opened, it shows every line without a button; a search match below opens it', async () => {
        const user = userEvent.setup();
        const past = tree([done('Compare libraries'), done('Check storage')], { state: 'past', status: 'succeeded' });
        const { container, unmount } = mountTree('/tasks?state=past', () => answer([past]));
        const fold = await screen.findByRole('button', { name: '2 tasks below Ship the filters' });
        expect(fold.getAttribute('aria-expanded')).toBe('false');
        expect(container.querySelector('.inbox-line')).toBeNull();
        await user.click(fold);
        expect(lineNames(container)).toEqual(['Compare libraries', 'Check storage']);
        expect(screen.queryByRole('button', { name: /finished/ })).toBeNull();
        unmount();

        const matched = tree([done('Compare libraries'), done('Check needle storage', { finished: false })], {
            state: 'past',
            status: 'succeeded',
        });
        const second = mountTree('/tasks?state=past&q=needle', () => answer([matched]));
        const open = await screen.findByRole('button', { name: '2 tasks below Ship the filters' });
        expect(open.getAttribute('aria-expanded')).toBe('true');
        expect(lineNames(second.container)).toEqual(['Check needle storage']);
        expect(screen.getByRole('button', { name: 'Show 1 finished' })).toBeTruthy();
    });

    it('folding and Show finished survive a poll, Load more and a move under Needs answer; a new tab forgets them', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        const lines = [open('Build the menu'), done('Compare libraries')];
        const other = taskTree({ id: 'cccccccc-0000-4000-8000-000000000001', command: 'Another task' });
        let next: unknown = answer([tree(lines), other], { page: { items: [tree(lines), other], nextCursor: 'more' } });
        const { container } = mountTree('/tasks', () => next);
        await user.click(await screen.findByRole('button', { name: 'Show 1 finished' }));
        expect(lineNames(container)).toContain('Compare libraries');
        // Load more: the same rows plus one, finished lines still shown.
        next = answer([other], {
            asking: null,
            page: {
                items: [taskTree({ id: 'dddddddd-0000-4000-8000-000000000001', command: 'Older' })],
                nextCursor: null,
            },
        });
        await user.click(screen.getByRole('button', { name: 'Load more' }));
        await waitFor(() => expect(container.querySelectorAll('.inbox-row')).toHaveLength(3));
        expect(lineNames(container)).toContain('Compare libraries');
        // A poll that moves the tree under Needs answer: folded state and shown finished lines stay.
        const asking = tree(lines, { asks: true });
        next = answer([other], {
            asking: { total: 1, items: [asking] },
            page: { items: [asking, other], nextCursor: null },
        });
        await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
        await waitFor(() => expect(screen.getByRole('heading', { name: 'Needs answer' })).toBeTruthy());
        expect(lineNames(container)).toContain('Compare libraries');
        await user.click(screen.getByRole('button', { name: '2 tasks below Ship the filters' }));
        expect(container.querySelector('.inbox-line')).toBeNull();
        // A new tab forgets it.
        next = answer([asking]);
        await user.click(screen.getByRole('link', { name: /^Running/ }));
        await user.click(screen.getByRole('link', { name: /^Needs attention/ }));
        const again = await screen.findByRole('button', { name: '2 tasks below Ship the filters' });
        expect(again.getAttribute('aria-expanded')).toBe('true');
    });

    it('Needs answer stands above the days only while something asks, and the tree is there once', async () => {
        const asking = tree([open('Build the menu', { needsAnswer: true })], { asks: true, treeActivityAt: stamp });
        const quiet = taskTree({
            id: 'cccccccc-0000-4000-8000-000000000001',
            command: 'Quiet task',
            treeActivityAt: stamp,
        });
        const { container, unmount } = mountTree('/tasks', () =>
            answer([asking, quiet], { asking: { total: 14, items: [asking] } })
        );
        await screen.findByRole('heading', { name: 'Needs answer' });
        const headings = [...container.querySelectorAll('h2')].map((h) => h.textContent);
        expect(headings).toEqual(['Needs answer', 'Today']);
        expect(container.querySelectorAll(`a[href="/tasks/${TOP}"]`)).toHaveLength(1);
        expect(screen.getByText('13 more need an answer. They are in the list below.')).toBeTruthy();
        expect(screen.getByText('Showing 2 loaded tasks')).toBeTruthy();
        unmount();
        const none = mountTree('/tasks', () => answer([quiet]));
        await screen.findByText('Quiet task');
        expect([...none.container.querySelectorAll('h2')].map((h) => h.textContent)).toEqual(['Today']);
    });

    it('the row shows the newest time of its tree, a line its own', async () => {
        const treeTime = new Date(Date.now() - 60_000).toISOString();
        const lineTime = new Date(Date.now() - 3 * 86_400_000).toISOString();
        const { container } = mountTree('/tasks', () =>
            answer([
                tree([open('Build the menu', { activityAt: lineTime })], {
                    activityAt: lineTime,
                    treeActivityAt: treeTime,
                }),
            ])
        );
        await screen.findByRole('list', { name: 'Tasks below Ship the filters' });
        const stamps = (selector: string) =>
            [...container.querySelectorAll(selector + ' time')].map((t) => t.getAttribute('datetime'));
        expect(stamps('.inbox-row .inbox-when')).toEqual([treeTime]);
        expect(stamps('.inbox-line .inbox-when')).toEqual([lineTime]);
        expect(container.querySelector('.inbox-group-head')!.textContent).toBe('Today');
    });

    it('more lines than sent: says how many and links to the task', async () => {
        const { container } = mountTree('/tasks', () =>
            answer([
                taskTree({
                    id: TOP,
                    command: 'Ship the filters',
                    state: 'review',
                    below: { total: 112, finished: 100, lines: [open('Build the menu'), done('Compare libraries')] },
                }),
            ])
        );
        const link = await screen.findByRole('link', {
            name: 'Showing 1 of 12. Open the task to see the tasks below it.',
        });
        expect(link.getAttribute('href')).toBe(`/tasks/${TOP}`);
        expect(container.querySelectorAll('.inbox-line')).toHaveLength(1);
    });

    it('a plain success below keeps its word for screen readers only; Archived is said', async () => {
        const { container } = mountTree('/tasks', () =>
            answer([
                tree([
                    done('Compare libraries', { finished: false }),
                    done('Old attempt', { finished: false, archivedAt: stamp }),
                ]),
            ])
        );
        await screen.findByRole('list', { name: 'Tasks below Ship the filters' });
        const words = [...container.querySelectorAll('.inbox-line .task-status span')].map((span) => [
            span.textContent,
            span.className,
        ]);
        expect(words).toEqual([
            ['Succeeded', 'visually-hidden'],
            ['Archived', ''],
        ]);
    });

    it('a poll that adds the first task below, or takes the last away, keeps focus on the title', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let next: unknown = answer([taskTree({ id: TOP, command: 'Ship the filters', state: 'review' })]);
        const { container } = mountTree('/tasks', () => next);
        const titleLink = async () =>
            (await screen.findByRole('link', { name: 'Ship the filters' })) as HTMLAnchorElement;
        const before = await titleLink();
        before.focus();
        expect(document.activeElement).toBe(before);
        next = answer([tree([open('Build the menu')])]);
        await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
        await screen.findByRole('list', { name: 'Tasks below Ship the filters' });
        expect(await titleLink()).toBe(before);
        expect(document.activeElement).toBe(before);
        expect(container.querySelectorAll('.inbox-head > a')).toHaveLength(1);
        next = answer([taskTree({ id: TOP, command: 'Ship the filters', state: 'review' })]);
        await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
        await waitFor(() => expect(container.querySelector('.inbox-below')).toBeNull());
        expect(document.activeElement).toBe(before);
    });

    it('says one and many with the right verb', async () => {
        const one = tree([open('Build the menu', { needsAnswer: true })], { asks: true });
        const two = taskTree({
            id: 'cccccccc-0000-4000-8000-000000000002',
            command: 'Second',
            asks: true,
            below: { lines: [open('A', { needsAnswer: true }), open('B', { needsAnswer: true })] },
        });
        const { unmount } = mountTree('/tasks', () => answer([one, two], { asking: { total: 2, items: [one, two] } }));
        await screen.findByRole('button', { name: '1 task below Ship the filters, 1 needs an answer' });
        expect(screen.getByRole('button', { name: '2 tasks below Second, 2 need an answer' })).toBeTruthy();
        unmount();
        for (const [total, text] of [
            [2, '1 more needs an answer. It is in the list below.'],
            [4, '3 more need an answer. They are in the list below.'],
        ] as const) {
            const view = mountTree('/tasks', () => answer([one], { asking: { total, items: [one] } }));
            expect(await screen.findByText(text)).toBeTruthy();
            view.unmount();
        }
    });

    it('an archived failed line says Archived and keeps no failure colour or mark', async () => {
        const { container } = mountTree('/tasks', () =>
            answer([tree([open('Gone', { status: 'failed', archivedAt: stamp, finished: false })])])
        );
        await screen.findByRole('list', { name: 'Tasks below Ship the filters' });
        const line = container.querySelector('.inbox-line')!;
        expect(line.querySelector('.task-status span')!.textContent).toBe('Archived');
        expect(line.querySelector('.is-failed')).toBeNull();
        expect(line.querySelector('a.is-hot')).toBeNull();
        expect(line.querySelector('.sidenav-dot')).toBeNull();
    });

    it('offers the authors of the trees under Needs answer, not only of the rows', async () => {
        const user = userEvent.setup();
        const asker = taskTree({
            id: 'cccccccc-0000-4000-8000-000000000003',
            command: 'Asks',
            asks: true,
            author: { id: 'u9', login: 'only-asking', name: null, avatarUrl: null },
        });
        const { container } = mountTree('/tasks', () =>
            answer([], {
                asking: { total: 1, items: [asker] },
                navigation: {
                    counts: { running: 1, review: 0, past: 0, archived: 0 },
                    running: [],
                    review: [],
                    open: null,
                },
            })
        );
        await screen.findByRole('heading', { name: 'Needs answer' });
        await user.click(
            within(container.querySelector<HTMLElement>('.inbox-toolbar')!).getByRole('button', {
                name: 'Author: Anyone',
            })
        );
        expect(await screen.findByRole('button', { name: 'only-asking' })).toBeTruthy();
    });

    it('a failed or malformed refresh keeps rows and lines under the warning', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let next: unknown = answer([tree([open('Build the menu')])]);
        const { container } = mountTree('/tasks', () => next);
        await screen.findByRole('list', { name: 'Tasks below Ship the filters' });
        for (const bad of [
            { status: 503, body: { error: 'down' } },
            // An older replica ignores the view and answers one row per task.
            {
                navigation: { counts: { running: 0, review: 1, past: 0, archived: 0 }, running: [], review: [] },
                page: { items: [{ id: TOP }], nextCursor: null },
            },
        ]) {
            next = bad;
            await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
            await screen.findByText("Couldn't refresh tasks; showing the last successful update.");
            expect(lineNames(container)).toEqual(['Build the menu']);
            next = answer([tree([open('Build the menu')])]);
            await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
            await waitFor(() => expect(screen.queryByText(/Couldn't refresh tasks/)).toBeNull());
        }
    });
});
