import { describe, expect, it } from 'vitest';
import { commitDate } from '../src/format.js';

describe('formatting', () => {
    it('renders an absent or unparseable commit date as an em dash', () => {
        expect(commitDate(null)).toBe('—');
        expect(commitDate('not a date')).toBe('—');
        expect(commitDate('2026-08-20T09:00:00.000Z')).toBe('2026-08-20');
    });
});
