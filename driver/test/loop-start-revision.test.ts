import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { settleStartCommit } from '../src/loop/loop-start-commit.js';
import { runJob } from '../src/loop/loop-run.js';
import { config, drive, job, ok, stubBoard, stubRunner, stubRuntime } from './fixtures/loop-stubs.js';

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

/** A read-only thread stays on one commit, so its agent starts only once the board confirms which. */
describe('the start commit of a read-only run', () => {
    const OTHER = 'c3'.repeat(20);
    const SYNCED = { ok: true, reason: null, fingerprint: 'h:before', head: HEAD, base: BASE };
    type Options = NonNullable<Parameters<typeof stubBoard>[1]>;

    async function attempt(
        options: Options,
        { over = {}, sync = SYNCED, events = [] }: { over?: object; sync?: object; events?: string[] } = {}
    ) {
        const { board } = stubBoard([], options);
        const runner = stubRunner(
            async () => {
                events.push('launched');
                return ok();
            },
            { sync: sync as never }
        );
        runner.releaseFence = async () => {
            events.push('released');
        };
        const claimed = { ...job(1), access: 'read', publish: false, ...over } as BoardJob;
        const logs: string[] = [];
        // Half of this lease bounds the whole wait.
        await runJob(
            stubRuntime(board, runner, { log: (m) => logs.push(m), config: config({ DRIVER_LEASE_SECONDS: '30' }) }),
            claimed
        );
        return { board, events, logs };
    }
    const stored = (revision = HEAD) => ({ state: 'stored' as const, revision });
    const unconfirmed = { state: 'unconfirmed' as const, reason: 'the board is down' };

    it('is confirmed before the agent is launched, once', async () => {
        const events: string[] = [];
        const startConfirmation = async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            events.push('confirmed');
            return stored();
        };
        const run = await attempt({ startConfirmation }, { events });
        expect(events.slice(0, 2)).toEqual(['confirmed', 'launched']);
        expect(run.board.startRevisionsWritten).toHaveLength(1);
    });

    it('is asked for again after a lost answer, with the same commit, and starts no second checkout', async () => {
        const run = await attempt({ startConfirmation: (call) => (call < 3 ? unconfirmed : stored()) });
        expect(run.events).toContain('launched');
        expect(new Set(run.board.startRevisionsWritten.map((write) => write.head))).toEqual(new Set([HEAD]));
        expect(run.board.startRevisionsWritten).toHaveLength(3);
    });

    it('that is already recorded lets the run start when it is the tree’s', async () => {
        expect((await attempt({ startConfirmation: () => stored(HEAD) })).events).toContain('launched');
    });

    it('that differs from the tree’s ends the run with both named, and launches nothing', async () => {
        const run = await attempt({ startConfirmation: () => stored(OTHER) });
        expect(run.events).toEqual(['released']);
        expect(run.board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
        expect(run.board.completed[0]?.output).toContain(HEAD);
        expect(run.board.completed[0]?.output).toContain(OTHER);
    });

    it('the board refuses ends the run with a reason, and launches nothing', async () => {
        const run = await attempt({ startConfirmation: () => ({ state: 'refused', reason: 'BAD_BODY' }) });
        expect(run.events).toEqual(['released']);
        expect(run.board.completed[0]).toMatchObject({ status: 'failed' });
        expect(run.board.completed[0]?.output).toContain('BAD_BODY');
        expect(run.board.startRevisionsWritten).toHaveLength(1);
    });

    it('that a sync does not name hands the run back instead of starting unpinned', async () => {
        const run = await attempt({}, { sync: { ok: true, reason: null, fingerprint: 'h:before' } });
        expect(run.events).toEqual(['released']);
        expect(run.board.completed).toEqual([]);
        expect(run.board.interrupted[0]?.reason).toContain('no start commit');
        expect(run.board.startRevisionsWritten).toEqual([]);
    });

    it('a stop during the wait parks the run at once and launches nothing', async () => {
        const options: Options = {
            startConfirmation: (_call, signal) => {
                options.cancelRequested = true;
                return new Promise((resolve) => {
                    signal?.addEventListener('abort', () => resolve(unconfirmed), { once: true });
                });
            },
        };
        const run = await attempt(options);
        expect(run.events).toEqual(['released']);
        expect(run.board.startRevisionsWritten).toHaveLength(1);
        expect(run.board.completed).toEqual([]);
    });

    it('a lost lease leaves the run to its holder', async () => {
        const run = await attempt({ startConfirmation: () => ({ state: 'lost' }) });
        expect(run.events).toEqual(['released']);
        expect([run.board.completed, run.board.interrupted]).toEqual([[], []]);
    });

    it('recorded before the claim is not asked for, and a writable run never waits', async () => {
        const never = { startConfirmation: () => Promise.reject(new Error('asked')) };
        const pinned = await attempt(never, { over: { startRevision: HEAD }, sync: { ok: true, reason: null } });
        expect([pinned.events[0], pinned.board.startRevisionsWritten]).toEqual(['launched', []]);
        const writable = await attempt({ ...never, startRevisionWrite: 'rejected' }, { over: { access: 'write' } });
        expect(writable.events[0]).toBe('launched');
    });
});

describe('the bound on the wait for the start commit', () => {
    const read = { ...job(1), access: 'read', publish: false } as BoardJob;

    it('hands the run back once one deadline over every request and pause has passed', async () => {
        const { board } = stubBoard([], {});
        // A request that never answers is cut by the deadline too.
        board.confirmStartRevision = (_job, _revisions, signal) =>
            new Promise((resolve) => {
                signal?.addEventListener('abort', () => resolve({ state: 'unconfirmed', reason: 'timed out' }), {
                    once: true,
                });
            });
        const ctx = {
            rt: stubRuntime(
                board,
                stubRunner(async () => ok())
            ),
            job: read,
            state: { signal: new AbortController().signal },
        } as unknown as Parameters<typeof settleStartCommit>[0];
        const started = Date.now();
        const halt = await settleStartCommit(ctx, { ok: true, reason: null, head: HEAD, base: BASE }, 80);
        expect(Date.now() - started).toBeLessThan(2_000);
        expect(halt).toMatchObject({ halt: 'interrupt', refused: true, deferred: true });
        // Inside the budget: a board that never confirms ends the task with the reason, not never.
        expect(halt).not.toHaveProperty('blocked');
        expect((halt as { reason: string }).reason).toContain('timed out');
    });
});
