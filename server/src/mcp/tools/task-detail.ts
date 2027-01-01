import { z } from 'zod';
import { isSourceChanged, SOURCE_CHANGED_ANSWERS } from '../../db/jobs/source-changed.js';
import { judge, success } from '../result.js';
import { defineTool, READ_ONLY } from '../tool.js';
import {
    BOARD_STATUSES,
    BoardRunSchema,
    BoardStatusSchema,
    cut,
    MAX_TEXT_CHARS,
    ownRequirements,
    questionsOpen,
    RunStateSchema,
    stateOfRun,
    unfinishedWhileWaiting,
    waitsOnOwnRequest,
    type BoardRun,
    WaitingForSchema,
} from './run-state.js';
import { jobPath } from './runs.js';

const MAX_ID_CHARS = 64;
export const TaskIdInput = z.object({
    taskId: z
        .string()
        .min(1)
        .max(MAX_ID_CHARS)
        .describe("A task id (its root run), or the id of any run in the task's thread."),
});

/**
 * The thread read both tools stand on (`GET /api/jobs/:id/thread`, oldest run first). The board resolves any run of
 * the thread, and another organization's id is its own not-found. A status outside the board's vocabulary is kept as
 * text so `get_task_result` can say `inconclusive` instead of failing the whole read.
 */
const LenientRun = BoardRunSchema.extend({ status: z.string() });
export const Thread = z.object({ jobs: z.array(LenientRun).min(1) });
export type LenientRun = z.infer<typeof LenientRun>;

const known = (status: string): status is (typeof BOARD_STATUSES)[number] =>
    (BOARD_STATUSES as readonly string[]).includes(status);

const requirementsOf = (run: Pick<BoardRun, 'integrationRequirements'>) =>
    (run.integrationRequirements ?? []).map(({ provider, label, reason, source }) => ({
        provider,
        label,
        reason,
        source,
    }));

const RequirementView = z.object({
    provider: z.string(),
    label: z.string(),
    reason: z.enum(['missing', 'ambiguous', 'reconnect']),
    source: z.enum(['create', 'runtime']),
});

const PullRequestView = z.object({
    url: z.string(),
    number: z.number().nullable(),
    headBranch: z.string().nullable(),
    baseBranch: z.string().nullable(),
});
const pullRequestOf = (run: Pick<BoardRun, 'publication'>) =>
    run.publication?.prUrl
        ? {
              url: run.publication.prUrl,
              number: run.publication.prNumber ?? null,
              headBranch: run.publication.headBranch ?? null,
              baseBranch: run.publication.baseBranch ?? null,
          }
        : null;

/** The state of a head run in the shared vocabulary; a status the board does not define is `inconclusive`. */
export const stateOf = (run: Pick<LenientRun, 'status' | 'questions' | 'integrationRequirements'>) =>
    known(run.status)
        ? stateOfRun({
              status: run.status,
              questionOpen: questionsOpen(run),
              integrationOpen: requirementsOf(run).length > 0,
          })
        : ('inconclusive' as const);

/** The task's state: the head run's, except that a task whose newest run waits for tasks it started has not finished. */
const taskStateOf = (head: LenientRun) => unfinishedWhileWaiting(stateOf(head), waitsOnOwnRequest(head));

/** The answers a waiting head still expects, for a one-line summary; zero when it does not wait. */
const answersOpen = (head: LenientRun): number =>
    waitsOnOwnRequest(head)
        ? (head.waitingFor ?? []).reduce(
              (n, w) => (w.requestId === head.requestId ? n + Math.max(0, w.expected - w.answered) : n),
              0
          )
        : 0;

/** The newest run is the task's present tense; the thread read is never empty (`min(1)`). */
export const headOf = (jobs: LenientRun[]): LenientRun => jobs.at(-1) as LenientRun;

export const getTask = defineTool({
    name: 'get_task',
    description:
        "Read one task (a thread of runs) by id, from any run of it: the head run's status and shared `state` (`running` while the newest run waits for tasks it started, see `waitingFor`), repo, branches, time markers, pull request, open questions and integration requirements, every run in order, and attachment metadata (name, type, size, hash; never content or links). Another organization's id is the board's not-found. For the verdict alone use get_task_result; for logs and gate output use investigate_job and read_job_log.",
    scope: 'factory:read',
    routes: [['GET', '/api/jobs/:id/thread']],
    annotations: READ_ONLY,
    input: TaskIdInput,
    output: z.object({
        taskId: z.string(),
        headRunId: z.string(),
        status: BoardStatusSchema,
        state: RunStateSchema,
        markedDone: z
            .boolean()
            .describe('True once a person declared the task done; a finished run is not marked done.'),
        command: z.string(),
        commandTruncated: z.boolean(),
        repo: z.string().nullable(),
        executor: z.string().nullable(),
        baseBranch: z.string().nullable(),
        mode: z.string().nullable(),
        author: z.string().nullable(),
        createdAt: z.string(),
        startedAt: z.string().nullable(),
        finishedAt: z.string().nullable(),
        waitReason: z.string().nullable(),
        /** Why a queued, never-started task is held by its executor's provider; its own field, not a workflow wait. */
        providerHold: z
            .object({
                reason: z.enum(['deactivated', 'not_allowed', 'key_rejected', 'budget_exhausted']),
                message: z.string(),
            })
            .nullable(),
        pullRequest: PullRequestView.nullable(),
        openQuestions: z.number(),
        integrationRequirements: z.array(RequirementView),
        waitingFor: z
            .array(WaitingForSchema)
            .describe(
                'The waits for several requests this task registered with await_children and has not ended: what each waits for, how many are answered, and its deadline. Empty when none.'
            ),
        hasTasksBelow: z
            .boolean()
            .describe('Whether any task was started below this task. The tasks below are not listed by this tool.'),
        runs: z.array(
            z.object({
                id: z.string(),
                followUpTo: z.string().nullable(),
                status: BoardStatusSchema,
                state: RunStateSchema,
                createdAt: z.string(),
                finishedAt: z.string().nullable(),
            })
        ),
        attachments: z.array(
            z.object({
                id: z.string(),
                runId: z.string(),
                name: z.string(),
                mediaType: z.string(),
                size: z.number(),
                sha256: z.string(),
                state: z.string(),
            })
        ),
    }),
    async run({ taskId }, ctx) {
        const judged = judge(
            await ctx.fetch({ method: 'GET', url: `${jobPath(taskId)}/thread` }),
            z.object({ jobs: z.array(BoardRunSchema).min(1) })
        );
        if (!judged.ok) return judged.tagged;
        const { jobs } = judged.data;
        const head = jobs.at(-1) as BoardRun;
        const own = ownRequirements(head, head);
        const command = cut(own.command, MAX_TEXT_CHARS);
        const data = {
            taskId: head.rootJobId,
            headRunId: head.id,
            status: head.status,
            state: unfinishedWhileWaiting(stateOf(own), waitsOnOwnRequest(head)),
            markedDone: head.doneAt !== null,
            command: command.text ?? '',
            commandTruncated: command.cut,
            repo: head.repo,
            executor: head.executor,
            baseBranch: head.baseBranch,
            mode: head.mode,
            author: head.author?.login ?? null,
            createdAt: jobs[0]?.createdAt ?? head.createdAt,
            startedAt: head.startedAt,
            finishedAt: head.finishedAt,
            waitReason: head.waitReason,
            providerHold: head.providerHold,
            pullRequest: pullRequestOf(head),
            openQuestions: (head.questions ?? []).filter((q) => q.status === 'pending' && q.answerable).length,
            integrationRequirements: requirementsOf(own),
            waitingFor: head.waitingFor ?? [],
            hasTasksBelow: head.hasTasksBelow ?? false,
            runs: jobs.map((run) => ({
                id: run.id,
                followUpTo: run.followUpTo,
                status: run.status,
                state: stateOf(ownRequirements(run, head)),
                createdAt: run.createdAt,
                finishedAt: run.finishedAt,
            })),
            attachments: jobs.flatMap((run) => (run.attachments ?? []).map((a) => ({ ...a, runId: run.id }))),
        };
        return {
            outcome: 'ok',
            result: success(
                data,
                `${data.taskId}: ${data.state}, ${jobs.length} runs${waitsOnOwnRequest(head) ? `, waiting for ${answersOpen(head)} answers of tasks it started` : ''}`
            ),
        };
    },
});

/** The newest time the board recorded on the head run: its own stamps and the questions asked or answered on it. */
const latestOf = (run: LenientRun): string => {
    const stamps = [
        run.finishedAt,
        run.startedAt,
        run.createdAt,
        ...(run.questions ?? []).flatMap((q) => [q.askedAt, q.answeredAt]),
    ].filter((t): t is string => t !== null && !Number.isNaN(Date.parse(t)));
    return stamps.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a), run.createdAt);
};

const CheckVerdict = z.enum(['passed', 'failed', 'incomplete']);

/** Every gate passed is `passed`; any failed is `failed`; anything still open or unknown is never a pass. */
const verdictOf = (gates: { status: string }[]): z.infer<typeof CheckVerdict> => {
    if (gates.some((g) => g.status === 'failed')) return 'failed';
    return gates.every((g) => g.status === 'passed') ? 'passed' : 'incomplete';
};

export const TaskResultSchema = z.object({
    taskId: z.string(),
    runId: z.string(),
    status: z.string(),
    state: RunStateSchema,
    outcome: z.enum(['final', 'in_progress', 'needs_attention', 'inconclusive']),
    waitingFor: z
        .array(WaitingForSchema)
        .optional()
        .describe(
            'Only while the newest run waits for tasks it started (await_children): what each wait waits for. The outcome is then in_progress, not final.'
        ),
    summary: z.string().optional(),
    sourceChanged: z
        .enum(SOURCE_CHANGED_ANSWERS)
        .optional()
        .describe(
            'Only for a subtask: whether the files it read changed while it ran, also when they were changed back (yes), not (no), or the check itself failed (unknown). Absent for any other task and until it ended.'
        ),
    pullRequest: PullRequestView.optional(),
    checks: z
        .object({
            verdict: CheckVerdict,
            gates: z.array(z.object({ name: z.string(), status: z.string(), exitCode: z.number().nullable() })),
        })
        .optional(),
    attention: z.object({ openQuestions: z.number(), integrationRequirements: z.array(RequirementView) }).optional(),
    error: z
        .object({
            kind: z.string().nullable(),
            cause: z.string().nullable(),
            exitCode: z.number().nullable(),
            message: z
                .string()
                .optional()
                .describe("The end of the run's output, where the driver writes why it failed (cut to its last part)."),
        })
        .optional(),
    updatedAt: z.string().describe('The newest time the board recorded on the head run, questions included.'),
});

/** The characters of a failed run's output `error.message` carries: its end, where the failure sentence is. */
const MAX_ERROR_MESSAGE_CHARS = 1000;

/** The kind, cause and exit code the board recorded, and the end of the output that says why in words. */
const errorOf = (head: LenientRun) => {
    const output = head.output?.trim() ?? '';
    const message = output.length > MAX_ERROR_MESSAGE_CHARS ? `…${output.slice(-MAX_ERROR_MESSAGE_CHARS)}` : output;
    return {
        kind: head.failureKind,
        cause: head.failureCause,
        exitCode: head.exitCode,
        ...(message === '' ? {} : { message }),
    };
};

/** The verified result of a task from its head run alone: what `get_task_result` and a settled `wait_task` both say. */
export const taskResultOf = (head: LenientRun) => {
    const waits = waitsOnOwnRequest(head);
    const state = taskStateOf(head);
    const integrationRequirements = requirementsOf(head);
    const openQuestions = (head.questions ?? []).filter((q) => q.status === 'pending' && q.answerable).length;
    const outcome = (
        {
            pending: 'in_progress',
            running: 'in_progress',
            succeeded: 'final',
            failed: 'final',
            cancelled: 'final',
            needs_attention: 'needs_attention',
            unreachable: 'inconclusive',
            inconclusive: 'inconclusive',
        } as const
    )[state];
    const summary = cut(head.summary, MAX_TEXT_CHARS).text;
    const pullRequest = pullRequestOf(head);
    const gates = (head.gates ?? []).map(({ name, status, exitCode }) => ({
        name,
        status,
        exitCode: exitCode ?? null,
    }));
    const failed = known(head.status) && (head.status === 'failed' || head.status === 'dead');
    const data = {
        taskId: head.rootJobId,
        runId: head.id,
        status: head.status,
        state,
        outcome,
        ...(waits ? { waitingFor: (head.waitingFor ?? []).filter((w) => w.requestId === head.requestId) } : {}),
        ...(summary === null ? {} : { summary }),
        ...(isSourceChanged(head.sourceChanged) ? { sourceChanged: head.sourceChanged } : {}),
        ...(pullRequest === null ? {} : { pullRequest }),
        ...(gates.length === 0 ? {} : { checks: { verdict: verdictOf(gates), gates } }),
        ...(state === 'needs_attention' ? { attention: { openQuestions, integrationRequirements } } : {}),
        ...(failed ? { error: errorOf(head) } : {}),
        updatedAt: latestOf(head),
    };
    return data;
};

export const getTaskResult = defineTool({
    name: 'get_task_result',
    description:
        "The verified outcome of one task, judged on its head run from the board's own records, never from logs: `state` in the shared vocabulary (pending, running, succeeded, failed, cancelled, needs_attention; a status the board does not define is inconclusive; a task whose newest run waits for tasks it started is running, its `outcome` in_progress and its `waitingFor` says what for), the run's summary, the pull request and branches, the gates as `checks` (a gate that is not known to have passed is never a pass), what a person must answer or connect, and for a failed run its kind, cause, exit code and `message`: the end of its output, where the reason is written. A field the board has no record of is absent. A read that cannot be confirmed is an inconclusive call, never a failed task. For detail use investigate_job.",
    scope: 'factory:read',
    routes: [['GET', '/api/jobs/:id/thread']],
    annotations: READ_ONLY,
    input: TaskIdInput,
    output: TaskResultSchema,
    async run({ taskId }, ctx) {
        const judged = judge(await ctx.fetch({ method: 'GET', url: `${jobPath(taskId)}/thread` }), Thread);
        if (!judged.ok) return judged.tagged;
        const data = taskResultOf(headOf(judged.data.jobs));
        return { outcome: 'ok', result: success(data, `${data.taskId}: ${data.state} (${data.status})`) };
    },
});
