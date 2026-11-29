import { describe, expect, it } from 'vitest';
import { PROVIDER_AUTH_MARKER } from '../../src/loop/loop-ledger.js';
import { drive, job, ok, stubBoard, stubRunner } from '../fixtures/loop-stubs.js';

/**
 * A run the provider refused the key of (docs/jobs.md), through the real loop against a fake board: the attempt is
 * handed back as an interruption carrying `providerKeyRejected`, never reported failed, whichever path carried the
 * evidence (the close-time session read, or the marker line in the output tail). Without an explicit 401/403 the run
 * ends as before.
 */
const refused = { status: 401, message: 'invalid x-api-key' };

async function run(outcome: ReturnType<typeof ok>, keyFromConnection = true) {
    const board = stubBoard([{ ...job(1), providerKeyFromConnection: keyFromConnection }]);
    await drive({ ...board, runner: stubRunner(async () => outcome) });
    return board.board;
}

describe('a run whose key the provider refused', () => {
    it('hands the attempt back with the key flag when the close-time read found the refusal', async () => {
        const board = await run(ok({ exitCode: 1, providerAuthRefusal: refused }));

        expect(board.interrupted).toEqual([
            {
                id: job(1).id,
                reason: expect.stringContaining('Provider key rejected'),
                release: true,
                providerKeyRejected: { message: 'invalid x-api-key' },
            },
        ]);
        expect(board.completed).toEqual([]);
    });

    it('hands it back from the marker line when there is no close-time read', async () => {
        const board = await run(
            ok({ exitCode: 1, output: `working\n${PROVIDER_AUTH_MARKER} 403 forbidden for this key\n` })
        );

        expect(board.interrupted).toMatchObject([{ providerKeyRejected: { message: 'forbidden for this key' } }]);
        expect(board.completed).toEqual([]);
    });

    it('is no refusal without an explicit 401/403: a failing run ends as a failure', async () => {
        for (const output of [
            'API Error: 529 overloaded',
            `${PROVIDER_AUTH_MARKER} 500 internal`,
            `${PROVIDER_AUTH_MARKER} garbage`,
            `${PROVIDER_AUTH_MARKER} 401 stale\n${'later output\n'.repeat(25)}`,
        ]) {
            const board = await run(ok({ exitCode: 1, output }));

            expect(board.interrupted).toEqual([]);
            expect(board.completed).toHaveLength(1);
            expect(board.completed[0]).toMatchObject({ status: 'failed' });
        }
    });

    it('lets a close-time read that found none settle it, whatever the output tail says', async () => {
        const board = await run(ok({ exitCode: 1, output: `${PROVIDER_AUTH_MARKER} 401 x`, summary: 'did the work' }));

        expect(board.interrupted).toEqual([]);
    });

    it('ends as an ordinary failure when the board says the key was not one connection’s', async () => {
        const board = await run(ok({ exitCode: 1, providerAuthRefusal: refused }), false);

        expect(board.interrupted).toEqual([]);
        expect(board.completed).toHaveLength(1);
        expect(board.completed[0]).toMatchObject({ status: 'failed' });
    });

    it('never marks a run that did not start: it stays a refused start', async () => {
        const board = await run(ok({ exitCode: null, started: false, output: 'boom', providerAuthRefusal: refused }));

        expect(board.interrupted).toMatchObject([{ refused: true }]);
        expect(board.interrupted[0]).not.toHaveProperty('providerKeyRejected');
    });
});
