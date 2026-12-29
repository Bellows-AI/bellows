import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import type { StartConfirmation } from '../src/board/board-start-revision.js';
import { runJob } from '../src/loop/loop-run.js';
import type { StepRequest, StepResult } from '../src/supervisor-contract.js';
import { git, hasGit, runScript, setupWorktreeFixture } from './fixtures/git-worktree-support.js';
import { config, ok, stubBoard, stubRunner, stubRuntime } from './fixtures/loop-stubs.js';
import { EXECUTORS, readOnlyClaim } from './fixtures/read-only-executors.js';

/**
 * Everything that may go wrong between a read-only claim and its agent's start, on both executors: the executor's real
 * `syncCheckout`, the real checkout script against a local origin and the real loop. A fault is handed back and the
 * next claim runs on the same commit once it clears, wherever the branch went; only a confirmed answer ends the task.
 */
const UNREACHABLE = 'file:///nonexistent/remote.git';
const result = (over: Partial<StepResult>): StepResult => ({
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    ...over,
});

describe.skipIf(!hasGit()).each(EXECUTORS)('a read-only run that has not started on %s', (_executor, syncOn) => {
    const fx = setupWorktreeFixture();
    const tip = () => git(fx.work(), 'rev-parse', 'HEAD');
    const head = () => git(fx.checkout(), 'rev-parse', 'HEAD');
    const marker = () => join(fx.checkout(), '.git', 'factory-start');
    const moveTip = () => fx.pushToOrigin(`N${Date.now()}.md`, 'x\n', 'main moves on');

    /** The commit the board holds for the thread, over every claim of a case. */
    const thread = () => ({ recorded: undefined as string | undefined });
    type Thread = ReturnType<typeof thread>;
    interface Fault {
        /** Laid over the env of the checkout script. */
        env?: Record<string, string>;
        /** The step's answer, in place of the script's. */
        step?: StepResult | string;
        confirmation?: StartConfirmation;
        over?: Partial<BoardJob>;
        exhausted?: boolean;
    }

    /** One claim of the thread, from the claim to its end, by the real loop. */
    async function claim(held: Thread, { env = {}, step, confirmation, over = {}, exhausted }: Fault = {}) {
        const { board } = stubBoard([], {
            ...(exhausted ? { interruptVerdict: 'exhausted' as const } : {}),
            startConfirmation: () => {
                if (confirmation) return confirmation;
                held.recorded ??= head();
                return { state: 'stored', revision: held.recorded };
            },
        });
        const launched: string[] = [];
        const runner = stubRunner(async () => {
            launched.push(head());
            return ok();
        });
        const answer = (asked: StepRequest): StepResult | string => {
            if (step !== undefined) return step;
            const local = { CHECKOUT: fx.checkout(), REMOTE: `file://${fx.bare()}` };
            return JSON.stringify(runScript({ ...asked.env, ...local, ...env }));
        };
        runner.syncCheckout = async (job) => {
            const run = await syncOn(job, { volumes: [1], answer });
            if (run.value) return run.value;
            throw run.error;
        };
        const job = readOnlyClaim({ ...(held.recorded ? { startRevision: held.recorded } : {}), ...over });
        // A short lease bounds the wait for the board's confirmation.
        await runJob(stubRuntime(board, runner, { config: { ...config(), leaseSeconds: 2 } }), job);
        return { launched, interrupted: board.interrupted, completed: board.completed };
    }

    /** A claim that met a fault: handed back inside the budget with `reason`, no verdict, nothing launched. */
    const expectHandedBack = (run: Awaited<ReturnType<typeof claim>>, reason: RegExp) => {
        expect([run.launched, run.completed]).toEqual([[], []]);
        expect(run.interrupted).toHaveLength(1);
        expect(run.interrupted[0]).toMatchObject({
            release: true,
            deferred: true,
            reason: expect.stringMatching(reason),
        });
        expect(run.interrupted[0]).not.toHaveProperty('blocked');
    };

    const TRANSPORT: [string, Fault, RegExp][] = [
        ['a remote nobody reaches', { env: { REMOTE: UNREACHABLE } }, /checkout.*nonexistent/s],
        ['a sync past its deadline', { step: result({ exitCode: null, timedOut: true }) }, /checkout.*deadline/s],
        ['a sync that answers nothing', { step: result({}) }, /checkout/],
        ['a sync that answers garbage', { step: '<html>502</html>' }, /checkout.*502/s],
        ['a sync that exits non-zero', { step: result({ exitCode: 137, stderr: 'killed' }) }, /checkout.*killed/s],
    ];

    it.each(TRANSPORT)(
        'hands back %s, and the next claim checks out the recorded commit',
        async (_n, fault, reason) => {
            const held: Thread = { recorded: tip() };
            moveTip();
            expectHandedBack(await claim(held, fault), reason);
            moveTip();
            expect((await claim(held)).launched).toEqual([held.recorded]);
            expect(tip()).not.toBe(held.recorded);
        }
    );

    it.each(TRANSPORT)(
        'hands back %s before any commit is recorded, and records one after',
        async (_n, fault, reason) => {
            const held = thread();
            expectHandedBack(await claim(held, fault), reason);
            expect(held.recorded).toBeUndefined();
            const run = await claim(held);
            expect(run.launched).toEqual([held.recorded]);
        }
    );

    it.each<[string, () => () => void]>([
        [
            'is malformed',
            () => {
                const was = readFileSync(marker(), 'utf8');
                writeFileSync(marker(), 'main\n');
                return () => writeFileSync(marker(), was);
            },
        ],
        [
            'is empty',
            () => {
                const was = readFileSync(marker(), 'utf8');
                writeFileSync(marker(), '');
                return () => writeFileSync(marker(), was);
            },
        ],
        [
            'cannot be read',
            () => {
                const was = readFileSync(marker(), 'utf8');
                rmSync(marker());
                mkdirSync(marker());
                return () => {
                    rmSync(marker(), { recursive: true });
                    writeFileSync(marker(), was);
                };
            },
        ],
        [
            'belongs to a tree whose HEAD cannot be read',
            () => {
                const path = join(fx.checkout(), '.git', 'HEAD');
                const was = readFileSync(path, 'utf8');
                writeFileSync(path, `${'0'.repeat(40)}\n`);
                return () => writeFileSync(path, was);
            },
        ],
    ])('hands back a written-down commit that %s, and keeps the tree', async (_name, damage) => {
        const held = thread();
        const start = tip();
        // The tree is made, and the record is lost with the attempt.
        await claim(held, { confirmation: { state: 'unconfirmed', reason: 'the board is down' } });
        moveTip();
        const heal = damage();
        expectHandedBack(await claim(held), /checkout/);
        heal();
        const run = await claim(held);
        expect([run.launched, held.recorded]).toEqual([[start], start]);
    });

    it('hands back a clean sync that names no commit', async () => {
        const held = thread();
        expectHandedBack(await claim(held, { step: '{"ok":true,"reason":null}' }), /no start commit/);
        expect((await claim(held)).launched).toEqual([held.recorded]);
    });

    it('hands back a commit the board did not confirm, and starts on it once the board does', async () => {
        const held = thread();
        const start = tip();
        const run = await claim(held, { confirmation: { state: 'unconfirmed', reason: 'HTTP 503' } });
        expectHandedBack(run, /start commit.*HTTP 503/);
        moveTip();
        expect([(await claim(held)).launched, held.recorded]).toEqual([[start], start]);
    });

    it('ends the task on a commit the remote confirms it does not have, and hands nothing back', async () => {
        const absent = '0123456789'.repeat(4);
        const run = await claim({ recorded: absent });
        expect([run.launched, run.interrupted]).toEqual([[], []]);
        expect(run.completed).toHaveLength(1);
        expect(run.completed[0]).toMatchObject({ status: 'failed', failureKind: 'config' });
        expect(run.completed[0]?.output).toContain(absent);
    });

    it('names the checkout, not the agent, once the attempts run out', async () => {
        const held: Thread = { recorded: tip() };
        const spent = { exhausted: true, over: { lastAttempt: true, attempts: 3 } };
        const run = await claim(held, { env: { REMOTE: UNREACHABLE }, ...spent });
        expect(run.launched).toEqual([]);
        expect(run.completed).toHaveLength(1);
        expect(run.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
        expect(run.completed[0]?.output).toMatch(/checkout.*nonexistent.*attempt 3 of 3/s);
    });

    it('leaves a writable task as it was: the same fault is its verdict', async () => {
        const run = await claim(thread(), { env: { REMOTE: UNREACHABLE }, over: { access: 'write' } });
        expect(run.interrupted).toEqual([]);
        expect(run.completed[0]).toMatchObject({ status: 'failed', failureKind: 'runner_error' });
    });
});
