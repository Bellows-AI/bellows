import { describe, expect, it } from 'vitest';
import type { BoardJob, HeartbeatVerdict } from '../src/board/board.js';
import type { RunOutcome } from '../src/runner.js';
import { createLoop } from '../src/loop/loop.js';
import { config, job, sleep, stubBoard, stubRunner } from './fixtures/loop-stubs.js';

/**
 * The board's lease runs from when it committed the claim, so the driver's first lease clock starts from when the
 * claim request was sent: a slow answer must not push the driver's lapse past the board's expiry.
 */
const LEASE_SECONDS = 1;
const LEASE_MS = LEASE_SECONDS * 1_000;
const CLAIM_LATENCY_MS = 400;
const SLACK_MS = 50;
const never = <T>() => new Promise<T>(() => {});

describe('the first lease clock under a slow claim answer', () => {
    it('lapses by the board expiry', async () => {
        const { board, attach } = stubBoard([job(1)]);
        const claim = board.claim.bind(board);
        let boardExpiry = 0;
        board.claim = async (...args: Parameters<typeof claim>) => {
            const granted = await claim(...args);
            if (granted) {
                // The board commits the claim (lease_expires_at = now() + lease) and the answer is slow to land.
                boardExpiry = Date.now() + LEASE_MS;
                await new Promise((resolve) => setTimeout(resolve, CLAIM_LATENCY_MS));
            }
            return granted as BoardJob | null;
        };
        board.heartbeat = () => never<HeartbeatVerdict>();
        let lapsedAt = 0;
        const loop = createLoop({
            board,
            runner: stubRunner(() => never<RunOutcome>()),
            config: { ...config(), leaseSeconds: LEASE_SECONDS },
            sleep,
            log: (line) => {
                if (line.includes('lease lapsed, board unreachable') && lapsedAt === 0) lapsedAt = Date.now();
            },
        });
        attach(loop);
        await loop.start();

        expect(lapsedAt).toBeGreaterThan(0);
        expect(lapsedAt - boardExpiry).toBeLessThanOrEqual(SLACK_MS);
    });
});
