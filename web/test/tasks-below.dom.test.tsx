import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
    COORDINATOR_TASKS as TASKS,
    coordinatorThread,
    coordinatorTree,
    loneTreeOf,
    mockedActivityOf,
    type ThreadJob,
    treeNode,
    treeOf,
    type TreeFixture,
} from '../../e2e/fixtures/threads.js';
import { TaskDetailPage } from '../src/pages/TaskDetailPage.js';
import { type FetchCall, inShell, inTasks, OPEN_BOARD_SESSION, renderPage, stubFetch } from './dom.js';

const renderPageAt = (path: string) =>
    renderPage(path, [inShell(inTasks({ path: ':id', element: <TaskDetailPage /> }))]);

const MENU_ANSWER_URL = `/api/jobs/${TASKS.menu}/questions/toolu_menu_1/answer`;
const threadOf = (id: string): ThreadJob[] =>
    id === TASKS.coordinator
        ? [...coordinatorThread]
        : [
              {
                  ...coordinatorThread[0]!,
                  id,
                  rootJobId: id,
                  waitingFor: [],
                  title: null,
                  command: `task ${id.slice(0, 4)}`,
              },
          ];

/** The board as the page reads it: the session, any thread, and `tree` for the tasks below (a status number is a failure). */
function board(tree: () => unknown, extra: (call: FetchCall) => unknown = () => undefined) {
    return stubFetch((call) => {
        const own = extra(call);
        if (own !== undefined) return own;
        if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
        const [, id, what] = /^\/api\/jobs\/([^/]+)\/(thread|activity|tree)/.exec(call.url) ?? [];
        if (what === 'thread') return { jobs: threadOf(id!) };
        if (what === 'activity') return mockedActivityOf(threadOf(id!));
        if (what === 'tree') {
            const body = tree();
            return typeof body === 'number' ? { status: body, body: { error: 'board unavailable' } } : body;
        }
    });
}

/** The tree poll asks again at once, as a tab that comes back to the front does. */
const pollNow = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')));

const tileOf = async () => {
    const heading = await screen.findByRole('heading', { name: 'Tasks below' });
    return within(heading.closest('details')!);
};

const treeCalls = (calls: FetchCall[]) => calls.filter((call) => /\/tree$/.test(call.url));

/** top → a (finished) → b (running); the finished task stays because something below it is open. */
const nested = (): TreeFixture =>
    treeOf([
        treeNode({ taskId: TASKS.coordinator, title: 'Top', status: 'succeeded', open: false }),
        treeNode({ taskId: TASKS.api, parentTaskId: TASKS.coordinator, title: 'Finished parent', status: 'succeeded' }),
        treeNode({ taskId: TASKS.menu, parentTaskId: TASKS.api, title: 'Running child' }),
    ]);

/** jsdom lays nothing out: gives `el` a scroll box the test drives, like a browser would. */
function scrollBox(el: HTMLElement, box: { clientHeight: number; scrollHeight: number; scrollTop: number }) {
    const state = { ...box };
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => state.clientHeight });
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => state.scrollHeight });
    Object.defineProperty(el, 'scrollTop', {
        configurable: true,
        get: () => state.scrollTop,
        set: (value: number) => {
            state.scrollTop = value;
        },
    });
    return state;
}

const rowOf = (list: HTMLElement, title: string) => within(list).getByRole('link', { name: title }).closest('li')!;

describe('the tasks below a task', () => {
    it('Open shows unfinished and failed tasks, nested, with agent, repository, status and tokens; finished ones are on their own tab', async () => {
        const user = userEvent.setup();
        board(() => coordinatorTree);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        expect(tile.getByRole('tab', { name: 'Open 4', selected: true })).toBeTruthy();
        expect(screen.getByText('6 tasks · 1 question')).toBeTruthy();

        const list = tile.getByRole('region', { name: 'Open tasks below' });
        const menu = rowOf(list, 'Build the filter menu');
        expect(menu.textContent).toContain('ui-builder · web-app');
        expect(within(menu).getByRole('link', { name: 'Needs answer' })).toBeTruthy();
        expect(within(menu).getByText('87k')).toBeTruthy();
        const api = rowOf(list, 'Add saved filters to the orders API');
        expect(api.textContent).toContain('Claude Code · web-api');
        expect(api.textContent).toContain('Running');
        // The failed subtask is nested under its parent, and says it is a subtask.
        const measure = rowOf(api, 'Measure the orders query with five filters');
        expect(measure.textContent).toContain('subtask');
        expect(measure.textContent).toContain('Failed');
        expect(measure.parentElement!.parentElement).toBe(api);
        expect(rowOf(list, 'Write the user guide for saved filters').textContent).toContain('Queued');
        expect(within(list).queryByText('Update the release notes')).toBeNull();

        await user.click(tile.getByRole('tab', { name: 'Finished 2' }));
        const finished = tile.getByRole('region', { name: 'Finished tasks below' });
        expect(within(finished).getByText('Update the release notes')).toBeTruthy();
        expect(within(finished).getByText('Fix the date filter offset')).toBeTruthy();
    });

    it('a finished task stays while something below it is open', async () => {
        board(() => nested());
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        const list = tile.getByRole('region', { name: 'Open tasks below' });
        const parent = rowOf(list, 'Finished parent');
        expect(parent.textContent).toContain('Succeeded');
        expect(within(parent).getByRole('link', { name: 'Running child' })).toBeTruthy();
        expect(tile.getByRole('tab', { name: 'Finished 1' })).toBeTruthy();
    });

    it('a branch with a question comes first', async () => {
        board(() =>
            treeOf(
                [
                    treeNode({ taskId: TASKS.coordinator, title: 'Top', status: 'succeeded', open: false }),
                    treeNode({ taskId: TASKS.api, parentTaskId: TASKS.coordinator, title: 'Quiet branch' }),
                    treeNode({ taskId: TASKS.menu, parentTaskId: TASKS.coordinator, title: 'Branch with a question' }),
                    treeNode({
                        taskId: TASKS.guide,
                        parentTaskId: TASKS.menu,
                        title: 'Asking leaf',
                        needsAnswer: true,
                    }),
                ],
                { questions: [] }
            )
        );
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        const titles = within(tile.getByRole('region', { name: 'Open tasks below' }))
            .getAllByRole('link', { name: /branch|leaf/i })
            .map((link) => link.textContent);
        expect(titles).toEqual(['Branch with a question', 'Asking leaf', 'Quiet branch']);
    });

    describe('a tab without tasks is not shown, and an emptied one falls back to Open', () => {
        const withoutFailed = (): TreeFixture =>
            treeOf(
                coordinatorTree.tasks.map((node) =>
                    node.taskId === TASKS.measure ? { ...node, status: 'stopped' as const, open: false } : node
                ),
                { questions: coordinatorTree.questions.items }
            );

        it('falls back to Open and leaves focus where it is', async () => {
            const user = userEvent.setup();
            let current: TreeFixture = coordinatorTree;
            board(() => current);
            renderPageAt(`/tasks/${TASKS.coordinator}`);
            const tile = await tileOf();
            expect(tile.queryByRole('tab', { name: /^Cancelled/ })).toBeNull();
            await user.click(tile.getByRole('tab', { name: 'Failed 1' }));
            expect(tile.getByRole('tab', { name: 'Failed 1', selected: true })).toBeTruthy();
            // The keyboard is on something else when the poll removes the tab.
            const radio = await screen.findByRole('radio', { name: /Only its author/ });
            radio.focus();

            current = withoutFailed();
            await pollNow();
            await waitFor(() => expect(tile.queryByRole('tab', { name: /^Failed/ })).toBeNull());
            expect(tile.getByRole('tab', { name: /^Open/, selected: true })).toBeTruthy();
            expect(document.activeElement).toBe(radio);
        });

        it('moves the focus to Open when the removed tab had it', async () => {
            const user = userEvent.setup();
            let current: TreeFixture = coordinatorTree;
            board(() => current);
            renderPageAt(`/tasks/${TASKS.coordinator}`);
            const tile = await tileOf();
            await user.click(tile.getByRole('tab', { name: 'Failed 1' }));
            expect(document.activeElement).toBe(tile.getByRole('tab', { name: 'Failed 1' }));

            current = withoutFailed();
            await pollNow();
            await waitFor(() => expect(tile.queryByRole('tab', { name: /^Failed/ })).toBeNull());
            expect(document.activeElement).toBe(tile.getByRole('tab', { name: /^Open/, selected: true }));
        });
    });

    it('the arrow keys move between the tabs; a poll keeps the chosen tab', async () => {
        const user = userEvent.setup();
        board(() => coordinatorTree);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        tile.getByRole('tab', { name: 'Open 4' }).focus();
        await user.keyboard('{ArrowRight}');
        expect(document.activeElement).toBe(tile.getByRole('tab', { name: 'Questions 1', selected: true }));
        await user.keyboard('{ArrowRight}{ArrowRight}');
        expect(tile.getByRole('tab', { name: 'Finished 2', selected: true })).toBeTruthy();
        await user.keyboard('{ArrowRight}');
        expect(tile.getByRole('tab', { name: 'Open 4', selected: true })).toBeTruthy();
        await user.keyboard('{End}');
        await pollNow();
        expect(tile.getByRole('tab', { name: 'Finished 2', selected: true })).toBeTruthy();
        // One tab stop: only the selected tab is tabbable.
        expect(tile.getAllByRole('tab').filter((tab) => tab.tabIndex === 0)).toHaveLength(1);
    });

    it('Needs answer moves focus to that question in the conversation', async () => {
        const user = userEvent.setup();
        board(() => coordinatorTree);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        await user.click(tile.getByRole('link', { name: 'Needs answer' }));
        const form = await screen.findByRole('heading', { name: 'Build the filter menu asks' });
        const ask = form.closest('.tasks-below-ask')!;
        expect(ask.contains(document.activeElement)).toBe(true);
        expect((document.activeElement as HTMLInputElement).type).toBe('radio');
    });

    it('a new question below offers Jump to latest to a reader who scrolled up', async () => {
        let current: TreeFixture = loneTreeOf(TASKS.coordinator);
        const withTasks = treeOf([coordinatorTree.tasks[0]!, ...coordinatorTree.tasks.slice(1, 3)], { questions: [] });
        current = withTasks;
        board(() => current);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const conversation = await screen.findByRole('region', { name: 'Conversation' });
        const box = scrollBox(conversation, { clientHeight: 400, scrollHeight: 2000, scrollTop: 300 });
        fireEvent.scroll(conversation);
        expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull();

        box.scrollHeight = 2400;
        current = coordinatorTree;
        await pollNow();
        expect(await screen.findByRole('button', { name: 'Jump to latest' })).toBeTruthy();
        expect(box.scrollTop).toBe(300);
        // One polite line says only how many are open.
        expect(screen.getByText('1 open question from tasks below')).toBeTruthy();
    });

    it('a waiting task names what it waits for, and which have answered', async () => {
        const answered = treeOf(
            coordinatorTree.tasks.map((node) =>
                node.taskId === TASKS.coordinator
                    ? {
                          ...node,
                          waits: [
                              {
                                  mode: 'any' as const,
                                  deadlineAt: '2026-09-01T18:40:00.000Z',
                                  requests: [
                                      { taskId: TASKS.notes, answered: true },
                                      { taskId: TASKS.guide, answered: false },
                                      { taskId: null, answered: true },
                                      { taskId: '99999999-0000-4000-8000-000000000000', answered: false },
                                  ],
                              },
                          ],
                      }
                    : node
            ),
            { questions: coordinatorTree.questions.items }
        );
        board(() => answered);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const controls = await screen.findByRole('region', { name: 'Task controls' });
        await waitFor(() =>
            expect(controls.textContent).toContain(
                'Waiting for any of: Update the release notes (finished), Write the user guide for saved filters, ' +
                    'a removed task (finished), a task that is not listed. Until 2026-09-01 18:40 UTC.'
            )
        );
        expect(within(controls).getByText('Waiting for tasks')).toBeTruthy();
    });

    it('answers a nested question from the top task on the asking run’s route, and keeps who answered', async () => {
        const user = userEvent.setup();
        let answeredNow = false;
        const calls = board(
            () =>
                answeredNow
                    ? treeOf(coordinatorTree.tasks.map((n) => ({ ...n, needsAnswer: false })))
                    : coordinatorTree,
            (call) => {
                if (call.method === 'POST' && call.url === MENU_ANSWER_URL) {
                    answeredNow = true;
                    return {
                        ...coordinatorTree.questions.items[0]!.question,
                        status: 'answered',
                        answerable: false,
                        answers: { 'Who should see a saved filter?': 'Only its author' },
                        answeredByTask: { taskId: TASKS.coordinator },
                        answeredAt: '2026-09-01T18:30:00.000Z',
                    };
                }
            }
        );
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        await user.click(await screen.findByRole('radio', { name: /Only its author/ }));
        await user.click(screen.getByRole('button', { name: 'Submit' }));

        const posted = calls.filter((call) => call.method === 'POST');
        expect(posted).toHaveLength(1);
        expect(posted[0]!.url).toBe(MENU_ANSWER_URL);
        expect(posted[0]!.body).toEqual({ answers: { 'Who should see a saved filter?': 'Only its author' } });
        // The read no longer lists the question; the conversation keeps it, with who answered.
        const status = await screen.findByText(/Answered by task/);
        expect(within(status.closest('p')!).getByRole('link', { name: '#5c1e07ab' })).toBeTruthy();
        await pollNow();
        expect(screen.getByText(/Answered by task/)).toBeTruthy();
        expect(screen.getByRole('heading', { name: 'Build the filter menu asks' })).toBeTruthy();
    });

    it('a poll keeps a half-written answer', async () => {
        const user = userEvent.setup();
        board(() => coordinatorTree);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const radio = await screen.findByRole('radio', { name: /Everyone in the workspace/ });
        await user.click(radio);
        await pollNow();
        await pollNow();
        expect((screen.getByRole('radio', { name: /Everyone in the workspace/ }) as HTMLInputElement).checked).toBe(
            true
        );
    });

    it('a question answered elsewhere leaves the list', async () => {
        let current: TreeFixture = coordinatorTree;
        board(() => current);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        await screen.findByRole('heading', { name: 'Build the filter menu asks' });
        current = treeOf(
            coordinatorTree.tasks.map((node) => ({ ...node, needsAnswer: false })),
            { questions: [] }
        );
        await pollNow();
        await waitFor(() => expect(screen.queryByRole('heading', { name: 'Build the filter menu asks' })).toBeNull());
        const tile = await tileOf();
        expect(tile.queryByRole('link', { name: 'Needs answer' })).toBeNull();
    });

    it('a first read that fails is an error with Retry, never "no tasks"; the next good read clears it', async () => {
        const user = userEvent.setup();
        let reply: unknown = 503;
        board(() => reply);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        expect(tile.getByText('Not read')).toBeTruthy();
        expect(tile.getByRole('alert').textContent).toContain('board unavailable');
        expect(screen.queryByText(/no tasks/i)).toBeNull();
        reply = coordinatorTree;
        await user.click(tile.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(tile.queryByRole('alert')).toBeNull());
        expect(tile.getByRole('tab', { name: 'Open 4' })).toBeTruthy();
    });

    it('a later failure keeps the rows and says they may have changed', async () => {
        let reply: unknown = coordinatorTree;
        board(() => reply);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        reply = 503;
        await pollNow();
        expect(await tile.findByText('This could not be read again. What follows may have changed.')).toBeTruthy();
        expect(tile.getByText('Build the filter menu')).toBeTruthy();
        reply = coordinatorTree;
        await pollNow();
        await waitFor(() => expect(tile.queryByRole('alert')).toBeNull());
    });

    it.each([
        [
            'a count that is not a number',
            (tree: TreeFixture) => ({ ...tree, counts: { ...tree.counts, open: 'four' } }),
        ],
        [
            'a task of an unknown status',
            (tree: TreeFixture) => ({
                ...tree,
                tasks: tree.tasks.map((node, index) => (index === 1 ? { ...node, status: 'paused' } : node)),
            }),
        ],
        ['no tasks at all', (tree: TreeFixture) => ({ ...tree, tasks: [] })],
        [
            'a question without its form',
            (tree: TreeFixture) => ({
                ...tree,
                questions: { total: 1, items: [{ ...tree.questions.items[0]!, question: { id: 'x' } }] },
            }),
        ],
    ])('a malformed body is a failed read: %s', async (_name, break_) => {
        board(() => break_(coordinatorTree));
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        expect(tile.getByText('Not read')).toBeTruthy();
        expect(tile.getByRole('alert').textContent).toContain('could not be read');
        expect(screen.queryByText('Build the filter menu')).toBeNull();
    });

    it('a task with nothing below shows no tile', async () => {
        board(() => loneTreeOf(TASKS.coordinator));
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        await screen.findByRole('region', { name: 'Task controls' });
        await waitFor(() => expect(screen.queryByRole('heading', { name: 'Tasks below' })).toBeNull());
        // (The sidebar's own list read is unanswered here: its alert is not this tile's.)
        expect(screen.queryByText(/could not be read/)).toBeNull();
    });

    it('a cut list says how many are not shown', async () => {
        board(() =>
            treeOf(coordinatorTree.tasks.slice(0, 3), {
                total: 300,
                counts: { open: 300, finished: 0, questions: 0, failed: 0 },
                questionsTotal: 52,
                questions: coordinatorTree.questions.items,
            })
        );
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        expect(tile.getByText('Showing 2 of 300. Open a task to see what is below it.')).toBeTruthy();
        expect(await screen.findByText('51 more questions are open. Open the task that asks.')).toBeTruthy();
    });

    it('tokens nobody reported are a dash', async () => {
        board(() => coordinatorTree);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        const guide = rowOf(
            tile.getByRole('region', { name: 'Open tasks below' }),
            'Write the user guide for saved filters'
        );
        expect(within(guide).getByText('—')).toBeTruthy();
        expect(within(guide).getByText('No tokens reported yet')).toBeTruthy();
        expect(tile.getByText(/1 of them reported none yet/)).toBeTruthy();
        expect(tile.getByText('317,871')).toBeTruthy();
    });

    it('draws no token line while no task of the tree has reported tokens', async () => {
        board(() => ({
            ...coordinatorTree,
            tasks: coordinatorTree.tasks.map((node) => ({ ...node, tokens: null })),
            tokens: { used: 0, reported: 0 },
        }));
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        expect(tile.queryByText(/tokens in this task and all tasks below it/)).toBeNull();
        expect(tile.queryByText(/reported none yet/)).toBeNull();
    });

    it('a new run of the coordinator refreshes the thread', async () => {
        let head = TASKS.coordinator as string;
        const calls = board(() => ({
            ...coordinatorTree,
            tasks: coordinatorTree.tasks.map((node, index) => (index === 0 ? { ...node, headRunId: head } : node)),
        }));
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        await tileOf();
        const reads = () => calls.filter((call) => /\/thread/.test(call.url)).length;
        const before = reads();
        head = 'eeeeeeee-0000-4000-8000-000000000999';
        await pollNow();
        await waitFor(() => expect(reads()).toBeGreaterThan(before));
        const settled = reads();
        await pollNow();
        // Hung on the two ids only: the same id again asks nothing more of the thread beyond its own poll.
        expect(reads() - settled).toBeLessThanOrEqual(1);
    });

    it('an answer that lands after navigating away changes nothing on the new page', async () => {
        const user = userEvent.setup();
        let release!: (reply: unknown) => void;
        const held = new Promise<unknown>((resolve) => {
            release = resolve;
        });
        const calls = board(
            () => coordinatorTree,
            (call) => {
                if (call.method === 'POST' && call.url === MENU_ANSWER_URL) return held;
                // The task navigated to has nothing below it.
                if (call.url === `/api/jobs/${TASKS.api}/tree`) return loneTreeOf(TASKS.api);
            }
        );
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        await user.click(await screen.findByRole('radio', { name: /Only its author/ }));
        await user.click(screen.getByRole('button', { name: 'Submit' }));
        const tile = await tileOf();
        await user.click(tile.getByRole('link', { name: 'Add saved filters to the orders API' }));
        await waitFor(() => expect(screen.queryByRole('heading', { name: 'Build the filter menu asks' })).toBeNull());
        const before = treeCalls(calls).length;
        await act(async () => {
            release({
                ...coordinatorTree.questions.items[0]!.question,
                status: 'answered',
                answerable: false,
                answers: { 'Who should see a saved filter?': 'Only its author' },
                answeredByTask: { taskId: TASKS.coordinator },
            });
            await held;
        });
        expect(treeCalls(calls)).toHaveLength(before);
        expect(screen.queryByText(/Answered by/)).toBeNull();
    });

    it('a later failed read is said when the last good tree was empty, and an empty tree read well draws nothing', async () => {
        const user = userEvent.setup();
        // A running task with nothing below it: the tree keeps being read.
        let reply: unknown = treeOf([treeNode({ taskId: TASKS.coordinator, title: 'Top' })]);
        board(() => reply);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        await screen.findByRole('region', { name: 'Task controls' });
        expect(screen.queryByRole('heading', { name: 'Tasks below' })).toBeNull();

        reply = 503;
        await pollNow();
        const tile = await tileOf();
        expect(tile.getByRole('alert').textContent).toContain('board unavailable');
        reply = coordinatorTree;
        await user.click(tile.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(tile.queryByRole('alert')).toBeNull());
        expect(tile.getByRole('tab', { name: 'Open 4' })).toBeTruthy();
    });

    it('the polite line of the questions is one element that only changes its text', async () => {
        let current: TreeFixture = treeOf(coordinatorTree.tasks, { questions: [] });
        board(() => current);
        const { container } = renderPageAt(`/tasks/${TASKS.coordinator}`);
        await tileOf();
        const line = await waitFor(() => {
            const found = container.querySelector('.tasks-below-asks > [role="status"]');
            if (found === null) throw new Error('the status line is not mounted');
            return found;
        });
        expect(line.textContent).toBe('');

        current = coordinatorTree;
        await pollNow();
        await waitFor(() => expect(line.textContent).toBe('1 open question from tasks below'));
        expect(container.querySelector('.tasks-below-asks > [role="status"]')).toBe(line);
    });

    it('two waits of one task with the same mode and deadline both show, under distinct keys', async () => {
        const deadlineAt = '2026-09-01T18:40:00.000Z';
        const twice = treeOf(
            coordinatorTree.tasks.map((node) =>
                node.taskId === TASKS.api
                    ? {
                          ...node,
                          waits: [
                              {
                                  mode: 'all' as const,
                                  deadlineAt,
                                  requests: [{ taskId: TASKS.notes, answered: false }],
                              },
                              {
                                  mode: 'all' as const,
                                  deadlineAt,
                                  requests: [{ taskId: TASKS.dates, answered: false }],
                              },
                          ],
                      }
                    : node
            ),
            { questions: [] }
        );
        const errors: unknown[][] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void errors.push(args);
        try {
            board(() => twice);
            renderPageAt(`/tasks/${TASKS.coordinator}`);
            const tile = await tileOf();
            const row = rowOf(
                tile.getByRole('region', { name: 'Open tasks below' }),
                'Add saved filters to the orders API'
            );
            expect(row.textContent).toContain('Waiting for all of: Update the release notes.');
            expect(row.textContent).toContain('Waiting for all of: Fix the date filter offset.');
        } finally {
            console.error = original;
        }
        expect(errors.filter((args) => String(args[0]).includes('same key'))).toEqual([]);
    });

    it('says tasks the list does not hold once, with a number, after the ones it can name', async () => {
        const unknown = (n: number) => ({ taskId: `99999999-0000-4000-8000-00000000000${n}`, answered: false });
        const waiting = treeOf(
            coordinatorTree.tasks.map((node) =>
                node.taskId === TASKS.coordinator
                    ? {
                          ...node,
                          waits: [
                              {
                                  mode: 'all' as const,
                                  deadlineAt: '2026-09-01T18:40:00.000Z',
                                  requests: [
                                      unknown(1),
                                      { taskId: TASKS.notes, answered: false },
                                      unknown(2),
                                      unknown(3),
                                  ],
                              },
                          ],
                      }
                    : node
            ),
            { questions: [] }
        );
        board(() => waiting);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const controls = await screen.findByRole('region', { name: 'Task controls' });
        await waitFor(() =>
            expect(controls.textContent).toContain(
                'Waiting for all of: Update the release notes, 3 tasks that are not listed. Until'
            )
        );
        expect(controls.textContent).not.toContain('a task that is not listed, a task');
    });

    describe('an answer in flight', () => {
        const ANSWER = { 'Who should see a saved filter?': 'Only its author' };
        const without = () =>
            treeOf(
                coordinatorTree.tasks.map((n) => ({ ...n, needsAnswer: false })),
                { questions: [] }
            );

        async function submitHeld(settle: 'resolve' | 'reject') {
            const user = userEvent.setup();
            let current: TreeFixture = coordinatorTree;
            let finish!: (reply: unknown) => void;
            const held = new Promise<unknown>((resolve) => {
                finish = resolve;
            });
            board(
                () => current,
                (call) => (call.method === 'POST' && call.url === MENU_ANSWER_URL ? held : undefined)
            );
            renderPageAt(`/tasks/${TASKS.coordinator}`);
            await user.click(await screen.findByRole('radio', { name: /Only its author/ }));
            await user.click(screen.getByRole('button', { name: 'Submit' }));
            await screen.findByRole('button', { name: 'Sending…' });
            // The board saved the answer: the next read no longer lists the question.
            current = without();
            await pollNow();
            await waitFor(() => expect(screen.queryByRole('link', { name: 'Needs answer' })).toBeNull());
            // The form is still the same form, in flight.
            expect(screen.getByRole('button', { name: 'Sending…' })).toBeTruthy();
            await act(async () => {
                finish(
                    settle === 'resolve'
                        ? {
                              ...coordinatorTree.questions.items[0]!.question,
                              status: 'answered',
                              answerable: false,
                              answers: ANSWER,
                              answeredByTask: { taskId: TASKS.coordinator },
                              answeredAt: '2026-09-01T18:30:00.000Z',
                          }
                        : { status: 500, body: { error: 'board unavailable' } }
                );
                await held;
            });
            return user;
        }

        it('a success after the poll dropped the question keeps the answer and who gave it', async () => {
            await submitHeld('resolve');
            expect(await screen.findByText(/Answered by task/)).toBeTruthy();
            expect(screen.getByText('Only its author')).toBeTruthy();
            expect(screen.queryByRole('radio')).toBeNull();
        });

        it('a failure after the poll dropped the question keeps the draft and says why', async () => {
            await submitHeld('reject');
            expect(await screen.findByText(/Your answer was not sent/)).toBeTruthy();
            expect((screen.getByRole('radio', { name: /Only its author/ }) as HTMLInputElement).checked).toBe(true);
            expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
        });
    });

    it('Needs answer goes to the open question, not to an older answered one of the same task', async () => {
        const user = userEvent.setup();
        const again = {
            ...coordinatorTree.questions.items[0]!,
            question: {
                ...coordinatorTree.questions.items[0]!.question,
                id: 'toolu_menu_2',
                askedAt: '2026-09-01T18:50:00.000Z',
            },
        };
        let current: TreeFixture = coordinatorTree;
        board(
            () => current,
            (call) => {
                if (call.method === 'POST' && call.url === MENU_ANSWER_URL) {
                    current = treeOf(coordinatorTree.tasks, { questions: [again] });
                    return {
                        ...coordinatorTree.questions.items[0]!.question,
                        status: 'answered',
                        answerable: false,
                        answers: { 'Who should see a saved filter?': 'Only its author' },
                        answeredByTask: { taskId: TASKS.coordinator },
                    };
                }
            }
        );
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        await user.click(await screen.findByRole('radio', { name: /Only its author/ }));
        await user.click(screen.getByRole('button', { name: 'Submit' }));
        await screen.findByText(/Answered by task/);
        // The task asks again: the first, answered question stays; the new one is open.
        await pollNow();
        await waitFor(() =>
            expect(screen.getAllByRole('heading', { name: 'Build the filter menu asks' })).toHaveLength(2)
        );
        const tile = await tileOf();
        await user.click(tile.getByRole('link', { name: 'Needs answer' }));
        const open = screen
            .getAllByRole('radio', { name: /Only its author/ })
            .find((radio) => !(radio as HTMLInputElement).disabled)!;
        expect(document.activeElement).toBe(open);
    });

    it('a row opens its task through the title link stretched over it; Needs answer and the parent link keep their own', async () => {
        board(() => coordinatorTree);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        const list = tile.getByRole('region', { name: 'Open tasks below' });
        const row = rowOf(list, 'Build the filter menu').querySelector('.row-link')!;
        expect(row).toBeTruthy();
        const targets = [...row.querySelectorAll('.row-link-target')];
        expect(targets.map((target) => target.textContent)).toEqual(['Build the filter menu']);
        // One focusable link for the title, one for "Needs answer": a click on the row is the title's.
        expect(
            within(row as HTMLElement)
                .getAllByRole('link')
                .map((link) => link.textContent)
        ).toEqual(['Build the filter menu', 'Needs answer']);
        expect(
            within(row as HTMLElement)
                .getByRole('link', { name: 'Needs answer' })
                .classList.contains('row-link-target')
        ).toBe(false);
        // A nested row is its own row: the parent's stretched link does not cover it.
        const api = rowOf(list, 'Add saved filters to the orders API');
        expect(api.querySelectorAll(':scope > .row-link')).toHaveLength(1);
        expect(api.querySelector(':scope > .row-link')!.querySelector('ul')).toBeNull();
    });

    it('holds the place of the tile while the first read runs when the thread says tasks are below, and nothing otherwise', async () => {
        let release!: (reply: unknown) => void;
        const held = new Promise<unknown>((resolve) => {
            release = resolve;
        });
        board(
            () => held,
            () => undefined
        );
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        // The coordinator waits for tasks: the thread knows. A skeleton, not the tile and not an error.
        expect(await screen.findByText('Loading the tasks below…')).toBeTruthy();
        expect(screen.queryByRole('heading', { name: 'Tasks below' })).toBeNull();
        expect(screen.queryByText(/could not be read/)).toBeNull();
        await act(async () => {
            release(coordinatorTree);
            await held;
        });
        await tileOf();
        expect(screen.queryByText('Loading the tasks below…')).toBeNull();
    });

    it('a task the thread says nothing about draws nothing while the first read runs', async () => {
        const hold = new Promise<unknown>(() => undefined);
        stubFetch((call) => {
            if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
            if (/\/thread/.test(call.url)) return { jobs: threadOf(TASKS.api) };
            if (/\/activity/.test(call.url)) return mockedActivityOf(threadOf(TASKS.api));
            if (/\/tree$/.test(call.url)) return hold;
        });
        renderPageAt(`/tasks/${TASKS.api}`);
        await screen.findByRole('region', { name: 'Task controls' });
        expect(screen.queryByText('Loading the tasks below…')).toBeNull();
        expect(screen.queryByRole('heading', { name: 'Tasks below' })).toBeNull();
    });

    it('holds the place when the thread says tasks are below though nothing is waited for; an answer without the field behaves as before', async () => {
        const hold = new Promise<unknown>(() => undefined);
        const serve = (below: boolean | undefined) =>
            stubFetch((call) => {
                const jobs = threadOf(TASKS.api).map(({ hasTasksBelow: _dropped, ...job }) =>
                    below === undefined ? job : { ...job, hasTasksBelow: below }
                );
                if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
                if (/\/thread/.test(call.url)) return { jobs };
                if (/\/activity/.test(call.url)) return mockedActivityOf(threadOf(TASKS.api));
                if (/\/tree$/.test(call.url)) return hold;
            });
        serve(true);
        const first = renderPageAt(`/tasks/${TASKS.api}`);
        expect(await screen.findByText('Loading the tasks below…')).toBeTruthy();
        first.unmount();
        for (const below of [false, undefined]) {
            serve(below);
            const view = renderPageAt(`/tasks/${TASKS.api}`);
            await screen.findByRole('region', { name: 'Task controls' });
            expect(screen.queryByText('Loading the tasks below…')).toBeNull();
            view.unmount();
        }
    });

    it('a tab with no tasks names no count, and a later failed read keeps its Retry with the rows', async () => {
        const user = userEvent.setup();
        let reply: unknown = treeOf(
            coordinatorTree.tasks.map((node, index) =>
                index === 0 ? node : { ...node, status: 'succeeded' as const, open: false, needsAnswer: false }
            ),
            { questions: [] }
        );
        board(() => reply);
        renderPageAt(`/tasks/${TASKS.coordinator}`);
        const tile = await tileOf();
        expect(tile.getByRole('tab', { name: 'Open', selected: true })).toBeTruthy();
        expect(tile.getByText('Every task below is finished.')).toBeTruthy();
        reply = 503;
        await pollNow();
        await tile.findByText('This could not be read again. What follows may have changed.');
        reply = coordinatorTree;
        await user.click(tile.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(tile.queryByRole('alert')).toBeNull());
    });
});
