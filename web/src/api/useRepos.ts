import { useCallback, useEffect, useState } from 'react';
import { request } from './request.js';

export interface InstallationRepo {
    owner: string;
    name: string;
    private: boolean;
    defaultBranch: string | null;
    pushedAt: string | null;
}

export interface ReposPayload {
    repos: InstallationRepo[];
    /** The next page's position; null on the last page. */
    cursor: string | null;
    /** Every tracked repository, whatever the search. */
    total: number;
    /** The tracked repositories the search matched. */
    matched: number;
    installation: { id: string; account: string | null; repositorySelection: 'all' | 'selected' | null } | null;
    meta: {
        fetchedAt: string | null;
        /** Named, so the picker can say "GitHub is unreachable" rather than "no repositories". */
        error: string | null;
    };
}

export interface UseRepos {
    data: ReposPayload | null;
    loading: boolean;
    error: string | null;
    /** Reads the list again, e.g. from a Retry button. */
    refresh: () => void;
}

export type TrackedRepos =
    | { repos: null; total: null; error: string | null }
    | { repos: { owner: string; name: string }[]; total: number; error: null };

/** What a page lists as tracked: the confirmed first page and the whole count, or unknown with the reason. */
export function trackedRepos(read: Pick<UseRepos, 'data' | 'error'>): TrackedRepos {
    if (read.data === null) return { repos: null, total: null, error: read.error };
    if (read.data.repos.length === 0 && read.data.meta.error !== null) {
        return { repos: null, total: null, error: read.data.meta.error };
    }
    return { repos: read.data.repos.map(({ owner, name }) => ({ owner, name })), total: read.data.total, error: null };
}

/**
 * The first page of the installation's repositories and the whole count, fetched once.
 *
 * No polling, unlike `useWorkspace`: the answer changes when a human installs the App on another
 * repository, which is not something worth asking about every two seconds while somebody stares at
 * a list. `enabled` keeps the request from firing until the dialog is actually open.
 */
export function useRepos(enabled: boolean): UseRepos {
    const [data, setData] = useState<ReposPayload | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(enabled);
    const [attempt, setAttempt] = useState(0);
    const refresh = useCallback(() => setAttempt((n) => n + 1), []);

    const load = useCallback(async (signal: AbortSignal) => {
        setLoading(true);
        const result = await request<ReposPayload>('/api/repos', { signal });
        // An unmounted or superseded read leaves state alone: the effect that replaced it owns it.
        if (result.aborted) return;
        // A 401 went to the gate, which swaps the tree: nothing to render for it.
        if (!result.ok) {
            if (!result.unauthenticated) setError(result.error);
        } else {
            setData(result.value);
            setError(null);
        }
        setLoading(false);
    }, []);

    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        void load(controller.signal);
        return () => controller.abort();
    }, [enabled, load, attempt]);

    return { data, loading, error, refresh };
}
