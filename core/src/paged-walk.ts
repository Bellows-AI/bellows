/** One validated page of a paged read: its rows, where the next page starts (null on the last) and what it reported. */
export interface WalkPage<T, P> {
    items: T[];
    next: P | null;
    total?: number;
    error?: string | null;
}

/** Why a walk was refused: a malformed page, a repeated position or a walk that outran its own total. */
export type PagedWalkFault = 'malformed' | 'repeated' | 'past-total';

export class PagedWalkError extends Error {
    constructor(
        message: string,
        readonly fault: PagedWalkFault
    ) {
        super(message);
        this.name = 'PagedWalkError';
    }
}

/** The page bound of a walk whose pages carry no total to derive one from. */
export const MAX_WALK_PAGES = 1000;

const malformed = (why: string) => new PagedWalkError(`malformed page: ${why}`, 'malformed');

function checkPage<T, P>(page: WalkPage<T, P>, hasNext: boolean): void {
    if (!Array.isArray(page.items)) throw malformed('no item list');
    if (page.total !== undefined && !(Number.isSafeInteger(page.total) && page.total >= 0)) {
        throw malformed('total is not a count');
    }
    if ('error' in page && page.error !== null && typeof page.error !== 'string') {
        throw malformed('error is neither null nor a string');
    }
    // A non-final page with no rows never advances the count the bound divides by.
    if (hasNext && page.items.length === 0) throw malformed('a page with a next position has no items');
}

/**
 * Every page validated; a malformed page is an error, never the end of the walk. `read(null)` asks for the
 * first page, `read(at)` for the page `next` named. The walk is bounded by the largest total seen (or
 * MAX_WALK_PAGES when no page reports one), so a stream of fresh positions cannot run forever.
 */
export async function walkPages<T, P>(
    read: (at: P | null) => Promise<unknown>,
    parse: (raw: unknown) => WalkPage<T, P>,
    key: (at: P) => string
): Promise<{ items: T[]; total?: number; error: string | null }> {
    const items: T[] = [];
    const seen = new Set<string>();
    let total: number | undefined;
    let error: string | null = null;
    let firstLength = 0;
    let at: P | null = null;
    for (let pages = 0; ; pages += 1) {
        if (at !== null) {
            const id = key(at);
            if (seen.has(id)) throw new PagedWalkError('a page position repeated', 'repeated');
            const bound =
                total === undefined || firstLength === 0 ? MAX_WALK_PAGES : Math.ceil(total / firstLength) + 1;
            if (pages > bound) throw new PagedWalkError('pages kept coming past the reported total', 'past-total');
            seen.add(id);
        }
        const page: WalkPage<T, P> = parse(await read(at));
        checkPage(page, page.next !== null);
        if (pages === 0) firstLength = page.items.length;
        for (const item of page.items) items.push(item);
        if (page.total !== undefined) total = Math.max(total ?? 0, page.total);
        error ??= page.error ?? null;
        if (page.next === null) return total === undefined ? { items, error } : { items, total, error };
        at = page.next;
    }
}
