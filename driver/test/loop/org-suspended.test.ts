import { describe, expect, it } from 'vitest';
import type { HeartbeatVerdict } from '../../src/board/board.js';
import type { SourceWatch } from '../../src/runner.js';
import { createLoop } from '../../src/loop/loop.js';
import {
    config,
    job,
    ok,
    sleep,
    stubBoard,
    stubGateStack,
    stubRunner,
    type BoardStub,
} from '../fixtures/loop-stubs.js';

/**
 * An organization suspended while its task runs, through the real loop: the heartbeat answers
 * `release: 'org-suspended'`, the driver stops the agent on its control endpoint and hands the attempt back
 * flagged `orgSuspended` — released, after the session report, never a verdict, a park or a node loss — and
 * leaves the checkout to the next claim (no kill). The loop is shared by both executors, so each `EXECUTOR`
 * runs the same cases.
 */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const until = async (condition: () => boolean) => {
    for (let i = 0; i < 2_000 && !condition(); i++) await tick();
    expect(condition()).toBe(true);
};

const EXECUTORS = [
    ['docker', {}],
    ['kubernetes', { EXECUTOR: 'kubernetes', K8S_NAMESPACE: 'factory', RUNNER_SERVICES: '0' }],
] as const;

const SUSPENDED: HeartbeatVerdict = { result: 'held', cancelRequested: false, release: 'org-suspended' };
const HELD: HeartbeatVerdict = { result: 'held', cancelRequested: false };

describe.each(EXECUTORS)('an organization suspended mid-run on the %s executor', (_executor, env) => {
    async function driveRun(
        body: (ctx: { stack: ReturnType<typeof stubGateStack>['stack']; suspend: () => void }) => Promise<void>,
        heartbeat?: (suspended: boolean) => Promise<HeartbeatVerdict>
    ) {
        const board = stubBoard([job(1)]);
        let suspended = false;
        board.board.heartbeat = heartbeat
            ? () => heartbeat(suspended)
            : async () => {
                  (board.board as BoardStub).beats += 1;
                  return suspended ? SUSPENDED : HELD;
              };
        const { stack, gates } = stubGateStack({}, { control: true, polled: true });
        let launched = false;
        const runner = stubRunner(async () => {
            launched = true;
            await body({
                stack,
                suspend: () => {
                    suspended = true;
                },
            });
            return ok();
        });
        const loop = createLoop({ board: board.board, runner, config: config(env), gates, sleep });
        board.attach(loop);
        await loop.start();
        return { board: board.board, runner, stack, launched: () => launched };
    }

    it('stops the agent cooperatively and hands the attempt back as an org-suspended interruption', async () => {
        const { board, runner, stack } = await driveRun(async ({ stack, suspend }) => {
            suspend();
            await until(() => stack.stopsRaised.length > 0);
        });

        expect(board.interrupted).toEqual([
            { id: job(1).id, reason: 'the organization is suspended', release: true, orgSuspended: true },
        ]);
        expect(board.interrupted[0]).not.toHaveProperty('nodeLoss');
        expect(board.interrupted[0]).not.toHaveProperty('requirement');
        expect(board.completed).toEqual([]);
        expect(board.suspended).toEqual([]);
        // The session is reported before the hand-back, so the next claim resumes it.
        expect(board.sessions.map((s) => s.id)).toContain(job(1).id);
        // A cooperative stop on the attempt's own control token: the runner, and its checkout, are never killed.
        expect(stack.stopsRaised).toEqual(stack.controlOpened);
        expect(runner.killed).toEqual([]);
    });

    it('stands an attempt down before its launch when the suspension is already in force', async () => {
        const { board, launched } = await driveRun(
            async () => {},
            async () => SUSPENDED
        );
        expect(launched()).toBe(false);
        expect(board.interrupted).toEqual([
            { id: job(1).id, reason: 'the organization is suspended', release: true, orgSuspended: true },
        ]);
        expect(board.completed).toEqual([]);
    });

    it('reads no suspension into a heartbeat it could not get: the run goes on to its verdict', async () => {
        const { board, stack } = await driveRun(
            async () => {
                await sleep();
            },
            async () => {
                throw new Error('board unreachable');
            }
        );
        expect(stack.stopsRaised).toEqual([]);
        expect(board.interrupted).toEqual([]);
        expect(board.completed).toHaveLength(1);
    });
});

/**
 * A subtask whose source moved or was replaced while its agent runs (`loop-source-watch.ts`): a confirmed read of it ends the
 * run once, through the same drain: the reason is recorded and confirmed first, the stop is raised on the control
 * endpoint, the agent finishes and the attempt is handed back as an infrastructure interruption, never a verdict.
 */
const SOURCE = '99999999-9999-4999-8999-999999999999';
const subtask = (n: number) => ({
    ...job(n),
    sourceVolume: { rootJobId: SOURCE, repo: null, recorded: 'id-1', identity: 'id-1' },
});

describe.each(EXECUTORS)('a subtask whose source moved mid-run on the %s executor', (_executor, env) => {
    interface Drive {
        /** What the runner reads of the source, look by look; the last answer repeats. */
        looks?: (SourceWatch | Error)[];
        /** The agent: `stopped` settles once the stop was raised on its control endpoint, `killed` once the runner was killed. */
        agent?: (ctx: { stack: ReturnType<typeof stubGateStack>['stack']; killed: () => boolean }) => Promise<void>;
        recordKill?: (n: number) => Promise<void>;
        grace?: number;
        markBound?: number;
        /** What the run reports when the agent ends. */
        outcome?: Parameters<typeof ok>[0];
        beats?: () => HeartbeatVerdict;
        /** The source moves only once a stop was raised: the look then answers `moved`, whatever `looks` says. */
        movesAfterStop?: boolean;
        adopt?: Parameters<typeof stubRunner>[1] extends infer O ? (O extends { adopt?: infer A } ? A : never) : never;
    }
    async function drive({
        looks = ['moved'],
        agent,
        recordKill,
        grace,
        markBound,
        beats,
        movesAfterStop,
        adopt,
        outcome,
    }: Drive = {}) {
        const board = stubBoard([subtask(1)]);
        board.board.heartbeat = async () => beats?.() ?? HELD;
        const { stack, gates } = stubGateStack({}, { control: true, polled: true });
        const events: string[] = [];
        let n = 0;
        const runner = stubRunner(
            async () => {
                await (agent ?? (async ({ stack: s }) => until(() => s.stopsRaised.length > 0)))({
                    stack,
                    killed: () => runner.killed.length > 0,
                });
                events.push('agent-ended');
                return ok(outcome);
            },
            {
                sourceMoved: async () => {
                    if (movesAfterStop) return stack.stopsRaised.length > 0 ? 'moved' : 'same';
                    const look = looks[Math.min(n++, looks.length - 1)]!;
                    if (look instanceof Error) throw look;
                    return look;
                },
                recordKill: async (_job, kill) => {
                    events.push(`mark:${kill.reason}`);
                    await recordKill?.(runner.killRecords.length);
                },
                ...(adopt ? { adopt } : {}),
            }
        );
        const { server } = gates;
        const raiseStop = server.raiseStop.bind(server);
        server.raiseStop = (token: string) => {
            events.push('stop-raised');
            return raiseStop(token);
        };
        const loop = createLoop({
            board: board.board,
            runner,
            config: config(env),
            gates,
            sleep,
            ...(grace === undefined ? {} : { sourceMovedGraceMs: grace }),
            ...(markBound === undefined ? {} : { sourceMarkBoundMs: markBound }),
        });
        board.attach(loop);
        await loop.start();
        return { board: board.board, runner, stack, events };
    }

    it('an agent that never exits by itself is stopped through its supervisor, after the mark, and handed back as a node loss', async () => {
        const { board, runner, stack, events } = await drive();
        expect(events).toEqual(['mark:source_moved', 'stop-raised', 'agent-ended']);
        expect(board.interrupted).toEqual([
            {
                id: subtask(1).id,
                reason: expect.stringContaining('source'),
                release: true,
                nodeLoss: true,
            },
        ]);
        expect(board.completed).toEqual([]);
        expect(board.suspended).toEqual([]);
        // Raised on the attempt's own control token, no kill, and the session reported for the run that follows.
        expect(stack.stopsRaised).toEqual(stack.controlOpened);
        expect(runner.killed).toEqual([]);
        expect(board.sessions.map((s) => s.id)).toContain(subtask(1).id);
        // A run that yields reports nothing about its files: only the scan before the agent was taken.
        expect(runner.scans).toHaveLength(1);
        expect(board.interrupted[0]).not.toHaveProperty('sourceChanged');
    });

    it('an agent that ignores the stop is ended after the grace, still handed back the same way', async () => {
        const { board, runner, stack } = await drive({
            grace: 20,
            agent: async ({ killed }) => until(killed),
        });
        expect(stack.killsRaised).toEqual(stack.controlOpened);
        expect(runner.killed).toEqual([subtask(1).id]);
        expect(board.interrupted).toMatchObject([{ id: subtask(1).id, nodeLoss: true }]);
        expect(board.completed).toEqual([]);
    });

    it('is one interruption, however often the watch answers moved', async () => {
        const { board, runner, stack } = await drive({
            looks: ['moved'],
            agent: async ({ stack: s }) => {
                await until(() => s.stopsRaised.length > 0);
                // The agent takes its time to exit: the watch keeps answering meanwhile.
                for (let i = 0; i < 30; i++) await tick();
            },
        });
        expect(stack.stopsRaised).toHaveLength(1);
        expect(runner.killRecords).toHaveLength(1);
        expect(board.interrupted).toHaveLength(1);
    });

    it('a source that moves during a hand-back drain ends it after the shorter grace, once', async () => {
        // The organization is suspended first: that drain has the long grace (300 s). The source then moves.
        let running = false;
        const { board, runner, stack, events } = await drive({
            beats: () => (running ? SUSPENDED : HELD),
            movesAfterStop: true,
            grace: 20,
            agent: async ({ killed }) => {
                running = true;
                await until(killed);
            },
        });
        expect(events).toContain('mark:source_moved');
        // The stop and the questions are raised once, not again for the move; the runner is ended at the shorter end.
        expect(stack.stopsRaised).toHaveLength(1);
        expect(runner.killed).toEqual([subtask(1).id]);
        expect(board.interrupted).toHaveLength(1);
        expect(board.completed).toEqual([]);
    });

    it('a mark that cannot be written raises no stop, and is tried again at the watch’s pace', async () => {
        let attempts = 0;
        const { board, runner, stack } = await drive({
            recordKill: async () => {
                if (attempts++ < 3) throw new Error('the apiserver refused');
            },
        });
        expect(runner.killRecords.length).toBe(4);
        expect(stack.stopsRaised).toHaveLength(1);
        expect(board.interrupted).toHaveLength(1);

        const never = await drive({
            agent: async () => {
                for (let i = 0; i < 40; i++) await tick();
            },
            recordKill: async () => {
                throw new Error('the apiserver refused');
            },
        });
        expect(never.stack.stopsRaised).toEqual([]);
        expect(never.board.interrupted).toEqual([]);
        expect(never.board.completed).toHaveLength(1);
    });

    it('a mark whose write never answers raises no stop, and is asked again', async () => {
        let n = 0;
        const { board, runner, stack } = await drive({
            markBound: 5,
            recordKill: () => (n++ === 0 ? new Promise<void>(() => {}) : Promise.resolve()),
        });
        expect(runner.killRecords.length).toBe(2);
        expect(stack.stopsRaised).toHaveLength(1);
        expect(board.interrupted).toHaveLength(1);
    });

    it.each([
        ['a source that is the same', ['same'] as (SourceWatch | Error)[]],
        ['a read that could not be confirmed', ['unread'] as (SourceWatch | Error)[]],
        ['a read that failed', [new Error('apiserver unreachable')] as (SourceWatch | Error)[]],
    ])('%s ends nothing: the run goes on to its verdict', async (_, looks) => {
        const { board, runner, stack } = await drive({
            looks,
            agent: async () => {
                for (let i = 0; i < 40; i++) await tick();
            },
        });
        expect(runner.killRecords).toEqual([]);
        expect(stack.stopsRaised).toEqual([]);
        expect(board.interrupted).toEqual([]);
        expect(board.completed).toHaveLength(1);
    });

    it('a run that ended by itself first keeps its verdict: no mark is written for it', async () => {
        const { board, runner } = await drive({
            // The source moves only after the agent is done.
            looks: ['same', 'same', 'moved'],
            agent: async () => {},
        });
        expect(runner.killRecords).toEqual([]);
        expect(board.interrupted).toEqual([]);
        expect(board.completed).toHaveLength(1);
    });

    it('the run limit passing during the drain wins over the yield: a timeout is a verdict, not a loss of the machine', async () => {
        const { board } = await drive({
            agent: async ({ stack: s }) => {
                await until(() => s.stopsRaised.length > 0);
            },
            outcome: { timedOut: true, exitCode: 124 },
        });
        expect(board.interrupted).toEqual([]);
        expect(board.completed).toHaveLength(1);
        expect(board.completed[0]).toMatchObject({ status: 'failed', failureKind: 'timeout' });
    });

    it('the limit passing before the mark leaves nothing to yield: no mark is written for a run that is over', async () => {
        const { board, runner } = await drive({
            looks: ['same', 'same', 'moved'],
            agent: async () => {},
            outcome: { timedOut: true, exitCode: 124 },
        });
        expect(runner.killRecords).toEqual([]);
        expect(board.interrupted).toEqual([]);
        expect(board.completed[0]).toMatchObject({ failureKind: 'timeout' });
    });

    it('a person’s Stop wins over the limit and the yield together', async () => {
        let stopped = false;
        const { board } = await drive({
            beats: () => (stopped ? { result: 'held', cancelRequested: true } : HELD),
            agent: async ({ stack: s }) => {
                await until(() => s.stopsRaised.length > 0);
                stopped = true;
                for (let i = 0; i < 20; i++) await tick();
            },
            outcome: { timedOut: true, exitCode: 124 },
        });
        expect(board.interrupted).toEqual([]);
        expect(board.suspended).toEqual([subtask(1).id]);
    });

    it('a person’s Stop that arrives during the drain wins', async () => {
        let stopped = false;
        const { board, events } = await drive({
            beats: () => (stopped ? { result: 'held', cancelRequested: true } : HELD),
            agent: async ({ stack: s }) => {
                await until(() => s.stopsRaised.length > 0);
                stopped = true;
                for (let i = 0; i < 20; i++) await tick();
            },
        });
        expect(events).toContain('mark:source_moved');
        // Parked as stopped, the way a Stop ends any run: no interruption is reported for it.
        expect(board.interrupted).toEqual([]);
        expect(board.suspended).toEqual([subtask(1).id]);
    });

    it('watches a run that is no subtask never', async () => {
        const board = stubBoard([job(1)]);
        const { gates } = stubGateStack({}, { control: true, polled: true });
        const runner = stubRunner(async () => {
            for (let i = 0; i < 20; i++) await tick();
            return ok();
        });
        const loop = createLoop({ board: board.board, runner, config: config(env), gates, sleep });
        board.attach(loop);
        await loop.start();
        expect(runner.sourceLooks).toEqual([]);
    });
});
