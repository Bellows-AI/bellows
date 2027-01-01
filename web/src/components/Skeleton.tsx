import { useEffect, useState } from 'react';

const DRAWN_AFTER_MS = 300;

export type SkeletonShape = 'rows' | 'card';
/** Rows: `table` (default) or `list` row height. A card: its default, `form` (a full form or page), `page` (the composer's 60vh) or `inline` (the empty inline composer). */
export type SkeletonSize = 'table' | 'list' | 'form' | 'page' | 'inline';

/**
 * The one loading stand-in for a page or panel's first read: static blocks sized like the content
 * they replace, so nothing moves when it lands. The polite status carries the label for screen
 * readers; the blocks are hidden from them and add no tab stop. Errors and empty lists are a
 * `StateNote`, never this. The blocks keep their place from the start and are drawn only after
 * `DRAWN_AFTER_MS`: most reads land sooner, and a large block drawn for a moment reads as a flash.
 * A timer and no CSS delay, so nothing animates under reduced motion.
 */
export function Skeleton({
    shape,
    label,
    rows = 3,
    size = 'table',
}: {
    shape: SkeletonShape;
    label: string;
    rows?: number;
    size?: SkeletonSize;
}) {
    const [waiting, setWaiting] = useState(true);
    useEffect(() => {
        const timer = window.setTimeout(() => setWaiting(false), DRAWN_AFTER_MS);
        return () => window.clearTimeout(timer);
    }, []);
    return (
        <div className="skeleton" role="status">
            <span className="visually-hidden">{label}</span>
            <div aria-hidden="true" className={waiting ? 'skeleton-waiting' : undefined}>
                {shape === 'card' ? (
                    <div
                        className={
                            size === 'form' || size === 'page' || size === 'inline'
                                ? `skeleton-card skeleton-card-${size}`
                                : 'skeleton-card'
                        }
                    />
                ) : (
                    [...new Array(rows).keys()].map((row) => (
                        <div
                            key={`row-${row}`}
                            className={size === 'list' ? 'skeleton-row skeleton-row-list' : 'skeleton-row'}
                        />
                    ))
                )}
            </div>
        </div>
    );
}
