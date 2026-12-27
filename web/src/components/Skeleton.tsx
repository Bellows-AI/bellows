export type SkeletonShape = 'rows' | 'card';
export type SkeletonSize = 'table' | 'list';

/**
 * The one loading stand-in for a page or panel's first read: static blocks sized like the content
 * they replace, so nothing moves when it lands. The polite status carries the label for screen
 * readers; the blocks are hidden from them and add no tab stop. Errors and empty lists are a
 * `StateNote`, never this.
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
    return (
        <div className="skeleton" role="status">
            <span className="visually-hidden">{label}</span>
            <div aria-hidden="true">
                {shape === 'card' ? (
                    <div className="skeleton-card" />
                ) : (
                    [...new Array(rows).keys()].map((row) => (
                        <div key={`row-${row}`} className={`skeleton-row ${size}`} />
                    ))
                )}
            </div>
        </div>
    );
}
