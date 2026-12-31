import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { mockedActivityOf, publishedThread } from '../../e2e/fixtures/threads.js';
import { RouteError } from '../src/components/RouteError.js';
import { TaskDetailPage } from '../src/pages/TaskDetailPage.js';
import { inShell, inTasks, OPEN_BOARD_SESSION, renderPage, stubFetch } from './dom.js';

const renderPageAt = (path: string) =>
    renderPage(path, [inShell(inTasks({ path: ':id', element: <TaskDetailPage /> }))]);

/** a failed thread tick keeps the poll alive, says so with a Retry, and heals on its own. */
const TASK = publishedThread[0]!.id;
const threadFetches = (calls: { url: string }[]) => calls.filter((call) => /\/api\/jobs\/[^/]+\/thread/.test(call.url));

/** The thread answers `replies` in order (an HTTP status number is a failure), then the last one forever. */
function board(replies: (number | 'ok')[]) {
    let served = 0;
    return stubFetch((call) => {
        if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
        if (/\/api\/jobs\/[^/]+\/activity/.test(call.url)) return mockedActivityOf(publishedThread);
        if (/\/api\/jobs\/[^/]+\/thread/.test(call.url)) {
            const reply = replies[Math.min(served++, replies.length - 1)]!;
            return reply === 'ok' ? { jobs: publishedThread } : { status: reply, body: { error: 'board unavailable' } };
        }
    });
}

describe('thread poll after a failed tick', () => {
    it('keeps polling, then clears the error and shows the thread once the board answers', async () => {
        const calls = board([503, 'ok']);
        renderPageAt(`/tasks/${TASK}`);
        // The page also reads the sidebar list, which this board answers 404: several alerts, one ours.
        expect((await screen.findAllByRole('alert')).map((alert) => alert.textContent).join(' ')).toContain(
            'board unavailable'
        );
        const failed = threadFetches(calls).length;
        // The retry comes from the poll's own timer: nothing here asks for it.
        expect(await screen.findByRole('region', { name: 'Conversation' })).toBeTruthy();
        expect(threadFetches(calls).length).toBeGreaterThan(failed);
        expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('Retry fetches the thread at once', async () => {
        const calls = board([503, 503, 503, 'ok']);
        renderPageAt(`/tasks/${TASK}`);
        const retry = await screen.findByRole('button', { name: 'Retry' });
        const before = threadFetches(calls).length;
        await act(async () => {
            await userEvent.click(retry);
        });
        expect(threadFetches(calls).length).toBe(before + 1);
    });
});

describe('an ended thread that waits for tasks', () => {
    const WAIT = {
        waitId: 'w1',
        requestId: 'r1',
        answered: 0,
        expected: 1,
        mode: 'all' as const,
        deadlineAt: '2026-09-01T13:00:00.000Z',
    };
    const ended = publishedThread.map((job) => ({ ...job, status: 'succeeded' as const, doneAt: null }));
    const withWait = ended.map((job, index) => (index === ended.length - 1 ? { ...job, waitingFor: [WAIT] } : job));

    it('is read again, and its menu holds Mark done while Stop task is the primary', async () => {
        let reads = 0;
        stubFetch((call) => {
            if (call.url === '/api/auth/me') return OPEN_BOARD_SESSION;
            if (/\/api\/jobs\/[^/]+\/activity/.test(call.url)) return mockedActivityOf(publishedThread);
            if (/\/api\/jobs\/[^/]+\/thread/.test(call.url)) {
                reads += 1;
                return { jobs: reads < 3 ? withWait : ended };
            }
        });
        renderPageAt(`/tasks/${TASK}`);
        const stop = await screen.findByRole('button', { name: 'Stop task' });
        expect(stop).toBeTruthy();
        await userEvent.click(screen.getByRole('button', { name: 'More task actions' }));
        expect(await screen.findByRole('menuitem', { name: 'Mark done' })).toBeTruthy();
        await userEvent.keyboard('{Escape}');
        // The wait ends on the board: a later read, started by the page's own timer, brings Mark done forward.
        expect(await screen.findByRole('button', { name: 'Mark done' })).toBeTruthy();
        expect(reads).toBeGreaterThanOrEqual(3);
        expect(screen.queryByRole('button', { name: 'Stop task' })).toBeNull();
    });
});

describe('route errorElement', () => {
    it('renders an alert and a reload action when a route throws while rendering', () => {
        const Boom = () => {
            throw new Error('render blew up');
        };
        const router = createMemoryRouter([{ path: '*', element: <Boom />, errorElement: <RouteError /> }]);
        render(<RouterProvider router={router} />);
        expect(screen.getByRole('alert').textContent).toContain('render blew up');
        expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    });
});
