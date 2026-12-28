import { describe, expect, it } from 'vitest';
import { nextReadDelayMs, OBSERVE_INTERVAL_MS, sameRepo } from '../src/pr-observation.js';

describe('nextReadDelayMs', () => {
    it('follows an active PR every 60 seconds', () => {
        expect(OBSERVE_INTERVAL_MS).toBe(60_000);
    });

    it('backs off exponentially from 60 seconds and caps at 15 minutes', () => {
        const delay = (failures: number) => nextReadDelayMs(failures, null);
        expect([1, 2, 3, 4, 5].map(delay)).toEqual([60_000, 120_000, 240_000, 480_000, 900_000]);
        expect(delay(50)).toBe(900_000);
    });

    it('never looks sooner than Retry-After, even past the cap', () => {
        expect(nextReadDelayMs(1, 300_000)).toBe(300_000);
        expect(nextReadDelayMs(1, 3_600_000)).toBe(3_600_000);
        expect(nextReadDelayMs(3, 1000)).toBe(240_000);
    });
});

describe('sameRepo', () => {
    it('compares owner/name case-insensitively', () => {
        expect(sameRepo('Acme/Web', 'acme/web')).toBe(true);
        expect(sameRepo('acme/web', 'acme/api')).toBe(false);
    });
});
