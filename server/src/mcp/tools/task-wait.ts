import { z } from 'zod';
import {
    boundedWait,
    effectiveBudgetSeconds,
    WAIT_BUDGET_DEFAULT_S,
    WAIT_BUDGET_MAX_S,
    WAIT_HEADROOM_S,
    type Hold,
} from '../bounded-wait.js';
import { inconclusive, judge, success, type Tagged } from '../result.js';
import { defineTool, READ_ONLY } from '../tool.js';
import type { BOARD_STATUSES } from './run-state.js';
import { jobPath } from './runs.js';
import { headOf, TaskResultSchema, Thread, taskResultOf } from './task-detail.js';

/** The board's settle long-poll (`GET /api/jobs/:id?waitFor=terminal`): why it returned, and the head it looked at. */
const Settle = z.object({
    result: z.enum(['terminal', 'parked', 'question', 'timeout']),
    rootJobId: z.string(),
    headJobId: z.string(),
    headStatus: z.string(),
    waitReason: z
        .string()
        .nullish()
        .transform((v) => v ?? null),
});

/** What one task of a call reads. `timeout` is a task that is not settled (still going, or never claimed). */
export const WAIT_RESULTS = ['succeeded', 'failed', 'cancelled', 'needs_attention', 'timeout'] as const;
type WaitResult = (typeof WAIT_RESULTS)[number];

/** What the call as a whole reads: the condition is met, a task waits for somebody, or the budget ran out. */
export const WAIT_CALL_RESULTS = ['done', 'needs_attention', 'timeout'] as const;
export const WAIT_MODES = ['all', 'any'] as const;
type WaitMode = (typeof WAIT_MODES)[number];

/** Most tasks one call names: each open one holds a poll, and the board reads the database four times a second for it. */
export const WAIT_TASKS_MAX = 10;
/** The longest hold of one round when several tasks are asked at once, so `any` never waits for the slowest poll. */
export const WAIT_MULTI_HOLD_MAX_S = 2;
const MAX_ID_CHARS = 64;

/**
 * What a settled head's board status is called to the caller: the same table as `bellows job wait` (`cli/src/run.ts`,
 * `terminalOutcome`), pinned by `mcp.bounded-wait.test.ts`. It reads the status alone: an integration requirement
 * does not change it (the answer carries `attention` beside it), and only a board `parked` or `question` answer is
 * `needs_attention`. A head still `queued` or `running` is not settled, so the wait goes on with it.
 */
export const WAIT_RESULT_OF_STATUS: Record<(typeof BOARD_STATUSES)[number], Exclude<WaitResult, 'timeout'> | null> = {
    queued: null,
    running: null,
    succeeded: 'succeeded',
    failed: 'failed',
    dead: 'failed',
    stopped: 'cancelled',
};

/** A poll that settled, and the head as the thread read it right after. */
interface Settled {
    readonly waitReason: string | null;
    readonly data: ReturnType<typeof taskResultOf>;
    readonly result: Exclude<WaitResult, 'timeout'>;
}

/** What the call knows of one task: how it settled, or where it was last seen. */
interface TaskState {
    readonly id: string;
    settled: Settled | null;
    seen: { taskId: string; runId: string; status: string } | null;
}

/** The verdict of one head read from the thread, or the stop the read ended in. */
type Reread =
    | { readonly kind: 'head'; readonly settled: Settled | null }
    | { readonly kind: 'stop'; readonly tagged: Tagged };

/** A stop of one task of several names it, so a caller who waits on ten knows which read could not be confirmed. */
const named = (id: string, tagged: Tagged): Tagged => {
    if (tagged.outcome !== 'inconclusive') return tagged;
    const reason = (tagged.result.structuredContent as { reason?: unknown } | undefined)?.reason;
    return {
        outcome: 'inconclusive',
        result: inconclusive(`${id}: ${typeof reason === 'string' ? reason : 'unreadable'}`),
    };
};

const conditionOf = (tasks: readonly TaskState[], mode: WaitMode): (typeof WAIT_CALL_RESULTS)[number] | null => {
    if (tasks.some((t) => t.settled?.result === 'needs_attention')) return 'needs_attention';
    const settled = tasks.filter((t) => t.settled !== null).length;
    return (mode === 'all' ? settled === tasks.length : settled > 0) ? 'done' : null;
};

export const waitTask = defineTool({
    name: 'wait_task',
    description: `Wait, for at most budgetSeconds (default ${WAIT_BUDGET_DEFAULT_S}, never more than ${WAIT_BUDGET_MAX_S}), for one or several tasks (taskIds, at most ${WAIT_TASKS_MAX}) until their head runs settle: mode \`all\` (default) answers when every task has settled, \`any\` as soon as one has. \`tasks\` has one entry per task in your order, each with its verified result: \`result\` is succeeded, failed (failed or dead), cancelled (stopped), needs_attention (parked on a workflow wait, or the running head waits on an unanswered agent question; an open integration requirement does not change the result, it is reported beside it as \`attention\`) or timeout (not settled). The call's own \`result\` is done (the condition is met), needs_attention (one of the tasks waits for somebody: this ends the call in both modes; deal with that task, or call wait_task again for the other tasks only, since a call that names it again answers at once) or timeout. A timeout is not a failure: the tasks are still going, or were never claimed; call wait_task again. A read that cannot be confirmed (including a replica lost mid-wait) is an inconclusive call that names the task, never a failed task; call again. About ${WAIT_HEADROOM_S} seconds of the budget are kept for the answer. Progress is reported between holds when the client sent a progress token. The run that waits keeps its slot on a runner: a subtask it started uses that slot and is never starved by the wait, but a task it created with create_task and waits for can be. Use await_children instead and end the run; the wake continues it and frees the slot.`,
    scope: 'factory:read',
    routes: [
        ['GET', '/api/jobs/:id'],
        ['GET', '/api/jobs/:id/thread'],
    ],
    annotations: READ_ONLY,
    input: z.object({
        taskIds: z
            .array(
                z
                    .string()
                    .min(1)
                    .max(MAX_ID_CHARS)
                    .describe("A task id (its root run), or the id of any run in the task's thread.")
            )
            .min(1)
            .max(WAIT_TASKS_MAX)
            .refine((ids) => new Set(ids).size === ids.length, 'taskIds must be different')
            .describe(`One to ${WAIT_TASKS_MAX} different tasks.`),
        mode: z
            .enum(WAIT_MODES)
            .optional()
            .describe('`all` (default): every task settled. `any`: the first that settles.'),
        budgetSeconds: z
            .number()
            .positive()
            .optional()
            .describe(
                `Seconds to wait, default ${WAIT_BUDGET_DEFAULT_S}; a larger value is cut to ${WAIT_BUDGET_MAX_S}.`
            ),
    }),
    output: z.object({
        result: z.enum(WAIT_CALL_RESULTS),
        tasks: z.array(
            TaskResultSchema.partial().extend({
                result: z.enum(WAIT_RESULTS),
                taskId: z.string(),
                waitReason: z.string().nullable().optional(),
            })
        ),
        budgetSeconds: z.number().describe('The budget that applied, after the maximum.'),
    }),
    async run({ taskIds, mode: requestedMode, budgetSeconds: requested }, ctx) {
        const mode: WaitMode = requestedMode ?? 'all';
        const budgetSeconds = effectiveBudgetSeconds(requested ?? WAIT_BUDGET_DEFAULT_S);
        const tasks: TaskState[] = taskIds.map((id) => ({ id, settled: null, seen: null }));

        /** The head as the thread has it now, not a poll's snapshot: a retry or follow-up in between changes it. */
        const reread = async (
            task: TaskState,
            poll: 'terminal' | 'parked' | 'question',
            waitReason: string | null
        ): Promise<Reread> => {
            const read = judge(await ctx.fetch({ method: 'GET', url: `${jobPath(task.id)}/thread` }), Thread);
            if (!read.ok) return { kind: 'stop', tagged: named(task.id, read.tagged) };
            const head = headOf(read.data.jobs);
            task.seen = { taskId: head.rootJobId, runId: head.id, status: head.status };
            if (!Object.hasOwn(WAIT_RESULT_OF_STATUS, head.status)) {
                return {
                    kind: 'stop',
                    tagged: {
                        outcome: 'inconclusive',
                        result: inconclusive(`${task.id}: the settled head reads ${head.status}`),
                    },
                };
            }
            // A parked or question poll is settled whatever the head reads: the board answers a parked one for an
            // open workflow wait even while the head is queued or running, and a question one while the head runs,
            // and answering `open` there would re-poll into the same answer without holding. Only a terminal poll
            // whose head has since moved on is waited on again.
            // A newest run that only registered a wait for others has not finished the task, whatever its status word.
            const waits = (head.waitingFor ?? []).some((w) => w.requestId === head.requestId);
            const result =
                poll === 'terminal'
                    ? waits
                        ? null
                        : WAIT_RESULT_OF_STATUS[head.status as keyof typeof WAIT_RESULT_OF_STATUS]
                    : 'needs_attention';
            return {
                kind: 'head',
                settled: result === null ? null : { waitReason, data: taskResultOf(head), result },
            };
        };

        /** One long-poll of one open task; a settled poll is read again before it counts. */
        const pollOne = async (task: TaskState, seconds: number): Promise<Tagged | null> => {
            const polled = judge(
                await ctx.fetch({ method: 'GET', url: `${jobPath(task.id)}?waitFor=terminal&timeout=${seconds}` }),
                Settle
            );
            if (!polled.ok) return named(task.id, polled.tagged);
            const poll = polled.data;
            if (poll.result === 'timeout') {
                task.seen = { taskId: poll.rootJobId, runId: poll.headJobId, status: poll.headStatus };
                return null;
            }
            const head = await reread(task, poll.result, poll.waitReason);
            if (head.kind === 'stop') return head.tagged;
            task.settled = head.settled;
            return null;
        };

        /** The first stop of any of the polls, as soon as it is known; null when every one ended without. */
        const pollAll = (open: readonly TaskState[], seconds: number): Promise<Tagged | null> =>
            new Promise((resolve, reject) => {
                let left = open.length;
                for (const task of open) {
                    pollOne(task, seconds).then((stop) => {
                        left -= 1;
                        if (stop !== null) resolve(stop);
                        else if (left === 0) resolve(null);
                    }, reject);
                }
            });

        /** A task that settled in an earlier hold is read again before the call answers: a retry makes it open. */
        const confirm = async (earlier: readonly TaskState[]): Promise<Tagged | null> => {
            for (const task of earlier) {
                const head = await reread(task, 'terminal', null);
                if (head.kind === 'stop') return head.tagged;
                task.settled = head.settled;
            }
            return null;
        };

        const end = await boundedWait<(typeof WAIT_CALL_RESULTS)[number]>({
            budgetSeconds,
            now: ctx.now,
            signal: ctx.signal,
            hold: async (seconds): Promise<Hold<(typeof WAIT_CALL_RESULTS)[number]>> => {
                const earlier = tasks.filter((t) => t.settled !== null);
                const open = tasks.filter((t) => t.settled === null);
                const stop = await pollAll(
                    open,
                    tasks.length === 1 ? seconds : Math.min(seconds, WAIT_MULTI_HOLD_MAX_S)
                );
                if (stop !== null) return { kind: 'stop', tagged: stop };
                if (conditionOf(tasks, mode) === null) return { kind: 'open' };
                const unconfirmed = await confirm(earlier);
                if (unconfirmed !== null) return { kind: 'stop', tagged: unconfirmed };
                const met = conditionOf(tasks, mode);
                return met === null ? { kind: 'open' } : { kind: 'settled', value: met };
            },
            progress: (elapsed, total) =>
                ctx.progress(
                    elapsed,
                    total,
                    `waiting on ${tasks.map((t) => t.seen?.runId ?? t.id).join(', ')}: ${tasks.filter((t) => t.settled !== null).length} of ${tasks.length} settled`
                ),
        });
        if (end.kind === 'stopped') return end.tagged;
        if (end.kind === 'aborted') return { outcome: 'inconclusive', result: inconclusive('aborted') };
        // A timeout answers what the board has now: a task that settled early is read again, and one that cannot be read is inconclusive.
        const unconfirmed = end.kind === 'timeout' ? await confirm(tasks.filter((t) => t.settled !== null)) : null;
        if (unconfirmed !== null) return unconfirmed;
        const call = end.kind === 'timeout' ? 'timeout' : end.value;
        const entries = tasks.map((t) =>
            t.settled !== null
                ? { ...t.settled.data, result: t.settled.result, waitReason: t.settled.waitReason }
                : {
                      result: 'timeout' as const,
                      taskId: t.seen?.taskId ?? t.id,
                      ...(t.seen ? { runId: t.seen.runId, status: t.seen.status } : {}),
                  }
        );
        const settledCount = tasks.filter((t) => t.settled !== null).length;
        return {
            outcome: 'ok',
            result: success(
                { result: call, tasks: entries, budgetSeconds },
                call === 'timeout'
                    ? `${settledCount} of ${tasks.length} tasks settled when the wait ended; call wait_task again`
                    : `${call}: ${settledCount} of ${tasks.length} tasks settled (${mode})`
            ),
        };
    },
});
