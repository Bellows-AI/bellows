import { describe, expect, it } from 'vitest';
import { reduceUsage } from '../src/usage-reduce.js';
import { ALL, at, delta, ev, world } from './usage-fixtures.js';

const POINTS = 20_000;
const BOUND_MS = 1000;

describe('usage reducer at scale', () => {
    it('reduces 20,000 points of one session, run and day in linear time', () => {
        const input = world({
            board: [ev({ endedAt: at(1000) })],
            contributions: Array.from({ length: POINTS }, (_, i) => delta(i % 800, 1)),
        });
        const started = performance.now();
        const report = reduceUsage(input, ALL);
        const elapsed = performance.now() - started;
        expect(report.eligible.tokens.output).toBe(POINTS);
        expect(report.series).toHaveLength(1);
        expect(report.series[0]?.usage.tokens.output).toBe(POINTS);
        expect(report.tasks[0]?.runs[0]?.usage.tokens.output).toBe(POINTS);
        expect(elapsed).toBeLessThan(BOUND_MS);
    }, 30_000);
});
