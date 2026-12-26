import {
    BATCH_COMPLETION_ACCEPTED,
    BATCH_COMPLETION_PR,
    BATCH_PLAN_VERSION,
    DEFAULT_BATCH_CONCURRENCY,
    DEFAULT_BATCH_INFRA_RETRIES,
    DEFAULT_BATCH_REPAIRS,
    DEFAULT_BATCH_TIME_LIMIT_MINUTES,
    DEFAULT_BATCH_POLICY,
    isAccepted,
    isRetryable,
    TASK_CANCELLED,
    TASK_FAILED,
    TASK_NO_PR,
    TASK_PENDING,
    TASK_QUEUED,
    TASK_RETRY,
    TASK_RUNNING,
    TASK_STOPPED,
    TASK_SUCCEEDED,
    VERIFY_FAILED,
    VERIFY_PENDING,
    type BatchNextAction,
    type BatchPlan,
    type BatchPolicy,
    type BatchStage,
    type BatchStanding,
    type BatchTarget,
    type BatchTask,
} from '@factory-ai/core/batch';
import { ORG_SCOPE } from '@factory-ai/core/contract';
import type { UsageBlock } from '@factory-ai/core/usage';

/**
 * The batch pages' pure model: the draft's immutable edits, what a started batch's tasks mean to a
 * person, and how the board's verdict reads. Nothing here decides what the board decides — the
 * plan's rules are `validateBatchPlan`'s, scheduling, retry, the gate and `standing` are the server's; this
 * only names them for a reader (docs/batches.md).
 */

/** The board's lifecycle `status`; the end states are its stamps, cancelled outranking expired. */
export const BATCH_DRAFT = 'draft';
export const BATCH_RUNNING = 'running';
export const BATCH_COMPLETED = 'completed';
export const BATCH_CANCELLED = 'cancelled';
export const BATCH_EXPIRED = 'expired';

export type BatchStatus =
    | typeof BATCH_DRAFT
    | typeof BATCH_RUNNING
    | typeof BATCH_COMPLETED
    | typeof BATCH_CANCELLED
    | typeof BATCH_EXPIRED;

/** A task's runtime state, as the board's read model carries it. */
export interface BatchTaskState {
    key: string;
    stage: string;
    execution: string;
    pr: string;
    gate: string;
    waitReason: string | null;
    rootJobId: string | null;
    attempt: number;
}

export interface BatchSummary {
    id: string;
    title: string;
    status: BatchStatus;
    version: number;
    taskCount: number;
    createdBy: string | null;
    createdAt: string;
    updatedAt: string;
    startedAt: string | null;
    cancelledAt: string | null;
    completedAt: string | null;
    expiredAt: string | null;
}

/** An automerge stage's combined verification, as the record carries it (server `BatchStageVerification`). */
export interface StageVerificationState {
    stage: string;
    state: string;
    detail: string | null;
    headSha: string | null;
    checkedAt: string;
}

export interface BatchRecord extends Omit<BatchSummary, 'title' | 'taskCount'> {
    startedBy: string | null;
    activeStage: string | null;
    plan: BatchPlan;
    tasks: BatchTaskState[];
    verification: StageVerificationState[];
    /** The board's verdict and what waits on a person (core `batchStanding`), read in one snapshot with the record. */
    standing: BatchStanding;
    /** The report `standing` was read from; null for a draft, and when the board could not read it. */
    report: object | null;
}

/** The subset of `GET /api/batches/:id/report` the monitor reads: the usage blocks. */
export interface BatchReportView {
    state: string;
    /** `execution` and `attempts` name the run each `next` was judged on (server `BatchReportTask`). */
    tasks: {
        key: string;
        execution: string;
        attempts: number;
        next: BatchNextAction;
        usage: { tokenUsage: UsageBlock; tokenUsageUnavailable: BatchUsageUnavailable | null };
    }[];
    /** The one snapshot the membership and every usage block were read in. */
    usageSnapshotAt: string;
    totals: { tokenUsage: UsageBlock; usageUnavailableTasks: number };
}

/** Why a task's usage block is `unavailable`: telemetry could not be read, or the member task was removed. */
export type BatchUsageUnavailable = 'task-removed' | 'telemetry';

export type BatchUsageState = 'loading' | 'unavailable' | 'unmeasured' | 'measured';

/**
 * How the batch's usage reads, from the report the board assembled. A report that failed to read is
 * `unavailable`, one still in flight `loading`; the state, the provisional flag and the partial count
 * are the board's own words, never recomputed here.
 */
export function batchUsageState(
    report: Pick<BatchReportView, 'totals'> | null,
    reportFailed: boolean
): { state: BatchUsageState; provisional: boolean; unavailableTasks: number } {
    if (report === null)
        return { state: reportFailed ? 'unavailable' : 'loading', provisional: false, unavailableTasks: 0 };
    const { tokenUsage, usageUnavailableTasks } = report.totals;
    return { state: tokenUsage.state, provisional: tokenUsage.provisional, unavailableTasks: usageUnavailableTasks };
}

type BatchPill = { label: string; className: string };

/** How each state reads; the label always renders, so color never carries the state alone. */
const BATCH_PILLS = {
    draft: { label: 'Draft', className: 'pill' },
    running: { label: 'Running', className: 'pill pill-ok' },
    needs_attention: { label: 'Needs attention', className: 'pill pill-accent' },
    completed: { label: 'Completed', className: 'pill pill-done' },
    failed: { label: 'Failed', className: 'pill pill-bad' },
    cancelled: { label: 'Cancelled', className: 'pill pill-warn' },
    expired: { label: 'Expired', className: 'pill pill-warn' },
    inconclusive: { label: 'Status unknown', className: 'pill pill-warn' },
} satisfies Record<string, BatchPill>;

/** A list row's pill: the summary carries no standing, so it wears the board's lifecycle status. */
export const statusPill = (status: BatchStatus): BatchPill => BATCH_PILLS[status];

/** A batch's pill: the board's verdict, a fenced batch named by what ended it. */
export function standingPill({ verdict, fence }: BatchStanding): BatchPill {
    if (verdict === 'succeeded') return BATCH_PILLS.completed;
    return BATCH_PILLS[verdict === 'cancelled' ? (fence ?? verdict) : verdict];
}

/**
 * The board could not read the whole batch: what waits on a person is unknown, not nothing. A cancelled or
 * expired batch keeps its verdict without the report, so the verdict alone does not say it.
 */
export const isUnconfirmed = (batch: Pick<BatchRecord, 'status' | 'standing' | 'report'>): boolean =>
    batch.standing.verdict === 'inconclusive' || (batch.status !== BATCH_DRAFT && batch.report === null);

const waitsOnPerson = (task: BatchTaskState, standing: BatchStanding): boolean =>
    standing.attention.some((entry) => entry.key === task.key);

/** A merged stage whose target failed its checks: the board holds the next stage until a person fixes it on GitHub. */
export const verificationFailed = (row: StageVerificationState): boolean => row.state === VERIFY_FAILED;

/** A verification the board is still judging; it needs no one. */
export const verificationPending = (row: StageVerificationState): boolean => row.state === VERIFY_PENDING;

export type TaskTone = 'ok' | 'warn' | 'bad' | 'done' | 'accent';

/** A task's state as one label and one tone; the label always renders (design-system.md, status color). */
export function taskStateLabel(
    task: BatchTaskState,
    batch: Pick<BatchRecord, 'status' | 'standing' | 'report'>
): { label: string; tone: TaskTone } {
    if (isAccepted(task)) return { label: 'Accepted', tone: 'done' };
    switch (task.execution) {
        case TASK_RUNNING:
            return { label: 'Running', tone: 'ok' };
        case TASK_QUEUED:
            return { label: 'Queued', tone: 'ok' };
        case TASK_RETRY:
            return { label: 'Retry queued', tone: 'ok' };
        case TASK_FAILED:
            return { label: 'Failed', tone: 'bad' };
        case TASK_STOPPED:
            return { label: 'Stopped', tone: 'bad' };
        case TASK_CANCELLED:
            return { label: 'Cancelled', tone: 'warn' };
        case TASK_SUCCEEDED:
            if (waitsOnPerson(task, batch.standing)) return { label: 'Waiting for you', tone: 'accent' };
            // A gate still waiting in a live batch, and not on a person, waits on the board.
            return batch.status === BATCH_RUNNING && task.waitReason !== null && !isUnconfirmed(batch)
                ? { label: 'Board merging', tone: 'ok' }
                : { label: 'Finished', tone: 'done' };
        default:
            return { label: 'Not started', tone: 'warn' };
    }
}

/** Retry is the active stage's, and only while the batch still schedules; the server judges the rest. */
export const canRetry = (batch: Pick<BatchRecord, 'status' | 'activeStage'>, task: BatchTaskState): boolean =>
    batch.status === BATCH_RUNNING && task.stage === batch.activeStage && isRetryable(task);

/** A run that finished but was not accepted is re-run as a repair; a failed or stopped one is retried. */
export const retryLabel = (task: BatchTaskState): string =>
    task.execution === TASK_FAILED || task.execution === TASK_STOPPED ? 'Retry' : 'Run again';

export const effectivePolicy = (plan: BatchPlan, stage: BatchStage): BatchPolicy => stage.policy ?? plan.policy;

/** A value a stage or task takes from the batch, or sets itself — shown before launch, so nothing is a surprise. */
export interface Inherited {
    value: string;
    source: 'inherited' | 'overridden';
}

export const stagePolicyOf = (plan: BatchPlan, stage: BatchStage): Inherited => ({
    value: effectivePolicy(plan, stage),
    source: stage.policy === undefined ? 'inherited' : 'overridden',
});

/** An executor by name, an organization profile marked as such; `fallback` when none is named. */
export const executorLabel = (name: string | undefined, scope: string | undefined, fallback: string): string =>
    name === undefined ? fallback : `${name}${scope === ORG_SCOPE ? ' (organization)' : ''}`;

/** The task's executor as it will launch: an organization profile names its scope. */
export const taskExecutorOf = (plan: BatchPlan, task: BatchTask): Inherited => ({
    value: executorLabel(
        task.executor ?? plan.executor,
        task.executorScope ?? plan.executorScope,
        'your default executor'
    ),
    source: task.executor === undefined && task.executorScope === undefined ? 'inherited' : 'overridden',
});

export const taskTargetOf = (plan: BatchPlan, task: BatchTask): Inherited => ({
    value: task.target ?? plan.defaultTarget ?? '',
    source: task.target === undefined ? 'inherited' : 'overridden',
});

export const targetLabel = (plan: BatchPlan, key: string): string => {
    const target = plan.targets.find((candidate) => candidate.key === key);
    return target ? `${target.repo}@${target.branch ?? 'default branch'}` : key;
};

/**
 * What a person must do for a task's gate, in words: the PR to review and merge, or the condition
 * to confirm. Null when nothing waits on a person for it.
 */
export function gateInstruction(task: BatchTask, state: BatchTaskState, standing: BatchStanding): string | null {
    if (state.execution !== TASK_SUCCEEDED || !waitsOnPerson(state, standing)) return null;
    if (task.completion.kind === BATCH_COMPLETION_ACCEPTED) {
        return `Check that ${task.completion.condition} holds, then record your acceptance.`;
    }
    return state.pr === TASK_NO_PR
        ? 'The run finished without a pull request. Run it again, or open and merge one yourself.'
        : 'Review and merge the pull request.';
}

/** The sentence that says a human gate resumes by itself, shown wherever a gate is. */
export const GATE_RESUMES_AUTOMATICALLY =
    'Nothing to press: once every required task of the stage has its pull request merged or its acceptance recorded, the next stage starts automatically.';

export interface StageView {
    stage: BatchStage;
    tasks: { task: BatchTask; state: BatchTaskState | undefined }[];
}

/** The plan's stages in order, each task beside its runtime state. */
export function stageViews(batch: Pick<BatchRecord, 'plan' | 'tasks'>): StageView[] {
    return batch.plan.stages.map((stage) => ({
        stage,
        tasks: stage.tasks.map((task) => ({
            task,
            state: batch.tasks.find((candidate) => candidate.key === task.key),
        })),
    }));
}

export interface MorningReport {
    accepted: number;
    /** Null when the board could not confirm what waits on a person. */
    needsYou: number | null;
    notStarted: number;
    total: number;
}

/** The batch at a glance: what landed, what waits on a person, what has not begun. Counts only. */
export function morningReport(batch: Pick<BatchRecord, 'status' | 'tasks' | 'standing' | 'report'>): MorningReport {
    return {
        accepted: batch.tasks.filter(isAccepted).length,
        needsYou: isUnconfirmed(batch)
            ? null
            : batch.standing.attention.length + batch.standing.verificationFailures.length,
        notStarted: batch.tasks.filter((task) => task.execution === TASK_PENDING).length,
        total: batch.tasks.length,
    };
}

/* ── the draft's edits: each returns a new plan, never mutates ── */

const TASK_BLANK: Omit<BatchTask, 'key'> = {
    objective: '',
    acceptance: '',
    verification: '',
    required: true,
    completion: { kind: BATCH_COMPLETION_PR },
};

/** `prefix-N` with the smallest N not taken: keys are stable identifiers, so the editor mints them. */
export function nextKey(prefix: string, taken: readonly string[]): string {
    let n = 1;
    while (taken.includes(`${prefix}-${n}`)) n += 1;
    return `${prefix}-${n}`;
}

const allTaskKeys = (plan: BatchPlan): string[] => plan.stages.flatMap((stage) => stage.tasks.map((task) => task.key));

const blankTask = (plan: BatchPlan): BatchTask => ({ key: nextKey('task', allTaskKeys(plan)), ...TASK_BLANK });

export function blankPlan(repo: string): BatchPlan {
    const target: BatchTarget = { key: 'main', repo };
    return {
        planVersion: BATCH_PLAN_VERSION,
        title: '',
        targets: [target],
        defaultTarget: target.key,
        policy: DEFAULT_BATCH_POLICY,
        concurrency: DEFAULT_BATCH_CONCURRENCY,
        infraRetries: DEFAULT_BATCH_INFRA_RETRIES,
        repairs: DEFAULT_BATCH_REPAIRS,
        timeLimitMinutes: DEFAULT_BATCH_TIME_LIMIT_MINUTES,
        stages: [{ key: 'stage-1', tasks: [{ key: 'task-1', ...TASK_BLANK }] }],
    };
}

export function addStage(plan: BatchPlan): BatchPlan {
    const key = nextKey(
        'stage',
        plan.stages.map((stage) => stage.key)
    );
    return { ...plan, stages: [...plan.stages, { key, tasks: [blankTask(plan)] }] };
}

export function removeStage(plan: BatchPlan, stageKey: string): BatchPlan {
    return { ...plan, stages: plan.stages.filter((stage) => stage.key !== stageKey) };
}

export function moveStage(plan: BatchPlan, stageKey: string, by: -1 | 1): BatchPlan {
    const from = plan.stages.findIndex((stage) => stage.key === stageKey);
    const to = from + by;
    if (from < 0 || to < 0 || to >= plan.stages.length) return plan;
    const stages = [...plan.stages];
    const [moved] = stages.splice(from, 1);
    stages.splice(to, 0, moved!);
    return { ...plan, stages };
}

export function updateStage(plan: BatchPlan, stageKey: string, change: (stage: BatchStage) => BatchStage): BatchPlan {
    return { ...plan, stages: plan.stages.map((stage) => (stage.key === stageKey ? change(stage) : stage)) };
}

export function addTask(plan: BatchPlan, stageKey: string): BatchPlan {
    const task = blankTask(plan);
    return updateStage(plan, stageKey, (stage) => ({ ...stage, tasks: [...stage.tasks, task] }));
}

export function removeTask(plan: BatchPlan, taskKey: string): BatchPlan {
    return {
        ...plan,
        stages: plan.stages.map((stage) => ({ ...stage, tasks: stage.tasks.filter((task) => task.key !== taskKey) })),
    };
}

export function updateTask(plan: BatchPlan, taskKey: string, change: (task: BatchTask) => BatchTask): BatchPlan {
    return {
        ...plan,
        stages: plan.stages.map((stage) => ({
            ...stage,
            tasks: stage.tasks.map((task) => (task.key === taskKey ? change(task) : task)),
        })),
    };
}

/** An optional field set, or dropped when empty: the plan refuses an empty string, so "unset" is absence. */
export function withOptional<T extends object>(value: T, field: keyof T, next: string): T {
    const rest = { ...value } as Record<string, unknown>;
    delete rest[field as string];
    return (next === '' ? rest : { ...rest, [field]: next }) as T;
}
