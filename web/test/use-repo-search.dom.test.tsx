import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useRepoSearch } from '../src/api/useRepoSearch.js';
import { stubFetch } from './dom.js';

/** The paged repository read over a stubbed board: cursor paging, board-side search, no empty-on-failure. */

const page = (names: string[], cursor: string | null, total: number, matched = total) => ({
    repos: names.map((n) => ({ owner: 'acme', name: n, private: false, defaultBranch: 'main', pushedAt: null })),
    cursor,
    total,
    matched,
    installation: null,
    meta: { fetchedAt: null, error: null },
});

const names = (repos: { owner: string; name: string }[]) => repos.map((r) => `${r.owner}/${r.name}`);

describe('useRepoSearch', () => {
    it('reads the first page, then appends the next one without duplicates', async () => {
        stubFetch(({ url }) => {
            if (url === '/api/repos') return page(['a', 'b'], 'c1', 3);
            if (url === '/api/repos?cursor=c1') return page(['b', 'c'], null, 3);
        });
        const { result } = renderHook(() => useRepoSearch('', true));

        await waitFor(() => expect(result.current.status).toBe('ready'));
        expect(names(result.current.repos)).toEqual(['acme/a', 'acme/b']);
        expect(result.current.hasMore).toBe(true);
        expect(result.current.total).toBe(3);

        act(() => result.current.loadMore());
        await waitFor(() => expect(result.current.repos).toHaveLength(3));
        expect(names(result.current.repos)).toEqual(['acme/a', 'acme/b', 'acme/c']);
        expect(result.current.hasMore).toBe(false);
    });

    it('sends the search to the board as q', async () => {
        const calls = stubFetch(({ url }) => {
            if (url === '/api/repos') return page(['a', 'web'], null, 2);
            if (url === '/api/repos?q=web') return page(['web'], null, 2, 1);
        });
        const { result, rerender } = renderHook(({ q }) => useRepoSearch(q, true), { initialProps: { q: '' } });
        await waitFor(() => expect(result.current.repos).toHaveLength(2));

        rerender({ q: 'web' });
        await waitFor(() => expect(calls.some((c) => c.url === '/api/repos?q=web')).toBe(true));
        await waitFor(() => expect(names(result.current.repos)).toEqual(['acme/web']));
        expect(result.current.matched).toBe(1);
    });

    it('reads an answer without totals as an error, never an empty list', async () => {
        stubFetch(({ url }) => (url === '/api/repos' ? { repos: [] } : undefined));
        const { result } = renderHook(() => useRepoSearch('', true));

        await waitFor(() => expect(result.current.status).toBe('error'));
        expect(result.current.error).toBe('Could not list repositories (unexpected answer)');
    });

    it('reads an empty answer naming a failure as that error', async () => {
        stubFetch(({ url }) =>
            url === '/api/repos'
                ? {
                      repos: [],
                      cursor: null,
                      total: 0,
                      matched: 0,
                      installation: null,
                      meta: { fetchedAt: null, error: 'GitHub is unreachable' },
                  }
                : undefined
        );
        const { result } = renderHook(() => useRepoSearch('', true));

        await waitFor(() => expect(result.current.status).toBe('error'));
        expect(result.current.error).toBe('GitHub is unreachable');
    });

    it('never reads the next page while disabled', async () => {
        const calls = stubFetch(({ url }) => (url === '/api/repos' ? page(['a'], 'c1', 2) : undefined));
        const { result, rerender } = renderHook(({ on }) => useRepoSearch('', on), { initialProps: { on: true } });
        await waitFor(() => expect(result.current.status).toBe('ready'));

        rerender({ on: false });
        act(() => result.current.loadMore());

        expect(calls.some((c) => c.url === '/api/repos?cursor=c1')).toBe(false);
    });

    it('sends ONE request for overlapping loadMore calls and appends the page once', async () => {
        let release: (reply: unknown) => void = () => undefined;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        const calls = stubFetch(({ url }) => {
            if (url === '/api/repos') return page(['a', 'b'], 'c1', 4);
            if (url === '/api/repos?cursor=c1') return held;
        });
        const { result } = renderHook(() => useRepoSearch('', true));
        await waitFor(() => expect(result.current.status).toBe('ready'));

        act(() => {
            result.current.loadMore();
            result.current.loadMore();
        });
        expect(calls.filter((c) => c.url === '/api/repos?cursor=c1')).toHaveLength(1);

        await act(async () => release(page(['b', 'c'], null, 4)));
        await waitFor(() => expect(result.current.repos).toHaveLength(3));
        expect(names(result.current.repos)).toEqual(['acme/a', 'acme/b', 'acme/c']);
        expect(calls.filter((c) => c.url === '/api/repos?cursor=c1')).toHaveLength(1);
    });

    it('appends nothing when it is disabled mid-flight', async () => {
        let release: (reply: unknown) => void = () => undefined;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        stubFetch(({ url }) => {
            if (url === '/api/repos') return page(['a'], 'c1', 2);
            if (url === '/api/repos?cursor=c1') return held;
        });
        const { result, rerender } = renderHook(({ on }) => useRepoSearch('', on), { initialProps: { on: true } });
        await waitFor(() => expect(result.current.status).toBe('ready'));
        act(() => result.current.loadMore());

        rerender({ on: false });
        await act(async () => release(page(['b'], null, 2)));

        expect(names(result.current.repos)).toEqual(['acme/a']);
    });

    it('appends nothing from the old query when the query changes mid-flight', async () => {
        let release: (reply: unknown) => void = () => undefined;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        stubFetch(({ url }) => {
            if (url === '/api/repos') return page(['a'], 'c1', 3);
            if (url === '/api/repos?cursor=c1') return held;
            if (url === '/api/repos?q=web') return page(['web'], null, 3, 1);
        });
        const { result, rerender } = renderHook(({ q }) => useRepoSearch(q, true), { initialProps: { q: '' } });
        await waitFor(() => expect(result.current.status).toBe('ready'));
        act(() => result.current.loadMore());

        rerender({ q: 'web' });
        await waitFor(() => expect(names(result.current.repos)).toEqual(['acme/web']));
        await act(async () => release(page(['stale'], null, 3)));

        expect(names(result.current.repos)).toEqual(['acme/web']);
    });
});
