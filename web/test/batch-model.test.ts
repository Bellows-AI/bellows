import { validateBatchPlan, type BatchPlan } from '@factory-ai/core/batch';
import { emptyBlock, type UsageBlock } from '@factory-ai/core/usage';
import { describe, expect, it } from 'vitest';
import {
    batchUsageState,
    addStage,
    addTask,
    blankPlan,
    canRetry,
    gateInstruction,
    moveStage,
    morningReport,
    nextKey,
    removeStage,
    removeTask,
    retryLabel,
    stagePolicyOf,
    standingPill,
    statusPill,
    taskExecutorOf,
    taskStateLabel,
    updateTask,
    withOptional,
    type BatchTaskState,
} from '../src/batch-model.js';
import { type BareBatch, withStanding } from './batch-standing.js';

const state = (over: Partial<BatchTaskState> = {}): BatchTaskState => ({
    key: 'task-1',
    stage: 'stage-1',
    execution: 'pending',
    pr: 'none',
    gate: 'open',
    waitReason: null,
    rootJobId: null,
    attempt: 0,
    ...over,
});

const filled = (): BatchPlan => {
    const plan = blankPlan('acme/widgets');
    return updateTask({ ...plan, title: 'Upgrade' }, 'task-1', (task) => ({
        ...task,
        objective: 'Bump it',
        acceptance: 'Builds',
        verification: 'npm test',
    }));
};

const record = (over: Partial<BareBatch> = {}): BareBatch => ({
    id: 'b1',
    status: 'running',
    version: 2,
    createdBy: null,
    startedBy: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    startedAt: '2026-09-01T00:00:00.000Z',
    cancelledAt: null,
    completedAt: null,
    expiredAt: null,
    activeStage: 'stage-1',
    plan: filled(),
    tasks: [state()],
    verification: [],
    ...over,
});

const verifying = (state: string): BareBatch['verification'] => [
    {
        stage: 'stage-1',
        state,
        detail: 'checks on main fail',
        headSha: 'cd89f3d2aa',
        checkedAt: '2026-09-01T00:00:00.000Z',
    },
];

describe('the draft edits', () => {
    it('starts from a plan the shared validator accepts once the text is filled', () => {
        expect(validateBatchPlan(filled()).ok).toBe(true);
        const blank = validateBatchPlan(blankPlan('acme/widgets'));
        expect(blank.ok ? [] : blank.issues.map((issue) => issue.path)).toContain('title');
    });

    it('mints keys that never collide, across stages for tasks', () => {
        expect(nextKey('task', ['task-1', 'task-3'])).toBe('task-2');
        const plan = addTask(addStage(filled()), 'stage-1');
        const keys = plan.stages.flatMap((stage) => stage.tasks.map((task) => task.key));
        expect(new Set(keys).size).toBe(keys.length);
        expect(plan.stages.map((stage) => stage.key)).toEqual(['stage-1', 'stage-2']);
    });

    it('reorders, removes and never mutates its input', () => {
        const base = addStage(filled());
        const snapshot = JSON.stringify(base);
        expect(moveStage(base, 'stage-2', -1).stages.map((stage) => stage.key)).toEqual(['stage-2', 'stage-1']);
        expect(moveStage(base, 'stage-1', -1)).toBe(base);
        expect(removeStage(base, 'stage-1').stages).toHaveLength(1);
        expect(removeTask(base, 'task-1').stages[0]!.tasks).toEqual([]);
        expect(JSON.stringify(base)).toBe(snapshot);
    });

    it('drops an optional field when emptied, because the plan refuses an empty string', () => {
        const withExecutor = withOptional(filled(), 'executor', 'codex');
        expect(withExecutor.executor).toBe('codex');
        expect('executor' in withOptional(withExecutor, 'executor', '')).toBe(false);
    });
});

describe('inherited versus overridden', () => {
    it('marks a stage policy and a task executor by where the value came from', () => {
        const plan: BatchPlan = {
            ...filled(),
            executor: 'claude',
            stages: [
                {
                    key: 'stage-1',
                    policy: 'automerge',
                    tasks: [{ ...filled().stages[0]!.tasks[0]!, executor: 'codex' }],
                },
            ],
        };
        const stage = plan.stages[0]!;
        expect(stagePolicyOf(plan, stage)).toEqual({ value: 'automerge', source: 'overridden' });
        const { policy: _dropped, ...unset } = stage;
        expect(stagePolicyOf(plan, unset)).toEqual({ value: 'human', source: 'inherited' });
        expect(taskExecutorOf(plan, stage.tasks[0]!)).toEqual({ value: 'codex', source: 'overridden' });
        const inherited = { ...stage.tasks[0]! };
        delete inherited.executor;
        expect(taskExecutorOf(plan, inherited)).toEqual({ value: 'claude', source: 'inherited' });
    });

    it('names an organization executor’s scope, inherited from the batch or set on the task', () => {
        const task = filled().stages[0]!.tasks[0]!;
        const plan: BatchPlan = { ...filled(), executor: 'Main ORG', executorScope: 'org' };
        expect(taskExecutorOf(plan, task)).toEqual({ value: 'Main ORG (organization)', source: 'inherited' });
        expect(taskExecutorOf(plan, { ...task, executorScope: 'user' })).toEqual({
            value: 'Main ORG',
            source: 'overridden',
        });
        expect(taskExecutorOf(filled(), { ...task, executor: 'Main ORG', executorScope: 'org' })).toEqual({
            value: 'Main ORG (organization)',
            source: 'overridden',
        });
    });
});

describe('a started batch', () => {
    it('wears the board’s verdict, a fenced batch named by what ended it', () => {
        const at = '2026-09-02T00:00:00.000Z';
        const label = (over: Partial<BareBatch>, next?: Record<string, string> | null) =>
            standingPill(withStanding(record(over), next).standing).label;
        expect(label({ status: 'draft' })).toBe('Draft');
        expect(label({ status: 'cancelled', cancelledAt: at })).toBe('Cancelled');
        expect(label({ status: 'completed', completedAt: at })).toBe('Completed');
        expect(label({ status: 'expired', expiredAt: at })).toBe('Expired');
        expect(label({ tasks: [state({ execution: 'running' })] })).toBe('Running');
        expect(label({ tasks: [state({ execution: 'stopped' })] })).toBe('Needs attention');
        expect(label({ tasks: [state({ execution: 'failed' })] })).toBe('Failed');
        expect(label({ tasks: [state({ execution: 'cancelled' })] })).toBe('Cancelled');
        expect(label({ tasks: [state({ execution: 'running' })] }, null)).toBe('Status unknown');
        expect(statusPill('running').label).toBe('Running');
        expect(statusPill('expired').label).toBe('Expired');
    });

    it('labels a task by its run and its gate, never the run alone', () => {
        const label = (over: Partial<BatchTaskState>) =>
            taskStateLabel(state(over), withStanding(record({ tasks: [state(over)] })));
        expect(label({ execution: 'succeeded', gate: 'passed' }).label).toBe('Accepted');
        expect(label({ execution: 'succeeded', gate: 'open', waitReason: 'x' }).label).toBe('Waiting for you');
        expect(label({ execution: 'failed' })).toEqual({ label: 'Failed', tone: 'bad' });
    });

    it('offers retry only in the active stage of a batch that still schedules', () => {
        const failed = state({ execution: 'failed' });
        expect(canRetry(record({ tasks: [failed] }), failed)).toBe(true);
        expect(retryLabel(failed)).toBe('Retry');
        expect(retryLabel(state({ execution: 'succeeded' }))).toBe('Run again');
        expect(canRetry(record({ tasks: [failed], activeStage: 'stage-2' }), failed)).toBe(false);
        expect(
            canRetry(record({ tasks: [failed], status: 'cancelled', cancelledAt: '2026-09-02T00:00:00.000Z' }), failed)
        ).toBe(false);
        expect(
            canRetry(record({ tasks: [failed], status: 'expired', expiredAt: '2026-09-02T00:00:00.000Z' }), failed)
        ).toBe(false);
        const running = state({ execution: 'running' });
        expect(canRetry(record({ tasks: [running] }), running)).toBe(false);
    });

    const merge = 'waiting for a person to merge';

    it('says what a person must do at the gate, and nothing while no one is needed', () => {
        const task = filled().stages[0]!.tasks[0]!;
        const instruct = (completion: typeof task, over: Partial<BatchTaskState>, next?: Record<string, string>) => {
            const held = state(over);
            return gateInstruction(completion, held, withStanding(record({ tasks: [held] }), next).standing);
        };
        const waiting = { execution: 'succeeded', pr: 'https://github.com/acme/widgets/pull/9', waitReason: merge };
        expect(instruct(task, waiting)).toBe('Review and merge the pull request.');
        expect(instruct(task, waiting, { 'task-1': 'wait' })).toBeNull();
        expect(instruct(task, { execution: 'running' })).toBeNull();
        const accepted = { ...task, completion: { kind: 'accepted' as const, condition: 'the dashboard loads' } };
        expect(instruct(accepted, waiting)).toContain('the dashboard loads');
    });

    it('labels a finished run by whose move the board says it is', () => {
        const held = state({ execution: 'succeeded', waitReason: merge });
        const label = (over: Partial<BareBatch>, next?: Record<string, string> | null) =>
            taskStateLabel(held, withStanding(record({ tasks: [held], ...over }), next)).label;
        expect(label({})).toBe('Waiting for you');
        expect(label({}, { 'task-1': 'wait' })).toBe('Board merging');
        expect(label({}, null)).toBe('Finished');
        expect(label({ status: 'completed', completedAt: '2026-09-02T00:00:00.000Z' })).toBe('Finished');
    });

    it('counts what needs a person from the board’s attention and failed verifications', () => {
        const batch = record({
            tasks: [
                state({ key: 'a', execution: 'succeeded', gate: 'passed' }),
                state({ key: 'b', execution: 'stopped' }),
                state({ key: 'c', execution: 'pending' }),
            ],
            verification: verifying('failed'),
        });
        expect(morningReport(withStanding(batch))).toEqual({ accepted: 1, needsYou: 2, notStarted: 1, total: 3 });
        // An unread standing is not "nobody is needed".
        expect(morningReport(withStanding(batch, null)).needsYou).toBeNull();
        // A cancelled batch keeps its verdict without the report, but an open PR it left could not be read.
        const cancelled = withStanding(
            { ...batch, status: 'cancelled', cancelledAt: '2026-09-02T00:00:00.000Z' },
            null
        );
        expect(cancelled.standing.verdict).toBe('cancelled');
        expect(morningReport(cancelled).needsYou).toBeNull();
    });
});

describe('batchUsageState', () => {
    const totals = (tokenUsage: UsageBlock, usageUnavailableTasks = 0) => ({
        totals: { tokenUsage, usageUnavailableTasks },
    });

    it('reads loading before a report and unavailable once it failed to read', () => {
        expect(batchUsageState(null, false)).toEqual({ state: 'loading', provisional: false, unavailableTasks: 0 });
        expect(batchUsageState(null, true).state).toBe('unavailable');
    });

    it('takes the board’s own state, provisional flag and partial count', () => {
        expect(batchUsageState(totals(emptyBlock('unmeasured')), false).state).toBe('unmeasured');
        expect(batchUsageState(totals(emptyBlock('unavailable'), 2), false)).toEqual({
            state: 'unavailable',
            provisional: false,
            unavailableTasks: 2,
        });
        expect(batchUsageState(totals({ ...emptyBlock('measured'), provisional: true }), false)).toMatchObject({
            state: 'measured',
            provisional: true,
        });
    });
});
