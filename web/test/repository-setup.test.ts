import { describe, expect, it } from 'vitest';
import * as setup from '../src/components/repository-setup.js';
import { repoKey } from '../src/components/repository-setup.js';

/** The repositories page's pure layer: the tracked list's count line and key, never selected or saved. */

describe('repoKey', () => {
    it('joins owner and name with a slash', () => {
        expect(repoKey({ owner: 'acme', name: 'web' })).toBe('acme/web');
    });
});

describe('repoCountText', () => {
    it('words the count line for a browse, a search and an unanswered read', () => {
        expect(setup.repoCountText({ shown: 100, total: 12431, matched: 12431, search: '' })).toBe(
            '100 of 12,431 shown'
        );
        expect(setup.repoCountText({ shown: 3, total: 12431, matched: 3, search: 'tool' })).toBe('3 match · 3 shown');
        expect(setup.repoCountText({ shown: 0, total: null, matched: null, search: '' })).toBeNull();
    });
});

describe('no selection or checkout rules', () => {
    it('exports nothing of the removed selection draft, ceiling, save guard or checkout cell', () => {
        for (const gone of [
            'toggleSelection',
            'selectionPayload',
            'selectionSaveState',
            'nextDraftAfterSeed',
            'absentSelection',
            'checkoutCell',
            'checkoutText',
            'counts',
            'MAX_SELECTED_REPOS',
            'matchesSearch',
            'orderByRecency',
        ]) {
            expect(setup, gone).not.toHaveProperty(gone);
        }
    });
});
