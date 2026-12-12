import { describe, expect, it } from 'vitest';
import {
    mergeClaudeCloseRead,
    mergeOpencodeOutcome,
    parseClaudeCloseRead,
    parseOpencodeRunOutcome,
} from '../src/close-read.js';
import { modelUsageOf, totalCostUsd } from '../src/model-usage.js';
import type { RunOutcome } from '../src/runner.js';
import { readWindowStart } from '../src/close-read.js';

const OPUS = 'claude-opus-test';
const HAIKU = 'claude-haiku-test';

/** What the CLI's final `result` event carries, anonymized; the bridge keeps its per-model dollars. */
const RESULT_EVENT = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    total_cost_usd: 0.75,
    usage: { input_tokens: 30, output_tokens: 70, cache_read_input_tokens: 500, cache_creation_input_tokens: 200 },
    modelUsage: {
        [OPUS]: {
            inputTokens: 20,
            outputTokens: 50,
            cacheReadInputTokens: 400,
            cacheCreationInputTokens: 150,
            costUSD: 0.7,
        },
        [HAIKU]: {
            inputTokens: 10,
            outputTokens: 20,
            cacheReadInputTokens: 100,
            cacheCreationInputTokens: 50,
            costUSD: 0.05,
        },
    },
};

describe('the claude close-time usage on the outcome', () => {
    it('parses a real-shaped read, rides the outcome and prices the run from its models', () => {
        const read = parseClaudeCloseRead(
            JSON.stringify({
                turns: 2,
                summary: null,
                blocked: null,
                usage: [
                    { model: OPUS, input: 20, output: 50, cacheRead: 400, cacheCreation: 150, costUsd: 0.7 },
                    { model: HAIKU, input: 10, output: 20, cacheRead: 100, cacheCreation: 50, costUsd: 0.05 },
                ],
            })
        );
        const outcome = {} as RunOutcome;
        mergeClaudeCloseRead(outcome, read);
        expect(outcome.modelUsage).toHaveLength(2);
        expect(outcome.costUsd).toBeCloseTo(0.75);
        // The ledger's own per-model figures reconcile with the CLI result event's total.
        expect(totalCostUsd(modelUsageOf(read.modelUsage)!)).toBeCloseTo(RESULT_EVENT.total_cost_usd);
    });

    it('reports nothing as nothing: no usage list, no cost, never zero', () => {
        for (const line of ['{"turns":1,"usage":[]}', '{"turns":1,"usage":null}', '{"turns":1}', 'garbage']) {
            const outcome = {} as RunOutcome;
            mergeClaudeCloseRead(outcome, parseClaudeCloseRead(line));
            expect(outcome.modelUsage).toBeUndefined();
            expect(outcome.costUsd).toBeUndefined();
        }
    });

    it('keeps an unreported figure null and a measured zero zero; drops what is not a count', () => {
        expect(
            modelUsageOf([
                { model: OPUS, input: 0, output: null, cacheRead: -1, cacheCreation: 'x', costUsd: 0 },
                { input: 1 },
                null,
            ])
        ).toEqual([{ model: OPUS, input: 0, output: null, cacheRead: null, cacheCreation: null, costUsd: 0 }]);
        expect(
            totalCostUsd([{ model: OPUS, input: 1, output: 1, cacheRead: 0, cacheCreation: 0, costUsd: null }])
        ).toBeNull();
    });
});

describe('the opencode close-time usage on the outcome', () => {
    it('rides the outcome beside the cost, and an absent list stays absent', () => {
        const usage = [{ model: 'model-a', input: 5, output: 6, cacheRead: null, cacheCreation: 1, costUsd: 0.3 }];
        const outcome = {} as RunOutcome;
        mergeOpencodeOutcome(outcome, parseOpencodeRunOutcome(JSON.stringify({ id: 'ses_x', cost: 0.3, usage })), null);
        expect(outcome.modelUsage).toEqual(usage);
        expect(outcome.costUsd).toBe(0.3);

        const bare = {} as RunOutcome;
        mergeOpencodeOutcome(bare, parseOpencodeRunOutcome(JSON.stringify({ id: 'ses_x', usage: [] })), null);
        expect(bare.modelUsage).toBeUndefined();
    });
});

describe('the close-time read window', () => {
    const RUNNER = '2026-01-01T00:10:00.000Z';

    it('opens at the run’s first claim when the runner started later, so an adopted run keeps the lost runner’s usage', () => {
        expect(readWindowStart({ runStartedAt: '2026-01-01T00:00:00.000Z' }, RUNNER)).toBe('2026-01-01T00:00:00.000Z');
    });

    it('is the runner’s own start when the board sent none or a later one', () => {
        expect(readWindowStart({}, RUNNER)).toBe(RUNNER);
        expect(readWindowStart({ runStartedAt: '2026-01-01T00:30:00.000Z' }, RUNNER)).toBe(RUNNER);
    });
});
