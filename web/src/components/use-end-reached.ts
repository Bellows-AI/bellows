import { useCallback, useEffect, useRef } from 'react';

/**
 * A ref for the sentinel at the end of a list: `onEnd` runs when it scrolls into view while `enabled`.
 * A change of `enabled` re-observes, so a sentinel still in view after a page lands asks again.
 * Where IntersectionObserver does not exist (jsdom), nothing observes.
 */
export function useEndReached(onEnd: () => void, enabled: boolean): (node: Element | null) => void {
    const latest = useRef(onEnd);
    latest.current = onEnd;
    const observer = useRef<IntersectionObserver | null>(null);
    useEffect(() => () => observer.current?.disconnect(), []);
    return useCallback(
        (node: Element | null) => {
            observer.current?.disconnect();
            observer.current = null;
            if (node === null || !enabled || typeof IntersectionObserver === 'undefined') return;
            const io = new IntersectionObserver(
                (entries) => {
                    if (entries.some((entry) => entry.isIntersecting)) latest.current();
                },
                { root: null, rootMargin: '80px' }
            );
            io.observe(node);
            observer.current = io;
        },
        [enabled]
    );
}
