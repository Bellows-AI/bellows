import { useEffect, useRef, useState } from 'react';
import { type ExecutorNames, readExecutorNames } from '../api/executorNames.js';

/** How long the text rests before the names are read again. */
export const NAMES_DEBOUNCE_MS = 300;

export type NamesRead =
    | { state: 'idle' }
    | { state: 'loading' }
    | { state: 'error'; error: string }
    | ({ state: 'ready' } & ExecutorNames);

/**
 * The names the configuration references and where each resolves, read after the text rests. A read that is not the
 * latest is dropped by sequence; a failed one is an error, never an empty answer. A null config (invalid JSON) reads nothing.
 */
export function useUsedNames(scope: 'personal' | 'org', config: Record<string, unknown> | null): NamesRead {
    const [read, setRead] = useState<NamesRead>({ state: 'idle' });
    const sequence = useRef(0);
    const key = config === null ? null : JSON.stringify(config);
    useEffect(() => {
        const mine = ++sequence.current;
        if (key === null) {
            setRead({ state: 'idle' });
            return;
        }
        setRead((prior) => (prior.state === 'ready' ? prior : { state: 'loading' }));
        const timer = setTimeout(() => {
            void readExecutorNames(scope, JSON.parse(key) as Record<string, unknown>).then((result) => {
                if (mine !== sequence.current) return;
                setRead(result.ok ? { state: 'ready', ...result.value } : { state: 'error', error: result.error });
            });
        }, NAMES_DEBOUNCE_MS);
        return () => clearTimeout(timer);
    }, [scope, key]);
    return read;
}
