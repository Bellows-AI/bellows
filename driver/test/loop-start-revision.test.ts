import { describe, expect, it } from 'vitest';
import { drive, job, ok, stubBoard, stubRunner } from './fixtures/loop-stubs.js';

/** The loop writes the start commit the sync reported before the agent runs, and a refused write never stops the run. */
const HEAD = 'a1'.repeat(20);
const BASE = 'b2'.repeat(20);

describe('the start commit the sync reports', () => {
    it('records the sync’s start commit and base before the agent runs', async () => {
        const claimed = job(1);
        const board = stubBoard([claimed]);
        let writtenWhenRunStarted = -1;
        const runner = stubRunner(
            async () => {
                writtenWhenRunStarted = board.board.startRevisionsWritten.length;
                return ok();
            },
            { sync: { ok: true, reason: null, fingerprint: 'h:before', head: HEAD, base: BASE } }
        );

        await drive({ ...board, runner });

        expect(board.board.startRevisionsWritten).toEqual([
            { id: claimed.id, leaseToken: claimed.leaseToken, head: HEAD, base: BASE },
        ]);
        expect(writtenWhenRunStarted).toBe(1);
    });

    it('writes nothing when the sync reports no start commit', async () => {
        const board = stubBoard([job(1)]);
        const runner = stubRunner(async () => ok(), {
            sync: { ok: true, reason: null, fingerprint: 'h:before' },
        });

        await drive({ ...board, runner });

        expect(board.board.startRevisionsWritten).toEqual([]);
    });

    it('runs the agent when the board refuses the start-commit write', async () => {
        const board = stubBoard([job(1)], { startRevisionWrite: 'rejected' });
        let ran = false;
        const runner = stubRunner(
            async () => {
                ran = true;
                return ok();
            },
            { sync: { ok: true, reason: null, fingerprint: 'h:before', head: HEAD, base: BASE } }
        );

        await drive({ ...board, runner });

        expect(ran).toBe(true);
        expect(board.board.completed).toHaveLength(1);
    });
});
