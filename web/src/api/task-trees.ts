import type { JobStatus } from './useJobs.js';
import type { TaskListResponse, TaskNavigation, TaskSummary } from './useTasks.js';

/**
 * The client's copy of `GET /api/tasks?view=tree`: the task list as trees, the tasks below a task inside its row. Copied
 * rather than imported, and checked by ONE guard for the whole answer: a malformed answer is a failed read, so the last
 * rows stay under the warning instead of a list that lies ("0 below", "nothing asks", a flat list shown as single tasks).
 */

export type TaskTreeState = 'running' | 'review' | 'past' | 'archived';

/** The top task itself, as the flat list sent it, and the state of its whole tree. */
export interface TaskTreeItem extends TaskSummary {
    state: TaskTreeState;
    /** Any task of the tree has an open question. */
    asks: boolean;
    /** The newest activity anywhere in the tree: the time the row is sorted and grouped by. */
    treeActivityAt: string;
}

/** One task below a top task: the title, never its command. */
export interface TaskTreeLine {
    id: string;
    parentTaskId: string;
    title: string;
    repo: string | null;
    status: JobStatus;
    cancelRequestedAt: string | null;
    doneAt: string | null;
    archivedAt: string | null;
    waitReason: string | null;
    waitTerminalReason: string | null;
    waitsForTasks: boolean;
    needsAnswer: boolean;
    activityAt: string;
    /** Behind "Show N finished": nothing in its branch is open or a shown match. */
    finished: boolean;
}

export interface TaskTreeRow extends TaskTreeItem {
    /** `lines` are in display order, a parent before its child; the totals count every task below, sent or not. */
    below: { total: number; finished: number; asking: number; lines: TaskTreeLine[] };
}

const STATUSES: readonly string[] = ['queued', 'running', 'succeeded', 'failed', 'dead', 'stopped'];
const TREE_STATES: readonly string[] = ['running', 'review', 'past', 'archived'];

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isNullableText = (value: unknown): boolean => value === null || isText(value);

function isLine(value: unknown): value is TaskTreeLine {
    return (
        isObject(value) &&
        isText(value.id) &&
        isText(value.parentTaskId) &&
        isText(value.title) &&
        isNullableText(value.repo) &&
        isText(value.status) &&
        STATUSES.includes(value.status) &&
        isNullableText(value.cancelRequestedAt) &&
        isNullableText(value.doneAt) &&
        isNullableText(value.archivedAt) &&
        isNullableText(value.waitReason) &&
        isNullableText(value.waitTerminalReason) &&
        typeof value.waitsForTasks === 'boolean' &&
        typeof value.needsAnswer === 'boolean' &&
        isText(value.activityAt) &&
        typeof value.finished === 'boolean'
    );
}

/** An author as the inbox draws it: a person with a login, or none. */
function isAuthor(value: unknown): boolean {
    return (
        value === null ||
        (isObject(value) &&
            isText(value.id) &&
            isText(value.login) &&
            isNullableText(value.name) &&
            isNullableText(value.avatarUrl))
    );
}

const TITLE_ORIGINS: readonly string[] = ['user', 'agent'];

/** Every field of a top task that the inbox and the side navigation read. */
function isItem(value: unknown): value is TaskTreeItem {
    return (
        isObject(value) &&
        isText(value.id) &&
        isText(value.command) &&
        isNullableText(value.title) &&
        (value.titleOrigin === null || (isText(value.titleOrigin) && TITLE_ORIGINS.includes(value.titleOrigin))) &&
        isText(value.status) &&
        STATUSES.includes(value.status) &&
        isNullableText(value.cancelRequestedAt) &&
        isNullableText(value.doneAt) &&
        isNullableText(value.archivedAt) &&
        isNullableText(value.repo) &&
        isNullableText(value.executor) &&
        isAuthor(value.author) &&
        isNullableText(value.activity) &&
        isNullableText(value.summary) &&
        isNullableText(value.waitReason) &&
        isNullableText(value.waitingSince) &&
        isNullableText(value.waitTerminalReason) &&
        typeof value.needsAnswer === 'boolean' &&
        typeof value.waitsForTasks === 'boolean' &&
        isText(value.createdAt) &&
        isText(value.activityAt) &&
        isText(value.state) &&
        TREE_STATES.includes(value.state) &&
        typeof value.asks === 'boolean' &&
        isText(value.treeActivityAt)
    );
}

function isRow(value: unknown): value is TaskTreeRow {
    if (!isItem(value)) return false;
    const below = (value as unknown as { below: unknown }).below;
    return (
        isObject(below) &&
        isCount(below.total) &&
        isCount(below.finished) &&
        isCount(below.asking) &&
        Array.isArray(below.lines) &&
        below.lines.every(isLine)
    );
}

function isNavigation(value: unknown): value is TaskNavigation {
    if (!isObject(value) || !isObject(value.counts)) return false;
    const { running, review, past, archived } = value.counts;
    if (![running, review, past, archived].every(isCount)) return false;
    if (!Array.isArray(value.running) || !value.running.every(isItem)) return false;
    if (!Array.isArray(value.review) || !value.review.every(isItem)) return false;
    const open = value.open;
    return open === null || (isObject(open) && isItem(open.tree) && (open.line === null || isLine(open.line)));
}

/**
 * Whether `value` is the whole answer of a tree read: counts, previews, the open task, `asking` (null on a page read with
 * a cursor) and the page, with every nested line. A flat answer, one without `below`, a line without a status: not an answer.
 */
export function isTaskTreeListResponse(value: unknown): value is TaskListResponse {
    if (!isObject(value) || !isNavigation(value.navigation) || !isObject(value.page)) return false;
    const { items, nextCursor } = value.page;
    if (!Array.isArray(items) || !items.every(isRow) || !isNullableText(nextCursor)) return false;
    const asking = value.asking;
    if (asking === null) return true;
    return isObject(asking) && isCount(asking.total) && Array.isArray(asking.items) && asking.items.every(isRow);
}
