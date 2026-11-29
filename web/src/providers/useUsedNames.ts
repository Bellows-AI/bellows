import { useEffect, useState } from 'react';
import { type ExecutorNames, readExecutorNames } from '../api/executorNames.js';

/** How long the text rests before the names are read again. */
export const NAMES_DEBOUNCE_MS = 300;

export type NamesRead =
    | { state: 'idle' }
    | { state: 'loading' }
    | { state: 'error'; error: string }
    | ({ state: 'ready' } & ExecutorNames);

/**
 * The names the configuration references and where each resolves, read after the text rests. A change or unmount
 * aborts the read in flight, so a stale answer never lands; a failed one is an error with `retry`, never an empty
 * answer, and it replaces any earlier answer. A null config (invalid JSON) reads nothing.
 */
export function useUsedNames(
    scope: 'personal' | 'org',
    config: Record<string, unknown> | null
): { read: NamesRead; retry: () => void } {
    const [read, setRead] = useState<NamesRead>({ state: 'idle' });
    const [attempt, setAttempt] = useState(0);
    const key = config === null ? null : JSON.stringify(config);
    useEffect(() => {
        if (key === null) {
            setRead({ state: 'idle' });
            return;
        }
        const controller = new AbortController();
        setRead((prior) => (prior.state === 'ready' ? prior : { state: 'loading' }));
        const timer = setTimeout(() => {
            void readExecutorNames(scope, JSON.parse(key) as Record<string, unknown>, controller.signal).then(
                (result) => {
                    if (controller.signal.aborted) return;
                    setRead(result.ok ? { state: 'ready', ...result.value } : { state: 'error', error: result.error });
                }
            );
        }, NAMES_DEBOUNCE_MS);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [scope, key, attempt]);
    return { read, retry: () => setAttempt((count) => count + 1) };
}
