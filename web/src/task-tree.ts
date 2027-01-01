import type { Job, JobStatus } from './api/useJobs.js';
import type { TaskTreeItem, TaskTreeLine } from './api/task-trees.js';
import type { TaskNavigation } from './api/useTasks.js';

/**
 * The pure half of the task UI, shared by the sidenav preview, the inbox rows and the detail
 * view: how a task is titled, how its state is labelled, and what the sidenav's five-row preview
 * holds. The thread grouping this file used to do browser-side (`taskSections`) is gone — the
 * server's task-summary read model answers one row per task with the head's state already
 * resolved, and `useTasks` is the single poll that serves it.
 */

/**
 * What the status dot of a task shows: the NEWEST run's state — the conversation's present
 * tense. The server derives it; this is only the rendering shape the dot and the label share.
 */
export interface TaskStatus {
    status: JobStatus | null;
    cancelRequestedAt: string | null;
    doneAt: string | null;
    /**
     * The thread's durable PR-review wait (206), straight off the structured `waitReason` /
     * `waitTerminalReason` contract — never inferred from output text or a workflow node name.
     * An open wait (`waitReason` set, `waitTerminalReason` still null) reads as waiting; once
     * `waitTerminalReason` is set the wait is over and carries no special weight here.
     */
    waitReason: string | null;
    waitTerminalReason: string | null;
    /** Whether any run of the thread holds a question a member can still answer. */
    needsAnswer?: boolean;
    /** Whether the thread has a pending wait for other tasks (210); absent, as from an older board, is false. */
    waitsForTasks?: boolean;
}

/** An OPEN PR-review wait: the reason set, no terminal reason yet. */
const reviewWaitOpen = (status: TaskStatus): boolean =>
    status.waitReason !== null && status.waitTerminalReason === null;

/** A terminal verdict's label, with the wait's bounded reason appended once it has one. */
const withWaitReason = (status: TaskStatus, label: string): string =>
    status.waitTerminalReason !== null ? `${label} · ${status.waitTerminalReason}` : label;

/** A success whose review wait ended names that outcome — "Review timed out" — instead of the bare verdict. */
const reviewLabel = (status: TaskStatus): string =>
    status.waitTerminalReason !== null ? `Review ${status.waitTerminalReason}` : 'Succeeded';

/** A task's state as one word — the precedence the label and the dot share. */
export type TaskTone =
    | 'answer'
    | 'queued'
    | 'running'
    | 'stopping'
    | 'waiting'
    | 'review'
    | 'failed'
    | 'stopped'
    | 'done'
    | 'none';

/**
 * The ONE status precedence, first match wins: no run → `none`; a question the agent is blocked
 * on → `answer`, ahead of the run it holds; a live run → `running` /
 * `stopping`; a task the user closed → `done`; an OPEN PR-review wait (206) → `waiting`; `queued`; a pending wait
 * for other tasks (210) → `waiting`, so a coordinator whose last run ended is no verdict yet; then the terminal verdicts the user has not closed yet (`review` for a success, `failed` for
 * failed/dead, `stopped`).
 *
 * `running` stays the loudest state — the contract never expects a run and a wait at once, and a
 * stray wait must not paint an executing task as idle. Closure outranks an open wait: once the
 * user has marked the task done, a wait the board has not settled yet must not keep it reading as
 * blocked on a human. A wait that has gone terminal carries no special weight here.
 */
export function taskTone(status: TaskStatus): TaskTone {
    if (status.status === null) return 'none';
    if (status.needsAnswer === true) return 'answer';
    if (status.status === 'running') return status.cancelRequestedAt !== null ? 'stopping' : 'running';
    if (status.doneAt !== null) return 'done';
    if (reviewWaitOpen(status)) return 'waiting';
    if (status.status !== 'queued' && status.waitsForTasks === true) return 'waiting';
    switch (status.status) {
        case 'queued':
            return 'queued';
        case 'succeeded':
            return 'review';
        case 'failed':
        case 'dead':
            return 'failed';
        case 'stopped':
            return 'stopped';
    }
}

/**
 * The visible status label: workflow state and execution result as TEXT, never color alone —
 * the dot is supplementary. A lookup on `taskTone`, so the label and the dot never disagree:
 * Running / Stopping / Done / Waiting for review / Queued / Waiting for tasks, then the terminal verdicts in one short
 * word. `dead` (the board's verdict for a worker that vanished) reads as the failure it is. A
 * terminal wait's reason is kept: it rides beside a failure or stop and replaces a success's word
 * ("Review timed out").
 */
export function taskStatusLabel(status: TaskStatus): string {
    switch (taskTone(status)) {
        case 'none':
            return '—';
        case 'answer':
            return 'Needs answer';
        case 'running':
            return 'Running';
        case 'stopping':
            return 'Stopping';
        case 'done':
            return 'Done';
        case 'waiting':
            return reviewWaitOpen(status) ? 'Waiting for review' : 'Waiting for tasks';
        case 'queued':
            return 'Queued';
        case 'review':
            return reviewLabel(status);
        case 'failed':
            return withWaitReason(status, 'Failed');
        case 'stopped':
            return withWaitReason(status, 'Stopped');
    }
}

/**
 * Whether the status is a plain success whose label may leave the eye: a task marked done, or a
 * success with no terminal wait reason. Anything else — a failure, a question, a wait that ended
 * badly, a state we cannot name — keeps its label visible.
 */
export function isPlainSuccess(status: TaskStatus): boolean {
    const tone = taskTone(status);
    return tone === 'done' || (tone === 'review' && status.waitTerminalReason === null);
}

/**
 * A task's live summary — what the agent is doing right now — for the nav and the top of the
 * task view: the head run's `runtime.activity` line, and only while that run is running. A
 * parked or finished run's last activity is a stale line that would lie about a run no longer
 * going.
 *
 * Takes the thread as a list, because the detail page holds the WHOLE chain from its own poll —
 * the head of a summary row's chain is already resolved server-side and rides the row itself.
 */
export function taskSummary(id: string, jobs: readonly Job[] | null): string | null {
    if (jobs === null) return null;
    const named = jobs.find((job) => job.id === id);
    if (named === undefined) return null;
    // The newest member: highest createdAt, id as tie-break — the board's own ordering.
    let head: Job | undefined;
    for (const job of jobs) {
        if (job.rootJobId !== named.rootJobId) continue;
        if (
            head === undefined ||
            job.createdAt > head.createdAt ||
            (job.createdAt === head.createdAt && job.id > head.id)
        ) {
            head = job;
        }
    }
    if (head === undefined || head.status !== 'running') return null;
    const activity = head.runtime?.activity ?? null;
    return activity !== null && activity.trim() !== '' ? activity : null;
}

/** Whether the detail page's thread holds a question a member can still answer. */
export const threadNeedsAnswer = (jobs: readonly Job[]): boolean =>
    jobs.some((job) => job.questions.some((question) => question.answerable));

/** Each tone's dot class; `''` is the plain dot. The one source for the sidebar, the inbox and `TaskStatus`. */
const DOT_CLASS: Record<TaskTone, string> = {
    none: '',
    answer: 'sidenav-dot-review',
    running: 'sidenav-dot-running',
    stopping: 'sidenav-dot-stopping',
    done: 'sidenav-dot-done',
    waiting: 'sidenav-dot-paused',
    queued: 'sidenav-dot-paused',
    review: 'sidenav-dot-review',
    failed: 'sidenav-dot-failed',
    stopped: '',
};

/**
 * What the dot beside a task wears, a lookup on `taskTone`: a live run breathes, a queued or
 * review-waiting one holds grey, a success the user has not closed is accent blue (their turn),
 * a failed/dead one is red, and a done task is solid green — even while its review wait is still
 * open. A stopped task stays on the plain dot — the user ended that turn themselves, and neither
 * a failure's red nor a done task's green would say that.
 */
export const toneDotClass = (tone: TaskTone): string => DOT_CLASS[tone];

export function taskDotClass(status: TaskStatus): string {
    return toneDotClass(taskTone(status));
}

/** The sidenav's preview: the top tasks chosen, how many review trees did not fit, and the open nested task. */
export interface SidenavPreview {
    rows: TaskTreeItem[];
    /** counts.review minus the review trees shown — zero means every review tree is visible. */
    moreReview: number;
    /** The open task when it is nested below one of `rows`: it stands directly below that row. */
    child: TaskTreeLine | null;
}

const PREVIEW_ROWS = 5;
const PREVIEW_RUNNING = 3;

/**
 * Which tasks the compact sidenav preview shows, from the org-wide navigation alone — a pure
 * selection, tested here and rendered verbatim: top tasks only (the previews are trees, one that asks first),
 * up to 3 running first, the remaining slots filled with the newest needs-review, five rows total, never Past. A
 * task the member is LOOKING at stays visible: if the open task, or the top task of the tree it is nested in, is running
 * or in review but outside the five chosen rows, its tree is injected and the last non-active row evicted to make room;
 * a past or archived tree is not listed. A nested open task stands below its top task. Whatever review trees did not
 * fit collapse into the `+N more need review` summary the caller renders.
 */
export function sidenavPreview(navigation: TaskNavigation | null, activeId: string | null): SidenavPreview {
    if (navigation === null) return { rows: [], moreReview: 0, child: null };
    const running = navigation.running.slice(0, PREVIEW_RUNNING);
    const reviewSlots = PREVIEW_ROWS - running.length;
    const review = navigation.review.slice(0, reviewSlots);
    const rows = [...running, ...review];
    // An answer's open task counts only while the page it was asked for is the current one.
    const open = navigation.askedOpen === activeId ? navigation.open : null;
    const openTop = open?.tree.id ?? activeId;

    if (openTop !== null && !rows.some((task) => task.id === openTop)) {
        const live = (task: TaskTreeItem) => task.state === 'running' || task.state === 'review';
        const active =
            open !== null && live(open.tree)
                ? open.tree
                : [...navigation.running, ...navigation.review].find((task) => task.id === openTop);
        if (active !== undefined) {
            // Evict from the end, never the active row itself (it is not among them yet).
            if (rows.length >= PREVIEW_ROWS) rows.pop();
            rows.push(active);
        }
    }
    // Counted by id and state from the rows that survived the injection: an eviction frees a slot, and
    // the overflow line must not count an evicted row as still visible.
    const shownReview = rows.filter((row) => row.state === 'review').length;
    const child =
        open?.line !== null && open !== null && rows.some((row) => row.id === open.tree.id) ? open.line : null;
    return { rows, moreReview: Math.max(0, navigation.counts.review - shownReview), child };
}
