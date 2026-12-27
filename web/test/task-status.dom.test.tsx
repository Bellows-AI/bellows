import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskStatus } from '../src/components/TaskStatus.js';
import { type TaskStatus as TaskState, type TaskTone, taskDotClass, taskTone } from '../src/task-tree.js';

/** The one task status grammar: a dot and plain text, emphasis only for a failure and a question. */

afterEach(cleanup);

const TONES: TaskTone[] = [
    'none',
    'answer',
    'queued',
    'running',
    'stopping',
    'waiting',
    'review',
    'failed',
    'stopped',
    'done',
];

describe('TaskStatus', () => {
    it.each(TONES)('renders the %s label as text, never as a pill', (tone) => {
        const { container } = render(<TaskStatus label="A label" tone={tone} />);
        expect(screen.getByText('A label')).toBeTruthy();
        expect(container.querySelector('.pill')).toBeNull();
        expect(container.querySelector('.task-status .sidenav-dot')?.getAttribute('aria-hidden')).toBe('true');
    });

    // One status per tone, built from the fields `taskTone` reads: the sidebar and the inbox paint their dots
    // with `taskDotClass`, so the dot here must be the same class — one color per state in every view.
    const base: TaskState = {
        status: 'succeeded',
        cancelRequestedAt: null,
        doneAt: null,
        waitReason: null,
        waitTerminalReason: null,
        needsAnswer: false,
    };
    const STATUS_OF: Record<TaskTone, TaskState> = {
        none: { ...base, status: null },
        answer: { ...base, status: 'running', needsAnswer: true },
        queued: { ...base, status: 'queued' },
        running: { ...base, status: 'running' },
        stopping: { ...base, status: 'running', cancelRequestedAt: '2026-09-01T12:00:00.000Z' },
        waiting: { ...base, status: 'queued', waitReason: 'review' },
        review: base,
        failed: { ...base, status: 'failed' },
        stopped: { ...base, status: 'stopped' },
        done: { ...base, doneAt: '2026-09-01T13:00:00.000Z' },
    };

    it.each(TONES)('paints the %s dot with the sidebar and inbox dot class', (tone) => {
        const status = STATUS_OF[tone];
        expect(taskTone(status)).toBe(tone);
        const { container } = render(<TaskStatus label="x" tone={tone} />);
        const dot = container.querySelector('.task-status .sidenav-dot')!;
        expect([...dot.classList].filter((name) => name !== 'sidenav-dot')).toEqual(
            taskDotClass(status).split(' ').filter(Boolean)
        );
    });

    it('emphasizes only a failure and a question', () => {
        const { container } = render(
            <>
                <TaskStatus label="Failed" tone="failed" />
                <TaskStatus label="Needs answer" tone="answer" />
                <TaskStatus label="Running" tone="running" />
            </>
        );
        expect(screen.getByText('Failed').className).toContain('is-failed');
        expect(screen.getByText('Needs answer').className).toContain('is-answer');
        expect(screen.getByText('Running').className).not.toMatch(/is-(failed|answer)/);
        expect(container.querySelectorAll('.is-failed, .is-answer')).toHaveLength(2);
    });

    it('hides a quiet label from sight but keeps it for screen readers', () => {
        render(<TaskStatus label="Succeeded" tone="review" quiet />);
        expect(screen.getByText('Succeeded').className).toContain('visually-hidden');
    });

    it('ignores quiet for a failure and a question', () => {
        render(
            <>
                <TaskStatus label="Failed" tone="failed" quiet />
                <TaskStatus label="Needs answer" tone="answer" quiet />
            </>
        );
        expect(screen.getByText('Failed').className).not.toContain('visually-hidden');
        expect(screen.getByText('Needs answer').className).not.toContain('visually-hidden');
    });
});
