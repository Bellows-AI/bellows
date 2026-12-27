import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskStatus } from '../src/components/TaskStatus.js';
import type { TaskTone } from '../src/task-tree.js';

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
        expect(container.querySelector('.task-status-dot')?.getAttribute('aria-hidden')).toBe('true');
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
