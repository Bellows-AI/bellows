import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { Job } from '../src/api/useJobs.js';
import { TaskRun } from '../src/panels/TaskRun.js';
import { job } from './tasks-fixtures.js';
import './dom.js';

const view = (run: Job) => (
    <MemoryRouter>
        <TaskRun job={run} index={1} onAnswer={vi.fn()} />
    </MemoryRouter>
);

describe('TaskRun — text that opens in place', () => {
    it('opens a cut answer in place and folds it back', async () => {
        const user = userEvent.setup();
        const summary = `${'word '.repeat(78)}word…`;
        render(view(job({ summary, finalMessage: `${'word '.repeat(100)}end.\n\nSecond paragraph.` })));
        const button = screen.getByRole('button', { name: 'Show more' });
        expect(button.getAttribute('aria-expanded')).toBe('false');
        expect(screen.getByText(summary, { exact: false })).toBeTruthy();

        await user.click(button);
        const open = screen.getByRole('button', { name: 'Show less' });
        expect(open.getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByText('Second paragraph.')).toBeTruthy();
        expect(screen.queryByText(summary, { exact: false })).toBeNull();
        expect(document.activeElement).toBe(open);

        await user.click(open);
        const closed = screen.getByRole('button', { name: 'Show more' });
        expect(screen.queryByText('Second paragraph.')).toBeNull();
        expect(screen.getByText(summary, { exact: false })).toBeTruthy();
        expect(document.activeElement).toBe(closed);
    });

    it('opens the log of a run that left no answer', async () => {
        const user = userEvent.setup();
        render(view(job({ summary: null, output: '\x1b[0m<b>raw line</b>' })));
        expect(screen.getByText(/No agent summary was captured\./)).toBeTruthy();
        await user.click(screen.getByRole('button', { name: 'Show more' }));
        expect(screen.getByText(/raw line/).textContent).toBe('<b>raw line</b> Show less');
        expect(document.querySelector('.chat-exchange b')).toBeNull();
    });

    it('opens live output in place and stays open across polls', async () => {
        const user = userEvent.setup();
        const live = job({ status: 'running', output: 'Running Bash.\nFixed the loop.\n\nAdded a test.' });
        const { rerender } = render(view(live));
        expect(screen.queryByText('Fixed the loop.')).toBeNull();
        await user.click(screen.getByRole('button', { name: 'Show more' }));
        expect(screen.getByText('Running Bash.')).toBeTruthy();
        expect(screen.getByText('Fixed the loop.')).toBeTruthy();
        const added = screen.getByText('Added a test.');
        expect(added).toBeTruthy();
        const dots = document.querySelector('.run-dots')!;
        expect(added.compareDocumentPosition(dots) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Show less' })).toBeTruthy();

        rerender(view({ ...live, output: `${live.output}\n\nAnd a third step.` }));
        expect(screen.getByRole('button', { name: 'Show less' })).toBeTruthy();
        expect(screen.getByText('And a third step.')).toBeTruthy();
    });
});
