import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Skeleton } from '../src/components/Skeleton.js';

describe('Skeleton', () => {
    afterEach(cleanup);

    it('rows: one polite status naming the read, and an aria-hidden block of rows', () => {
        const { container } = render(<Skeleton shape="rows" rows={3} label="Loading agents…" />);
        const status = screen.getByRole('status');
        expect(screen.getAllByRole('status')).toHaveLength(1);
        expect(status.querySelector('.visually-hidden')?.textContent).toBe('Loading agents…');
        const block = container.querySelector('[aria-hidden="true"]');
        expect(block?.querySelectorAll('.skeleton-row')).toHaveLength(3);
        expect(block?.querySelector('.skeleton-card')).toBeNull();
    });

    it('card: one card', () => {
        const { container } = render(<Skeleton shape="card" label="Loading the request…" />);
        expect(screen.getByRole('status').textContent).toBe('Loading the request…');
        expect(container.querySelectorAll('.skeleton-card')).toHaveLength(1);
        expect(container.querySelectorAll('.skeleton-row')).toHaveLength(0);
    });

    it('keeps its place from the start and draws its blocks only after 0.3s', () => {
        vi.useFakeTimers();
        const { container } = render(<Skeleton shape="card" label="Loading the request…" />);
        const waiting = () => container.querySelector('.skeleton-waiting .skeleton-card') !== null;
        act(() => vi.advanceTimersByTime(299));
        expect(waiting()).toBe(true);
        act(() => vi.advanceTimersByTime(1));
        expect(waiting()).toBe(false);
        expect(container.querySelector('.skeleton-card')).not.toBeNull();
        vi.useRealTimers();
    });

    it('sizes its rows like a table or a list row', () => {
        const { container } = render(<Skeleton shape="rows" size="list" label="Loading tasks…" />);
        expect(container.querySelectorAll('.skeleton-row-list')).toHaveLength(3);
    });
});
