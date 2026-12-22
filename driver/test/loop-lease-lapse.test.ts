import { describe, expect, it } from 'vitest';
import type { HeartbeatVerdict } from '../src/board/board.js';
import type { RunOutcome } from '../src/runner.js';
import { createLoop } from '../src/loop/loop.js';
import { whileReclaimRenewed } from '../src/loop/loop-reclaim.js';
import { busyWait } from './fixtures/host-stall.js';
import { type BoardStub, config, job, ok, sleep, stubBoard, stubRunner } from './fixtures/loop-stubs.js';

/**
 * the driver's own lease clock. A board the driver cannot reach expires its lease, so the driver
 * stops acting at that moment — departing and leaving the runner for the next claim — whether the beat
 * fails, never returns, or the lapse lands while the verdict is being concluded. The lease is compressed
 * to a second; the real loop runs against a stub board and runner.
 */
const LEASE_SECONDS = 1;
const LEASE_MS = LEASE_SECONDS * 1_000;
const HELD: HeartbeatVerdict = { result: 'held', cancelRequested: false };
const never = <T>() => new Promise<T>(() => {});
const settleFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Beat = (n: number) => Promise<HeartbeatVerdict>;

/** One claimed job under a one-second lease; `beat(n)` answers the nth heartbeat (1-based). */
async function run(
    beat: Beat,
    outcome: () => Promise<RunOutcome>,
    tweak: (board: BoardStub, runner: ReturnType<typeof stubRunner>) => void = () => {},
    leaseSeconds = LEASE_SECONDS
) {
    const { board, attach } = stubBoard([job(1)]);
    let n = 0;
    board.heartbeat = async () => {
        n += 1;
        return beat(n);
    };
    const runner = stubRunner(outcome);
    tweak(board, runner);
    const logs: string[] = [];
    const loop = createLoop({
        board,
        runner,
        config: { ...config(), leaseSeconds },
        sleep,
        log: (line) => logs.push(line),
    });
    attach(loop);
    const startedAt = Date.now();
    await loop.start();
    return { board, runner, logs, elapsedMs: Date.now() - startedAt, beats: () => n };
}

const lapsed = (logs: string[]) => logs.filter((line) => line.includes('lease lapsed, board unreachable'));

describe('a lease that lapses while the board is unreachable', () => {
    it.each([
        [
            'a heartbeat that never returns',
            (n: number) => (n === 1 ? Promise.resolve(HELD) : never<HeartbeatVerdict>()),
        ],
        [
            'a heartbeat that fails',
            (n: number) => (n === 1 ? Promise.resolve(HELD) : Promise.reject(new Error('board unreachable'))),
        ],
    ])('(a, b) %s departs at the lapse and leaves the runner to the next claim', async (_label, beat) => {
        const { board, runner, logs, elapsedMs } = await run(beat, () => never<RunOutcome>());

        expect(lapsed(logs)).toHaveLength(1);
        expect(elapsedMs).toBeGreaterThanOrEqual(LEASE_MS - 50);
        expect(elapsedMs).toBeLessThan(LEASE_MS * 3);
        // The runner is the next claim's to adopt: neither killed nor finished, and no verdict of any kind.
        expect(runner.killed).toEqual([]);
        expect(runner.finished).toEqual([]);
        expect(board.completed).toEqual([]);
        expect(board.staged).toEqual([]);
        expect(logs.filter((line) => line.includes('"from":"launched","to":"launched","ending":"lost"'))).toHaveLength(
            1
        );
    });

    it('(c) before the launch it stands the setup down and finishes the group, killing nothing', async () => {
        const { runner, logs, board } = await run(
            (n) => (n === 1 ? Promise.resolve(HELD) : never<HeartbeatVerdict>()),
            () => never<RunOutcome>(),
            (_board, r) => {
                r.syncCheckout = (() => never()) as typeof r.syncCheckout;
            }
        );

        expect(lapsed(logs)).toHaveLength(1);
        expect(runner.killed).toEqual([]);
        expect(runner.finished).toEqual([job(1).id]);
        expect(board.completed).toEqual([]);
    });

    it.each([
        ['staging', 'stage'],
        ['reporting', 'complete'],
    ] as const)(
        '(d) %s: the board call in flight at the lapse is abandoned and nothing is sent after it',
        async (_label, hangs) => {
            const calls: string[] = [];
            const { board, runner, logs } = await run(
                (n) => (n === 1 ? Promise.resolve(HELD) : never<HeartbeatVerdict>()),
                async () => ok(),
                (b) => {
                    const stage = b.stageConclusion.bind(b);
                    b.stageConclusion = async (...args) => {
                        calls.push('stage');
                        return hangs === 'stage' ? never() : stage(...args);
                    };
                    b.complete = async () => {
                        calls.push('complete');
                        return never();
                    };
                }
            );
            await settleFor(LEASE_MS);

            // The call in flight is abandoned at the lapse; the retry is never sent again, and the group stands.
            expect(calls).toEqual(hangs === 'stage' ? ['stage'] : ['stage', 'complete']);
            expect(lapsed(logs)).toHaveLength(1);
            expect(runner.finished).toEqual([]);
            expect(board.completed).toEqual([]);
        }
    );

    it('(e) a board that answers again before the lapse resets the clock', async () => {
        let finish: (o: RunOutcome) => void = () => {};
        const running = new Promise<RunOutcome>((resolve) => {
            finish = resolve;
        });
        // Beats 1..6 are held, spaced across more than one lease in total; every gap stays under it.
        const { board, logs } = await run(
            (n) => (n <= 6 ? Promise.resolve(HELD) : never<HeartbeatVerdict>()),
            () => running,
            (b) => {
                const original = b.heartbeat.bind(b);
                b.heartbeat = async (...args) => {
                    await settleFor(LEASE_MS / 3);
                    return original(...args);
                };
                setTimeout(() => finish(ok()), LEASE_MS * 1.6);
            }
        );

        expect(lapsed(logs)).toEqual([]);
        expect(board.completed).toHaveLength(1);
    });
});

describe('a heartbeat that hangs while the run finishes', () => {
    it('is released by the quiesce, so the verdict lands and the teardown completes inside the lease', async () => {
        const { board, runner, logs, elapsedMs } = await run(
            (n) => (n === 1 ? Promise.resolve(HELD) : never<HeartbeatVerdict>()),
            async () => {
                await settleFor(100);
                return ok();
            }
        );

        expect(board.completed).toHaveLength(1);
        expect(runner.finished).toHaveLength(1);
        expect(lapsed(logs)).toEqual([]);
        expect(elapsedMs).toBeLessThan(LEASE_MS);
    });
});

describe('a reclaim renewal whose board stays unreachable', () => {
    it('never starts the removal when the first renewal hangs past the lapse', async () => {
        let started = false;
        const ctx = {
            board: { renewReclaim: () => never<'held'>() },
            config: { leaseSeconds: LEASE_SECONDS },
            log: () => {},
            sleep: () => settleFor(10),
        };

        const result = await whileReclaimRenewed(ctx, { id: 'reclaim-1', token: 'token' }, async () => {
            started = true;
            return 1;
        });

        expect(result).toEqual({ held: false });
        expect(started).toBe(false);
    });

    it('abandons the removal in flight at the lapse, so it is never acked', async () => {
        let renewals = 0;
        const logs: string[] = [];
        const ctx = {
            board: {
                renewReclaim: () => {
                    renewals += 1;
                    return renewals === 1 ? Promise.resolve('held' as const) : never<'held'>();
                },
            },
            config: { leaseSeconds: LEASE_SECONDS },
            log: (line: string) => logs.push(line),
            sleep: () => settleFor(10),
        };

        const startedAt = Date.now();
        const result = await whileReclaimRenewed(ctx, { id: 'reclaim-1', token: 'token' }, () => never<number>());

        expect(result).toEqual({ held: false });
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(LEASE_MS - 50);
        expect(logs.some((line) => line.includes('lease lapsed, board unreachable'))).toBe(true);
    });
});

describe('the first lease clock under a slow claim answer', () => {
    const SLACK_MS = 150;
    const MIN_BEAT_PERIOD_MS = 1_000;
    const BEAT_LATENCY_MS = 100;
    // The answer lands just after the lease's length has passed since the request was sent.
    const JUST_PAST_LEASE_MS = LEASE_MS + 50;

    /** The board grants the claim at once; the answer lands `latencyMs` later. */
    const slowClaim = (latencyMs: number) => (board: BoardStub) => {
        const claim = board.claim.bind(board);
        board.claim = async (...args: Parameters<typeof claim>) => {
            const granted = await claim(...args);
            if (granted) await settleFor(latencyMs);
            return granted;
        };
    };

    it('runs from the claim request, so it lapses by the board expiry', async () => {
        // A three-second lease: two seconds are left on arrival, more than one beat period (a second at least).
        const leaseSeconds = 3;
        const { elapsedMs, logs } = await run(
            () => never<HeartbeatVerdict>(),
            () => never<RunOutcome>(),
            slowClaim(MIN_BEAT_PERIOD_MS),
            leaseSeconds
        );

        expect(lapsed(logs)).toHaveLength(1);
        expect(elapsedMs).toBeLessThanOrEqual(leaseSeconds * 1_000 + SLACK_MS);
    });

    it('an answer past the lease while the board still holds it runs the attempt after one held beat', async () => {
        const LATENCY_MS = JUST_PAST_LEASE_MS;
        let started = false;
        const { logs, elapsedMs, beats } = await run(
            // The board answers the first beat slowly, as a board recovering from an outage does.
            (n) => (n === 1 ? settleFor(BEAT_LATENCY_MS).then(() => HELD) : never<HeartbeatVerdict>()),
            () => {
                started = true;
                return never<RunOutcome>();
            },
            slowClaim(LATENCY_MS)
        );

        expect(started).toBe(true);
        expect(beats()).toBeGreaterThanOrEqual(1);
        // Re-armed from the beat's send time, one lease after the answer; the old clock would lapse on arrival.
        expect(elapsedMs).toBeGreaterThanOrEqual(LATENCY_MS + LEASE_MS - SLACK_MS);
        expect(lapsed(logs)).toHaveLength(1);
    });

    it('an answer past the board expiry stands down after the beat answers lost, running nothing', async () => {
        let started = false;
        const { logs, beats } = await run(
            () => Promise.resolve('lost'),
            () => {
                started = true;
                return never<RunOutcome>();
            },
            slowClaim(JUST_PAST_LEASE_MS)
        );

        expect(started).toBe(false);
        expect(beats()).toBe(1);
        expect(logs.some((line) => line.includes('lease lost'))).toBe(true);
    });

    it('an answer past the lease with no beat answer stands down, running nothing', async () => {
        let started = false;
        const { logs } = await run(
            () => never<HeartbeatVerdict>(),
            () => {
                started = true;
                return never<RunOutcome>();
            },
            slowClaim(JUST_PAST_LEASE_MS)
        );

        expect(started).toBe(false);
        expect(lapsed(logs)).toHaveLength(1);
    });
});

describe('a lease clock that fires late after a host stall', () => {
    const SLACK_MS = 50;

    it('lapses by the board expiry: a stall re-arm never outlives the last held renewal plus the lease', async () => {
        const { board, attach } = stubBoard([job(1)]);
        let boardExpiry = 0;
        const claim = board.claim.bind(board);
        board.claim = async (...args: Parameters<typeof claim>) => {
            const granted = await claim(...args);
            // The board commits the claim with a full lease from now.
            if (granted) boardExpiry = Date.now() + LEASE_MS;
            return granted;
        };
        let stallEndedAt = 0;
        let n = 0;
        board.heartbeat = async () => {
            n += 1;
            if (n > 1) return never<HeartbeatVerdict>();
            // The board renews from the moment it receives the first beat; then the host freezes past the lease.
            boardExpiry = Date.now() + LEASE_MS;
            setTimeout(() => {
                busyWait(LEASE_MS * 1.5);
                stallEndedAt = Date.now();
            }, 50);
            return HELD;
        };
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
        // The frozen host cannot act before the stall ends; from then on the lapse is immediate, not a beat period on.
        expect(stallEndedAt).toBeGreaterThan(boardExpiry);
        expect(lapsedAt - stallEndedAt).toBeLessThanOrEqual(SLACK_MS);
    });
});
