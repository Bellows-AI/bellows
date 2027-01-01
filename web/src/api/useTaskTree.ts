import { isRecord } from '@factory-ai/core/guards';
import { useCallback, useEffect, useRef } from 'react';
import type { AnswerOutcome } from './answer-question.js';
import { isTerminal, type Job, type JobQuestion, type JobStatus, waitsForTasks } from './useJobs.js';
import { type PollOutcome, usePoll, type UsePoll } from './usePoll.js';

/** One wait of a task for the tasks it named; `taskId` is null when the awaited task was removed. */
export interface TreeWait {
    mode: 'all' | 'any';
    deadlineAt: string;
    requests: { taskId: string | null; answered: boolean }[];
}

/** One task of the tree, copied from the board's `TaskTreeNode` (server/src/db/jobs/job-store-tree.ts). */
export interface TreeNode {
    taskId: string;
    /** Null only for the task the read was asked about. */
    parentTaskId: string | null;
    title: string;
    kind: 'task' | 'subtask';
    repo: string | null;
    agent: string | null;
    executor: string | null;
    headRunId: string;
    status: JobStatus;
    cancelRequestedAt: string | null;
    doneAt: string | null;
    archivedAt: string | null;
    waitReason: string | null;
    waitTerminalReason: string | null;
    needsAnswer: boolean;
    open: boolean;
    waits: TreeWait[];
    /** Null: nothing reported, which is not zero. */
    tokens: number | null;
}

export interface TreeQuestion {
    taskId: string;
    title: string;
    jobId: string;
    question: JobQuestion;
}

/** What `GET /api/jobs/:id/tree` answers (`TaskTree` in server/src/db/jobs/job-store-tree.ts). */
export interface TaskTree {
    taskId: string;
    above: { taskId: string; title: string }[];
    total: number;
    counts: { open: number; questions: number; failed: number; finished: number };
    /** The task itself first, then the tasks below it that fit; `total` counts all of them. */
    tasks: TreeNode[];
    tokens: { used: number; reported: number };
    questions: { total: number; items: TreeQuestion[] };
}

/** A question is told by the run that asked it and its own id: the key of its form, so a poll never replaces a draft. */
export const treeQuestionKey = (item: TreeQuestion): string => `${item.jobId}:${item.question.id}`;

/** The identity of what is listed: the total and each listed question, so a swap of one for another shows. */
export const questionsBelowKey = (tree: TaskTree | null): string =>
    tree === null ? '' : `${tree.questions.total}:${tree.questions.items.map(treeQuestionKey).join(',')}`;

const STATUSES: readonly string[] = ['queued', 'running', 'succeeded', 'failed', 'dead', 'stopped'];
const QUESTION_STATUSES: readonly string[] = ['pending', 'answered', 'expired', 'closed'];

const isString = (value: unknown): value is string => typeof value === 'string';
const isNullableString = (value: unknown): boolean => value === null || isString(value);
const isCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isList = (value: unknown, each: (item: unknown) => boolean): boolean => Array.isArray(value) && value.every(each);

const isWait = (value: unknown): boolean =>
    isRecord(value) &&
    (value.mode === 'all' || value.mode === 'any') &&
    isString(value.deadlineAt) &&
    isList(
        value.requests,
        (request) => isRecord(request) && isNullableString(request.taskId) && typeof request.answered === 'boolean'
    );

const isNode = (value: unknown): value is TreeNode =>
    isRecord(value) &&
    isString(value.taskId) &&
    isNullableString(value.parentTaskId) &&
    isString(value.title) &&
    (value.kind === 'task' || value.kind === 'subtask') &&
    isNullableString(value.repo) &&
    isNullableString(value.agent) &&
    isNullableString(value.executor) &&
    isString(value.headRunId) &&
    isString(value.status) &&
    STATUSES.includes(value.status) &&
    isNullableString(value.cancelRequestedAt) &&
    isNullableString(value.doneAt) &&
    isNullableString(value.archivedAt) &&
    isNullableString(value.waitReason) &&
    isNullableString(value.waitTerminalReason) &&
    typeof value.needsAnswer === 'boolean' &&
    typeof value.open === 'boolean' &&
    isList(value.waits, isWait) &&
    (value.tokens === null || isCount(value.tokens));

const isAskedQuestion = (value: unknown): boolean =>
    isRecord(value) &&
    isString(value.question) &&
    isString(value.header) &&
    typeof value.multiSelect === 'boolean' &&
    isList(value.options, (option) => isRecord(option) && isString(option.label));

const isQuestion = (value: unknown): value is JobQuestion =>
    isRecord(value) &&
    isString(value.id) &&
    typeof value.attempt === 'number' &&
    isList(value.questions, isAskedQuestion) &&
    isString(value.status) &&
    QUESTION_STATUSES.includes(value.status) &&
    typeof value.answerable === 'boolean' &&
    (value.answers === null || isRecord(value.answers)) &&
    (value.answeredBy === null || isRecord(value.answeredBy)) &&
    isString(value.askedAt) &&
    isNullableString(value.answeredAt);

const isTreeQuestion = (value: unknown): value is TreeQuestion =>
    isRecord(value) &&
    isString(value.taskId) &&
    isString(value.title) &&
    isString(value.jobId) &&
    isQuestion(value.question);

/** Every field the tile and the questions below read, nested lists and statuses included: a body that fails is a failed read. */
export function isTaskTree(body: unknown): body is TaskTree {
    if (!isRecord(body)) return false;
    const { counts, tokens, questions } = body;
    return (
        isString(body.taskId) &&
        isList(body.above, (step) => isRecord(step) && isString(step.taskId) && isString(step.title)) &&
        isCount(body.total) &&
        isRecord(counts) &&
        isCount(counts.open) &&
        isCount(counts.questions) &&
        isCount(counts.failed) &&
        isCount(counts.finished) &&
        isList(body.tasks, isNode) &&
        (body.tasks as unknown[]).length > 0 &&
        isRecord(tokens) &&
        isCount(tokens.used) &&
        isCount(tokens.reported) &&
        isRecord(questions) &&
        isCount(questions.total) &&
        isList(questions.items, isTreeQuestion)
    );
}

const ACTIVE_POLL_MS = 5_000;
const REST_POLL_MS = 15_000;

/** Whether anything in the tree can still change by itself: an unfinished run, a wait or an open question. */
export function treeMoves(tree: TaskTree): boolean {
    return (
        tree.questions.total > 0 ||
        tree.tasks.some((node) => !isTerminal(node.status) || node.waits.length > 0 || node.needsAnswer)
    );
}

/**
 * The next read: soon while anything moves or the last read failed, slowly in a hidden tab or while tasks below all
 * rest, never once the task has ended and nothing is below it (a follow-up restarts it through `restartKey`).
 */
export function nextTreeDelay(outcome: PollOutcome<TaskTree>, hidden: boolean): number | null {
    if (outcome.kind !== 'ok') return hidden ? REST_POLL_MS : ACTIVE_POLL_MS;
    const tree = outcome.value;
    if (treeMoves(tree)) return hidden ? REST_POLL_MS : ACTIVE_POLL_MS;
    return tree.total > 0 ? REST_POLL_MS : null;
}

/**
 * The tree of the thread rooted at `rootId`: the tasks below it, their waits, the open questions of all of them and the
 * tokens. `restartKey` is the newest run's id and status, so a follow-up starts a stopped chain again. A failed read keeps
 * the last good tree beside its error (`usePoll`); a body that fails `isTaskTree` is a failed read.
 */
export function useTaskTree(rootId: string | null, restartKey: string | null): UsePoll<TaskTree> {
    return usePoll<TaskTree>(rootId === null ? null : `/api/jobs/${rootId}/tree`, {
        remember: true,
        guard: (body): body is TaskTree => isTaskTree(body),
        malformed: 'The tasks below could not be read.',
        verb: 'Could not read the tasks below',
        refetchOnVisible: true,
        restartKey,
        next: nextTreeDelay,
    });
}

/**
 * The thread follows the tree: a coordinator started by a wake, a wait or a question shows up without a reload. When
 * the task's own node names a head run the page does not hold, the thread is read again. The effect hangs on the two
 * run ids only, never on the tree object.
 */
export function useThreadFollowsTree(
    tree: TaskTree | null,
    jobs: readonly Job[] | null,
    refreshThread: () => void
): void {
    const headRunId = tree?.tasks[0]?.headRunId ?? null;
    const onPage = headRunId !== null && jobs?.some((job) => job.id === headRunId) === true;
    const newest = jobs?.[jobs.length - 1]?.id ?? null;
    useEffect(() => {
        if (headRunId !== null && newest !== null && !onPage) refreshThread();
        // `refreshThread` is a stable callback of the thread poll; the effect restarts on the two ids.
    }, [headRunId, newest]);
}

/** The key that restarts the poll: the newest run's id and status. */
export const treeRestartKey = (jobs: readonly Job[] | null): string | null => {
    const latest = jobs?.[jobs.length - 1];
    return latest === undefined ? null : `${latest.id}:${latest.status}`;
};

/**
 * The page's whole use of the tree: the poll, the thread that follows it, and the answer of a question below. An answer
 * settles on the run that asked, then reads the tree again; one that lands after the page moved to another task
 * touches nothing there.
 */
export function useTreeOfThread({
    id,
    jobs,
    refreshThread,
    answerQuestion,
}: {
    id: string | null;
    jobs: readonly Job[] | null;
    refreshThread: () => void;
    answerQuestion: (jobId: string, questionId: string, answers: Record<string, string>) => Promise<AnswerOutcome>;
}) {
    const tree = useTaskTree(jobs?.[0]?.id ?? null, treeRestartKey(jobs));
    useThreadFollowsTree(tree.data, jobs, refreshThread);
    const current = useRef(id);
    current.current = id;
    const { refresh } = tree;
    const answerBelow = useCallback(
        async (jobId: string, questionId: string, answers: Record<string, string>) => {
            const outcome = await answerQuestion(jobId, questionId, answers);
            if (outcome.state !== 'failed' && current.current === id) refresh();
            return outcome;
        },
        [answerQuestion, id, refresh]
    );
    return {
        tree,
        answerBelow,
        belowKey: questionsBelowKey(tree.data),
        // The thread says whether anything is below the task, so the tile's place is held whether or not it waits.
        belowExpected: jobs?.some((job) => waitsForTasks(job) || job.hasTasksBelow === true) === true,
    };
}
