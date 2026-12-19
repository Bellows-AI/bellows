import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RepoCombobox } from '../src/components/RepoCombobox.js';
import { NO_REPO_CHOICE } from '../src/task-composer.js';
import { stubFetch, stubIntersectionObserver } from './dom.js';

/** The repository chip over a stubbed board: a count line, the next page at the end, a failure that says so. */

const page = (names: string[], cursor: string | null, total: number, matched = total) => ({
    repos: names.map((n) => ({ owner: 'acme', name: n, private: false, defaultBranch: 'main', pushedAt: null })),
    cursor,
    total,
    matched,
    installation: null,
    meta: { fetchedAt: null, error: null },
});

const chip = () => screen.getByRole('button', { name: 'Repository: Select a repository' });
const optionNames = () => screen.getAllByRole('option').map((o) => o.textContent);

describe('the repository combobox', () => {
    it('shows how much is loaded and loads the next page at the end of the list', async () => {
        const io = stubIntersectionObserver();
        stubFetch(({ url }) => {
            if (url === '/api/repos') return page(['web', 'api'], 'c1', 3);
            if (url === '/api/repos?cursor=c1') return page(['docs'], null, 3);
        });
        const user = userEvent.setup();
        render(<RepoCombobox value="" onChange={vi.fn()} />);

        await user.click(chip());
        await screen.findByText('Showing 2 of 3');
        expect(optionNames()).toEqual(['acme/web', 'acme/api']);

        act(() => io.reachEnd());
        await screen.findByText('Showing 3 of 3');
        expect(optionNames()).toEqual(['acme/web', 'acme/api', 'acme/docs']);
    });

    it('searches on the board and counts the matches', async () => {
        stubFetch(({ url }) => {
            if (url === '/api/repos') return page(['web', 'api'], null, 3);
            if (url === '/api/repos?q=web') return page(['web'], null, 3, 1);
        });
        const user = userEvent.setup();
        render(<RepoCombobox value="" onChange={vi.fn()} />);

        await user.click(chip());
        await screen.findByText('Showing 2 of 3');
        await user.type(screen.getByRole('combobox', { name: 'Search repository' }), 'web');

        await screen.findByText('1 of 1 matches');
        expect(optionNames()).toEqual(['acme/web']);
    });

    it('shows a failed read as an alert with Retry, never as no repositories', async () => {
        let failed = false;
        stubFetch(({ url }) => {
            if (url !== '/api/repos') return;
            if (!failed) {
                failed = true;
                return { status: 503, body: { error: 'GitHub is unreachable' } };
            }
            return page(['web'], null, 1);
        });
        const user = userEvent.setup();
        render(<RepoCombobox value="" onChange={vi.fn()} />);

        await user.click(chip());
        expect((await screen.findByRole('alert')).textContent).toMatch(/GitHub is unreachable|Could not list/);
        expect(screen.queryByText('No repositories match')).toBeNull();

        await user.click(screen.getByRole('option', { name: 'Retry' }));
        await screen.findByRole('option', { name: 'acme/web' });
    });

    it('offers No repository above the list and names it when chosen', async () => {
        stubFetch(({ url }) => {
            if (url === '/api/repos') return page(['web'], null, 1);
        });
        const user = userEvent.setup();
        const onChange = vi.fn();
        const none = { value: NO_REPO_CHOICE, label: 'No repository' };
        const { rerender } = render(<RepoCombobox value="" none={none} onChange={onChange} />);

        await user.click(chip());
        await screen.findByRole('option', { name: 'acme/web' });
        expect(optionNames()[0]).toBe('No repository');
        await user.click(screen.getByRole('option', { name: 'No repository' }));
        expect(onChange).toHaveBeenCalledWith(NO_REPO_CHOICE);

        rerender(<RepoCombobox value={NO_REPO_CHOICE} none={none} onChange={onChange} />);
        expect(screen.getByRole('button', { name: 'Repository: No repository' })).toBeTruthy();
    });
});
