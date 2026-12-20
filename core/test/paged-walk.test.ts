import { describe, expect, it } from 'vitest';
import { MAX_WALK_PAGES, PagedWalkError, type WalkPage, walkPages } from '../src/paged-walk.js';

type Raw = { items?: number[] | null; next?: string | null; total?: number; error?: string | null };

const parse = (raw: unknown): WalkPage<number, string> => raw as WalkPage<number, string>;

/** A walk over canned pages keyed by position ('' is the first). */
const walk = (pages: Record<string, Raw>) =>
    walkPages(
        async (at) => pages[at ?? ''],
        parse,
        (at) => at
    );

describe('walkPages', () => {
    it('a null list is an error, not an empty walk', async () => {
        await expect(walk({ '': { items: null, next: null } })).rejects.toBeInstanceOf(PagedWalkError);
        await expect(walk({ '': { next: null } })).rejects.toMatchObject({ fault: 'malformed' });
    });

    it('a repeated cursor is an error, not the end', async () => {
        await expect(
            walk({ '': { items: [1], next: 'a' }, a: { items: [2], next: 'a' } })
        ).rejects.toMatchObject({ fault: 'repeated' });
    });

    it('empty error meta is an error', async () => {
        await expect(walk({ '': { items: [1], next: null, error: undefined } })).rejects.toMatchObject({
            fault: 'malformed',
        });
        await expect(walk({ '': { items: [1], next: null, error: 5 as unknown as string } })).rejects.toBeInstanceOf(
            PagedWalkError
        );
    });

    it('a non-finite total is an error', async () => {
        for (const total of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
            await expect(walk({ '': { items: [1], next: null, total } })).rejects.toMatchObject({
                fault: 'malformed',
            });
        }
    });

    it('a non-final page with no items is an error', async () => {
        await expect(walk({ '': { items: [], next: 'a' } })).rejects.toMatchObject({ fault: 'malformed' });
    });

    it('pages past the reported total are an error', async () => {
        const fresh = async (at: string | null) => ({ items: [1], next: `${at ?? ''}x`, total: 2 });
        await expect(
            walkPages(
                fresh,
                parse,
                (at) => at
            )
        ).rejects.toMatchObject({ fault: 'past-total' });
    });

    it('pages with no total stop at the hard ceiling', async () => {
        let n = 0;
        const endless = async () => ({ items: [1], next: `p${n++}` });
        await expect(
            walkPages(
                endless,
                parse,
                (at) => at
            )
        ).rejects.toMatchObject({ fault: 'past-total' });
        expect(n).toBeLessThanOrEqual(MAX_WALK_PAGES + 1);
    });

    it('a well-formed two-page walk returns every item', async () => {
        const result = await walk({
            '': { items: [1, 2], next: 'a', total: 3, error: null },
            a: { items: [3], next: null, total: 3, error: 'partial' },
        });
        expect(result).toEqual({ items: [1, 2, 3], total: 3, error: 'partial' });
    });
});
