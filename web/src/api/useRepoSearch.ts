import { useCallback, useEffect, useRef, useState } from 'react';
import { request } from './request.js';
import { useDebounced } from './useBranches.js';
import type { InstallationRepo, ReposPayload } from './useRepos.js';

/** The pause after the last keystroke before the search goes out. */
export const REPO_SEARCH_DEBOUNCE_MS = 250;

export type RepoSearchStatus = 'loading' | 'ready' | 'error';

export interface UseRepoSearch {
    status: RepoSearchStatus;
    repos: InstallationRepo[];
    /** Every tracked repository; null until a page answered. */
    total: number | null;
    /** The repositories the search matched; null until a page answered. */
    matched: number | null;
    hasMore: boolean;
    loadingMore: boolean;
    /** Why the last read failed; the rows shown (if any) are what loaded before it. */
    error: string | null;
    loadMore: () => void;
    /** Reads again what failed: the next page if that failed, else the first. */
    retry: () => void;
}

type RepoPage = Pick<ReposPayload, 'repos' | 'cursor' | 'total' | 'matched'>;

interface Held extends RepoPage {
    key: string;
    status: RepoSearchStatus;
    loadingMore: boolean;
    error: string | null;
    moreFailed: boolean;
}

const fresh = (key: string): Held => ({
    key,
    status: 'loading',
    repos: [],
    cursor: null,
    total: 0,
    matched: 0,
    loadingMore: false,
    error: null,
    moreFailed: false,
});

const nameOf = (repo: { owner: string; name: string }): string => `${repo.owner}/${repo.name}`;

type RepoAnswer = RepoPage & Pick<ReposPayload, 'meta'>;

const isPage = (body: unknown): body is RepoAnswer => {
    const page = body as Partial<RepoAnswer> | null;
    return (
        Array.isArray(page?.repos) &&
        typeof page?.total === 'number' &&
        typeof page?.matched === 'number' &&
        (page?.cursor === null || typeof page?.cursor === 'string')
    );
};

/** One page. A non-OK answer or a body without the totals is a thrown message, never an empty list. */
async function readPage(query: string, cursor: string | null, signal: AbortSignal): Promise<RepoPage> {
    const params = new URLSearchParams();
    if (query !== '') params.set('q', query);
    if (cursor !== null) params.set('cursor', cursor);
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    const result = await request<RepoAnswer>(`/api/repos${suffix}`, {
        signal,
        verb: 'Could not list repositories',
        guard: isPage,
        malformed: 'Could not list repositories (unexpected answer)',
    });
    if (!result.ok) throw new Error(result.error);
    const { repos, cursor: next, total, matched, meta } = result.value;
    // An empty answer that names a failure is an unreachable GitHub, never "no repositories".
    if (repos.length === 0 && typeof meta?.error === 'string') throw new Error(meta.error);
    return { repos, cursor: next, total, matched };
}

/**
 * The tracked repositories for a picker: board-side search on the debounced, trimmed `query`, paged by
 * cursor. Reads only while `enabled`. A new query starts over and aborts the read in flight; an answer
 * for an older query is dropped. A failure is an `error`, never an empty list.
 */
export function useRepoSearch(query: string, enabled: boolean): UseRepoSearch {
    const settled = useDebounced(query.trim(), REPO_SEARCH_DEBOUNCE_MS);
    const [held, setHeld] = useState<Held>(() => fresh(settled));
    const [attempt, setAttempt] = useState(0);
    // The next-page read in flight. A ref, not state: two calls before a re-render must see one flight.
    const flight = useRef<AbortController | null>(null);
    const current = useRef(settled);
    current.current = settled;

    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        setHeld(fresh(settled));
        readPage(settled, null, controller.signal).then(
            (page) => {
                if (!controller.signal.aborted) setHeld({ ...fresh(settled), ...page, status: 'ready' });
            },
            (e: unknown) => {
                if (!controller.signal.aborted)
                    setHeld({ ...fresh(settled), status: 'error', error: (e as Error).message });
            }
        );
        return () => {
            controller.abort();
            flight.current?.abort();
            flight.current = null;
        };
    }, [enabled, settled, attempt]);

    const loadMore = useCallback(() => {
        if (flight.current !== null) return;
        const { cursor, loadingMore, status, key } = held;
        if (!enabled || status !== 'ready' || cursor === null || loadingMore || key !== current.current) return;
        const controller = new AbortController();
        flight.current = controller;
        setHeld((h) => (h.key === key ? { ...h, loadingMore: true, error: null, moreFailed: false } : h));
        readPage(key, cursor, controller.signal).then(
            (page) => {
                if (flight.current === controller) flight.current = null;
                if (controller.signal.aborted || current.current !== key) return;
                setHeld((h) => {
                    if (h.key !== key) return h;
                    // The listing can refresh between pages and shift rows: dedupe on append.
                    const seen = new Set(h.repos.map(nameOf));
                    const added = page.repos.filter((repo) => !seen.has(nameOf(repo)));
                    return { ...h, ...page, repos: [...h.repos, ...added], loadingMore: false };
                });
            },
            (e: unknown) => {
                if (flight.current === controller) flight.current = null;
                if (controller.signal.aborted || current.current !== key) return;
                setHeld((h) =>
                    h.key !== key ? h : { ...h, loadingMore: false, error: (e as Error).message, moreFailed: true }
                );
            }
        );
    }, [held, enabled]);

    const retry = useCallback(() => {
        if (held.moreFailed) loadMore();
        else setAttempt((n) => n + 1);
    }, [held.moreFailed, loadMore]);

    const view = held.key === settled ? held : fresh(settled);
    const answered = view.status === 'ready' || view.repos.length > 0;
    return {
        status: view.status,
        repos: view.repos,
        total: answered ? view.total : null,
        matched: answered ? view.matched : null,
        hasMore: view.cursor !== null,
        loadingMore: view.loadingMore,
        error: view.error,
        loadMore,
        retry,
    };
}
