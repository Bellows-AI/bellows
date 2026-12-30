import { describe, expect, it, vi } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import { claimSubtask, createLoop, runSets, waitWhileFull } from '../src/loop/loop.js';
import { config, job, ok, sleep, stubBoard, stubRunner } from './fixtures/loop-stubs.js';

const until = async (condition: () => boolean) => {
    for (let i = 0; i < 500 && !condition(); i++) await new Promise<void>((resolve) => setTimeout(resolve, 1));
    expect(condition()).toBe(true);
};

describe('claim slots', () => {
    it("open slots are the claim loop's room: full and stopped read 0", async () => {
        const { board, attach } = stubBoard([job(1), job(2)], { idleBeforeStop: 1_000_000 });
        const releases: (() => void)[] = [];
        let started = 0;
        const runner = stubRunner(
            () =>
                new Promise((resolve) => {
                    started += 1;
                    releases.push(() => resolve(ok()));
                })
        );
        const loop = createLoop({ board, runner, config: config({ DRIVER_CONCURRENCY: '2' }), sleep });
        attach(loop);
        expect(loop.slots()).toEqual({ busy: 0, open: 2 });
        const finished = loop.start();

        await until(() => started === 2);
        expect(loop.slots()).toEqual({ busy: 2, open: 0 });

        releases[0]!();
        await until(() => loop.slots().busy === 1);
        expect(loop.slots()).toEqual({ busy: 1, open: 1 });

        loop.stop();
        expect(loop.slots().open).toBe(0);
        releases[1]!();
        await finished;
    });
});

/**
 * A subtask uses its asker's slot (212): a full driver asks the board for the subtasks of the runs it holds, and for
 * nothing else; such a run counts in a second set, so the driver holds at most twice its slots.
 */
describe('subtasks on their asker’s slot', () => {
    const SOURCE = { rootJobId: '0000000a-1111-4111-8111-111111111111', repo: null, recorded: null } as const;
    /** A subtask claim: read-only, reading `asker`'s volume, on its slot unless the claim says another one's. */
    const subtask = (n: number, asker: BoardJob | null): BoardJob => ({
        ...job(n),
        access: 'read',
        sourceVolume: SOURCE,
        ...(asker ? { askerSlotOf: asker.id } : {}),
    });
    const [A, B, C, D] = [job(1), job(2), job(3), job(4)] as const;

    /** Runs every claim until it is released by id. */
    const controlled = () => {
        const started: string[] = [];
        const releases = new Map<string, () => void>();
        const runner = stubRunner(
            (claimed) =>
                new Promise((resolve) => {
                    started.push(claimed.id);
                    releases.set(claimed.id, () => resolve(ok()));
                })
        );
        const release = (claimed: BoardJob) => releases.get(claimed.id)!();
        return { started, runner, release };
    };

    const logTo = { current: (_message: string) => {} };
    const driverOf = (
        jobs: BoardJob[],
        subtasks: (BoardJob | Error)[],
        concurrency: number,
        run: ReturnType<typeof controlled>
    ) => {
        const log = logTo.current;
        const { board, attach } = stubBoard(jobs, { idleBeforeStop: 1_000_000, subtasks });
        const loop = createLoop({
            board,
            runner: run.runner,
            config: config({ DRIVER_CONCURRENCY: String(concurrency) }),
            sleep,
            log,
        });
        attach(loop);
        return { board, loop };
    };

    it('a full driver starts the subtask of a run it holds and no ordinary run', async () => {
        const run = controlled();
        const { board, loop } = driverOf([A, C], [subtask(2, A)], 1, run);
        const finished = loop.start();

        await until(() => run.started.length === 2);
        expect(run.started).toEqual([A.id, B.id]);
        expect(board.subtaskPolls[0]).toEqual([A.id]);
        // The slot is full and stays so: the ordinary job waits, though it is queued.
        expect(loop.slots()).toEqual({ busy: 2, open: 0 });
        expect(run.started).not.toContain(C.id);

        loop.stop();
        run.release(B);
        run.release(A);
        await finished;
    });

    it('ordinary work is claimed as soon as a slot is free, while such a subtask runs', async () => {
        const run = controlled();
        const { loop } = driverOf([A, B, D], [subtask(3, A)], 2, run);
        const finished = loop.start();

        await until(() => run.started.length === 2);
        // Open slots: none, so the subtask route is asked; C runs beside A and B.
        await until(() => run.started.includes(C.id));
        run.release(B);
        await until(() => run.started.includes(D.id));
        expect(loop.slots()).toEqual({ busy: 3, open: 0 });

        loop.stop();
        for (const claimed of [A, C, D]) run.release(claimed);
        await finished;
    });

    it('with one slot, an asker and two subtasks one after the other all finish', async () => {
        const run = controlled();
        const { board, loop } = driverOf([A], [subtask(2, A), subtask(3, A)], 1, run);
        const finished = loop.start();

        await until(() => run.started.length === 2);
        run.release(B);
        await until(() => run.started.length === 3);
        run.release(C);
        await until(() => board.completed.length === 2);

        loop.stop();
        run.release(A);
        await finished;
        expect(board.completed.map(({ id }) => id).sort()).toEqual([A.id, B.id, C.id].sort());
    });

    it('a foreign asker’s subtask takes a slot', async () => {
        const run = controlled();
        const { board, loop } = driverOf([subtask(2, C)], [], 1, run);
        const finished = loop.start();

        await until(() => run.started.length === 1);
        expect(loop.slots()).toEqual({ busy: 1, open: 0 });
        // A subtask is no asker: a full driver that holds only subtasks does not ask.
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        expect(board.subtaskPolls).toEqual([]);

        loop.stop();
        run.release(B);
        await finished;
    });

    it('a board without the route: the driver works as before, logging the answer once', async () => {
        const run = controlled();
        const lines: string[] = [];
        const gone = new Error('/api/jobs/claim-subtask answered 404');
        logTo.current = (line) => lines.push(line);
        const { board, loop } = driverOf([A], [gone, gone, gone], 1, run);
        const finished = loop.start();

        await until(() => board.subtaskPolls.length >= 3);
        expect(lines.filter((line) => line.includes('subtask claim failed'))).toHaveLength(1);
        expect(run.started).toEqual([A.id]);

        loop.stop();
        run.release(A);
        await finished;
        expect(board.completed.map(({ id }) => id)).toEqual([A.id]);
    });

    it('a draining driver asks for nothing, and waits for both sets', async () => {
        const run = controlled();
        const { board, loop } = driverOf([A], [subtask(2, A)], 1, run);
        let done = false;
        const finished = loop.start().then(() => {
            done = true;
        });
        await until(() => run.started.length === 2);

        loop.stop();
        const polls = board.subtaskPolls.length;
        run.release(A);
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        expect(board.subtaskPolls.length).toBe(polls);
        // The asker ended; its subtask, still running, is waited for.
        expect(done).toBe(false);
        run.release(B);
        await finished;
        expect(board.completed).toHaveLength(2);
    });

    it('a subtask whose asker ends while it stops fills a slot of its own, so a driver never holds more than twice its slots', async () => {
        const run = controlled();
        const { loop } = driverOf([A, B], [subtask(3, A)], 2, run);
        const finished = loop.start();

        await until(() => run.started.length === 3);
        expect(loop.slots()).toEqual({ busy: 3, open: 0 });
        run.release(A);
        await until(() => loop.slots().busy === 2);
        expect(loop.slots()).toEqual({ busy: 2, open: 0 });

        loop.stop();
        run.release(B);
        run.release(C);
        await finished;
    });

    it('asks only for the askers that have no subtask beside them, while that subtask’s teardown goes on', async () => {
        const run = controlled();
        const { board, loop } = driverOf([A, B], [subtask(3, A), subtask(4, A)], 2, run);
        const finished = loop.start();

        await until(() => run.started.includes(C.id));
        // The board frees A's slot at the verdict of C, but C is still here: no second subtask of A is asked for.
        await until(() => board.subtaskPolls.length >= 2);
        expect(board.subtaskPolls[0]).toEqual([A.id, B.id]);
        for (const poll of board.subtaskPolls.slice(1)) expect(poll).toEqual([B.id]);

        loop.stop();
        for (const claimed of [A, B, C, D]) run.release(claimed);
        await finished;
    });

    it('counts a second subtask of one asker in the driver’s own slots, never beside the first', async () => {
        const run = controlled();
        const { loop } = driverOf([A, subtask(2, A), subtask(3, A)], [], 3, run);
        const finished = loop.start();

        await until(() => run.started.length === 3);
        // A and the second subtask fill slots; only the first subtask is beside its asker.
        expect(loop.slots()).toEqual({ busy: 3, open: 1 });

        loop.stop();
        for (const claimed of [A, B, C]) run.release(claimed);
        await finished;
    });

    it('takes the lease clock before the request, never after a slow answer', async () => {
        const real = Date.now.bind(Date);
        let skew = 0;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
        try {
            const { board } = stubBoard([], { subtasks: [subtask(2, A)], onSubtaskPoll: () => (skew = 9_500) });
            const sentBefore = Date.now();
            const answered = await claimSubtask({ board, config: config(), log: () => {} }, [A.id], { note: '' });
            expect(answered?.job.id).toBe(B.id);
            // 9.5 s of the lease went while the board answered: the clock is from the send.
            expect(answered!.claimSentAt).toBeLessThanOrEqual(sentBefore + 1_000);
            expect(Date.now() - answered!.claimSentAt).toBeGreaterThanOrEqual(9_500);
        } finally {
            clock.mockRestore();
        }
    });

    it('hands over both sets on a handover: the asker and its subtask are interrupted', async () => {
        const run = controlled();
        const { board, loop } = driverOf([A], [subtask(2, A)], 1, run);
        const finished = loop.start();
        await until(() => run.started.length === 2);

        loop.stop();
        await loop.handover('the driver was drained');
        await finished;

        expect(board.interrupted.map(({ id }) => id).sort()).toEqual([A.id, B.id].sort());
        expect(board.completed).toEqual([]);
    });

    it('polls add no handlers to the running jobs: a wait listens to one notification, however often it polls', async () => {
        const sets = runSets();
        let handlers = 0;
        const running = new Promise<void>(() => {});
        const counted = Object.assign(running, {
            // biome-ignore lint/suspicious/noThenProperty: a counting thenable is the point of this test
            then: (...args: Parameters<Promise<void>['then']>) => {
                handlers += 1;
                return Promise.prototype.then.apply(running, args);
            },
        }) as Promise<void>;
        sets.enter(A, counted);
        const rt = { config: config({ DRIVER_CONCURRENCY: '1' }), sleep, board: stubBoard([]).board, log: () => {} };
        for (let i = 0; i < 50; i++) await waitWhileFull(rt as never, sets, () => true);
        expect(handlers).toBe(0);
        // Nor to the notification: a wait that ended by its timer is off the list, one that is under way is told of an end.
        expect(sets.waiting.size).toBe(0);
        const wait = sets.anyEnded();
        sets.leave(A, counted);
        await wait;
        expect(sets.waiting.size).toBe(0);
    });
});
