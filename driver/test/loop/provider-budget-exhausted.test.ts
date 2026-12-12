import { describe, expect, it } from 'vitest';
import { PROVIDER_BUDGET_MARKER } from '../../src/loop/loop-ledger.js';
import { drive, job, ok, stubBoard, stubRunner } from '../fixtures/loop-stubs.js';

/**
 * A run the provider refused for spend (docs/jobs.md), through the real loop against a fake board: the attempt is
 * handed back as an interruption carrying `providerBudgetExhausted`, never reported failed. Evidence is the bridge's
 * marker line or OpenCode's own final error line in the output tail, and only for a key that was one connection's.
 */
const MESSAGE = 'Budget has been exceeded! Max budget: 10.0';

async function run(outcome: ReturnType<typeof ok>, keyFromConnection = true) {
    const board = stubBoard([{ ...job(1), providerKeyFromConnection: keyFromConnection }]);
    await drive({ ...board, runner: stubRunner(async () => outcome) });
    return board.board;
}

describe('a run the provider refused for spend', () => {
    it('hands the attempt back with the budget flag from the marker line', async () => {
        const board = await run(ok({ exitCode: 1, output: `working\n${PROVIDER_BUDGET_MARKER} ${MESSAGE}\n` }));

        expect(board.interrupted).toEqual([
            {
                id: job(1).id,
                reason: 'Provider out of budget: the provider refused the run for spend',
                release: true,
                providerBudgetExhausted: { message: MESSAGE },
            },
        ]);
        expect(board.completed).toEqual([]);
    });

    it('reads the OpenCode error line', async () => {
        const board = await run(ok({ exitCode: 1, output: `working\nError: ${MESSAGE}\n` }));

        expect(board.interrupted).toMatchObject([{ providerBudgetExhausted: { message: MESSAGE } }]);
        expect(board.completed).toEqual([]);
    });

    it('wins over a close-time auth read', async () => {
        const board = await run(
            ok({
                exitCode: 1,
                providerAuthRefusal: { status: 403, message: 'Current cost: 403.5' },
                output: `${PROVIDER_BUDGET_MARKER} ${MESSAGE}`,
            })
        );

        expect(board.interrupted).toMatchObject([{ providerBudgetExhausted: { message: MESSAGE } }]);
        expect(board.interrupted[0]).not.toHaveProperty('providerKeyRejected');
    });

    it('is not vetoed by the API error the close-time read left in the summary', async () => {
        const board = await run(
            ok({
                exitCode: 1,
                summary: `API Error: 422 ${MESSAGE}`,
                output: `${PROVIDER_BUDGET_MARKER} ${MESSAGE}`,
            })
        );

        expect(board.interrupted).toMatchObject([{ providerBudgetExhausted: { message: MESSAGE } }]);
    });

    it('is no refusal for a stale or quoted line, a clean exit, or a key that was not a connection’s', async () => {
        const failing: [ReturnType<typeof ok>, boolean][] = [
            [ok({ exitCode: 1, output: `${PROVIDER_BUDGET_MARKER} ${MESSAGE}\n${'later output\n'.repeat(25)}` }), true],
            [ok({ exitCode: 1, output: `the tests said Error: ${MESSAGE}` }), true],
            [ok({ exitCode: 1, output: `${PROVIDER_BUDGET_MARKER} ${MESSAGE}` }), false],
        ];
        for (const [outcome, keyFromConnection] of failing) {
            const board = await run(outcome, keyFromConnection);

            expect(board.interrupted).toEqual([]);
            expect(board.completed).toHaveLength(1);
            expect(board.completed[0]).toMatchObject({ status: 'failed' });
        }
        const clean = await run(ok({ exitCode: 0, output: `${PROVIDER_BUDGET_MARKER} ${MESSAGE}` }));
        expect(clean.interrupted).toEqual([]);
    });
});
