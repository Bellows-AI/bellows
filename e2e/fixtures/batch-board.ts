import type { Page, Route } from '@playwright/test';
import { UNKNOWN_BUCKET, emptyBlock, type Tokens, type UsageBlock, type UsageRow } from '@factory-ai/core/usage';
import {
    type BatchReportView,
    type BatchSummary,
    type BatchTaskState,
    addTask,
    blankPlan,
    updateTask,
} from '../../web/src/batch-model.js';
import { type BareBatch, withStanding } from '../../web/test/batch-standing.js';
import { measuredBlock } from './threads.js';

/**
 * A stand-in for the board's scheduler on the open e2e board, where no driver runs a task: it
 * answers the batch routes from held records, and the start the page presses mutates the held
 * record the way the board's own store does. It judges nothing the page does not ask for — the
 * browser under test is the only thing being verified.
 *
 * A route this does not hold falls through to the real board, so a draft is created and saved
 * against the real API and only adopted here once it exists.
 */

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

const summaryOf = (record: BareBatch): BatchSummary => ({
    id: record.id,
    title: record.plan.title,
    status: record.status,
    version: record.version,
    taskCount: record.tasks.length,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    startedAt: record.startedAt,
    cancelledAt: record.cancelledAt,
    completedAt: record.completedAt,
    expiredAt: record.expiredAt,
});

/** A report that names no task and measured no usage. */
const bareReport = (state: string): BatchReportView => ({
    state,
    tasks: [],
    usageSnapshotAt: new Date().toISOString(),
    totals: { tokenUsage: emptyBlock('unmeasured'), usageUnavailableTasks: 0 },
});

export class BatchBoard {
    private readonly records = new Map<string, BareBatch>();
    /** Each batch's report as the board would assemble it; a batch adopted without one names no task's next step. */
    private readonly reports = new Map<string, BatchReportView>();
    /** The state-changing requests the page made, as `<method> <path after /api/batches>`. */
    readonly requests: string[] = [];

    constructor(private readonly page: Page) {}

    async install(): Promise<void> {
        await this.page.route(/\/api\/batches(\/|\?|$)/, (route) => this.handle(route));
    }

    adopt(record: BareBatch, report?: BatchReportView): void {
        this.records.set(record.id, record);
        if (report) this.reports.set(record.id, report);
    }

    private held(id: string): BareBatch {
        const record = this.records.get(id);
        if (!record) throw new Error(`the fake board holds no batch ${id}`);
        return record;
    }

    /** The record with the board's verdict on it, from each task's next step as its report names it. */
    private answered(id: string) {
        const next = (this.reports.get(id)?.tasks ?? []).map((task) => [task.key, task.next.action]);
        return withStanding(this.held(id), Object.fromEntries(next));
    }

    private mutate(id: string, change: (record: BareBatch) => BareBatch): BareBatch {
        const next = change(this.held(id));
        this.records.set(id, next);
        return next;
    }

    private async handle(route: Route): Promise<void> {
        const request = route.request();
        const url = new URL(request.url());
        // `/api/batches/<id>/<action>`
        const [, , id, ...rest] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        const method = request.method();
        if (id === undefined) {
            if (method !== 'GET') return route.fallback();
            const task = url.searchParams.get('task');
            const all = [...this.records.values()].filter(
                (record) => task === null || record.tasks.some((candidate) => candidate.rootJobId === task)
            );
            return route.fulfill({ status: HTTP_OK, json: { batches: all.map(summaryOf) } });
        }
        if (!this.records.has(id)) return route.fallback();
        if (method !== 'GET') this.requests.push(`${method} /${[id, ...rest].join('/')}`);
        return route.fulfill({ status: HTTP_OK, json: this.answer(id, method, rest, request.postDataJSON()) });
    }

    private answer(id: string, method: string, rest: string[], body: { version?: number; plan?: BareBatch['plan'] }) {
        const now = new Date().toISOString();
        const [action] = rest;
        if (method === 'GET' && action === 'report') {
            return this.reports.get(id) ?? bareReport(this.held(id).status);
        }
        if (method === 'GET') return this.answered(id);
        if (method === 'PUT') {
            const next = this.mutate(id, (record) => ({
                ...record,
                version: record.version + 1,
                plan: body.plan ?? record.plan,
                updatedAt: now,
            }));
            return { id, status: next.status, version: next.version };
        }
        if (action === 'validate') return { valid: true, version: this.held(id).version, plan: this.held(id).plan };
        if (action === 'start') {
            this.mutate(id, (record) => ({
                ...record,
                status: 'running',
                startedAt: now,
                activeStage: record.plan.stages[0]?.key ?? null,
                tasks: record.tasks.map((task) => ({ ...task, execution: 'pending' })),
            }));
            return this.answered(id);
        }
        throw new Error(`the fake board has no answer for ${method} ${rest.join('/')} (${HTTP_NOT_FOUND})`);
    }
}

/** A one-task batch running its first stage, `task-1` finished with a pull request. */
function runningBatch(
    id: string,
    over: { plan: Partial<BareBatch['plan']>; task?: Partial<BatchTaskState> },
    verification: BareBatch['verification'] = []
): BareBatch {
    const plan = updateTask({ ...blankPlan('acme/widgets'), ...over.plan }, 'task-1', (task) => ({
        ...task,
        objective: 'Bump it',
        acceptance: 'Builds',
        verification: 'npm test',
    }));
    const now = new Date().toISOString();
    return {
        id,
        status: 'running',
        version: 3,
        createdBy: null,
        startedBy: null,
        createdAt: now,
        updatedAt: now,
        startedAt: now,
        cancelledAt: null,
        completedAt: null,
        expiredAt: null,
        activeStage: 'stage-1',
        plan,
        tasks: [
            {
                key: 'task-1',
                stage: 'stage-1',
                execution: 'succeeded',
                pr: 'https://github.com/acme/widgets/pull/9',
                gate: 'passed',
                waitReason: null,
                rootJobId: null,
                attempt: 1,
                ...over.task,
            },
        ],
        verification,
    };
}

/** The batch-detail states the nightly gallery shoots: each a record, and the report the board would assemble. */
export const BATCH_DETAIL_STATES: Record<string, { record: BareBatch; report?: BatchReportView }> = {
    'verification-failed': {
        record: runningBatch('0f53d75f-0000-4000-8000-000000000654', { plan: { title: 'Held stage' } }, [
            {
                stage: 'stage-1',
                state: 'failed',
                detail: 'checks on main at cd89f3d2 fail: e2e failing',
                headSha: 'cd89f3d2aabbccdd',
                checkedAt: new Date().toISOString(),
            },
        ]),
    },
    'board-merging': {
        record: runningBatch('0f53d75f-0000-4000-8000-000000000693', {
            plan: { title: 'Board merging', policy: 'automerge' },
            task: { gate: 'open', waitReason: 'waiting for the board to merge https://github.com/acme/widgets/pull/9' },
        }),
        report: {
            state: 'running',
            tasks: [
                {
                    key: 'task-1',
                    execution: 'succeeded',
                    attempts: 1,
                    next: { action: 'wait' },
                    usage: { tokenUsage: emptyBlock('unmeasured'), tokenUsageUnavailable: null },
                },
            ],
            usageSnapshotAt: '2026-09-01T00:10:00.000Z',
            totals: { tokenUsage: emptyBlock('unmeasured'), usageUnavailableTasks: 0 },
        },
    },
};

const measured = (tokens: Partial<Tokens>, over: Partial<UsageBlock> = {}): UsageBlock => ({
    ...measuredBlock(tokens),
    ...over,
});

const MODEL_ROWS: UsageRow[] = [
    {
        model: 'model-a',
        rawModels: ['model-a'],
        querySource: null,
        tokens: { input: 8000, output: 2100, cacheRead: 40000, cacheCreation: 900 },
        children: [
            {
                model: 'model-a',
                rawModels: ['model-a'],
                querySource: 'main',
                tokens: { input: 7000, output: 2000, cacheRead: 40000, cacheCreation: 900 },
            },
            {
                model: 'model-a',
                rawModels: ['model-a'],
                querySource: UNKNOWN_BUCKET,
                tokens: { input: 1000, output: 100, cacheRead: 0, cacheCreation: 0 },
            },
        ],
    },
    {
        model: UNKNOWN_BUCKET,
        rawModels: [UNKNOWN_BUCKET],
        querySource: null,
        tokens: { input: 500, output: 50, cacheRead: null, cacheCreation: null },
    },
];

/** One task with a model row and an unknown row, partial coverage on cache read. */
const TASK_ONE = measured(
    { input: 8500, output: 2150, cacheRead: 40000, cacheCreation: 900 },
    {
        rows: MODEL_ROWS,
        coverage: {
            input: { measured: 2, contributors: 2 },
            output: { measured: 2, contributors: 2 },
            cacheRead: { measured: 1, contributors: 2 },
            cacheCreation: { measured: 2, contributors: 2 },
        },
        counts: { sessions: 2, runs: 2, tasks: 1 },
    }
);

/** Measured, with a cache write that is a real zero. */
const TASK_THREE = measured({ input: 120, output: 30, cacheRead: 0, cacheCreation: 0 });

export type UsageVariant = 'live' | 'completed' | 'unavailable';

/**
 * A four-task batch and the report the board would assemble: `task-1` measured (a model row, an
 * unknown row, partial coverage), `task-2` not started (unmeasured), `task-3` a measured-zero cache
 * write, `task-4` not started. `live` is provisional; `unavailable` is a telemetry outage with `task-4`
 * removed after the start, so the total is partial.
 */
export function usageBatch(id: string, variant: UsageVariant): { record: BareBatch; report: BatchReportView } {
    const base = runningBatch(id, { plan: { title: `Usage ${variant}` } });
    const plan = ['task-2', 'task-3', 'task-4'].reduce(
        (acc, key) =>
            updateTask(addTask(acc, 'stage-1'), key, (task) => ({
                ...task,
                objective: `${key}: do it`,
                acceptance: `${key}: it works`,
                verification: 'npm test',
            })),
        base.plan
    );
    const done = variant === 'completed';
    const states: [string, BatchTaskState['execution']][] = [
        ['task-1', 'succeeded'],
        ['task-2', 'pending'],
        ['task-3', done ? 'succeeded' : 'running'],
        ['task-4', variant === 'unavailable' ? 'failed' : 'pending'],
    ];
    const record: BareBatch = {
        ...base,
        status: done ? 'completed' : 'running',
        completedAt: done ? base.startedAt : null,
        plan,
        tasks: states.map(([key, execution]) => ({
            ...base.tasks[0]!,
            key,
            execution,
            pr: key === 'task-1' ? base.tasks[0]!.pr : 'none',
            gate: key === 'task-1' ? 'passed' : 'open',
            // The board records why with every failure in a live batch; this task's thread was removed.
            waitReason: execution === 'failed' ? 'thread removed' : null,
        })),
    };
    const down = variant === 'unavailable';
    const provisional = variant === 'live';
    const perTask: Record<
        string,
        { tokenUsage: UsageBlock; tokenUsageUnavailable: 'telemetry' | 'task-removed' | null }
    > = {
        'task-1': { tokenUsage: TASK_ONE, tokenUsageUnavailable: null },
        'task-2': { tokenUsage: emptyBlock('unmeasured'), tokenUsageUnavailable: null },
        'task-3': { tokenUsage: TASK_THREE, tokenUsageUnavailable: null },
        'task-4': { tokenUsage: emptyBlock('unmeasured'), tokenUsageUnavailable: null },
    };
    if (down) {
        for (const key of ['task-1', 'task-2', 'task-3']) {
            perTask[key] = { tokenUsage: emptyBlock('unavailable'), tokenUsageUnavailable: 'telemetry' };
        }
        perTask['task-4'] = { tokenUsage: emptyBlock('unavailable'), tokenUsageUnavailable: 'task-removed' };
    }
    const total = down
        ? emptyBlock('unavailable')
        : measured(
              { input: 8620, output: 2180, cacheRead: 40000, cacheCreation: 900 },
              { rows: MODEL_ROWS, coverage: TASK_ONE.coverage, provisional }
          );
    return {
        record,
        report: {
            state: done ? 'completed' : 'running',
            tasks: states.map(([key, execution]) => ({
                key,
                execution,
                attempts: 1,
                next: { action: 'wait' },
                usage: {
                    ...perTask[key]!,
                    tokenUsage: { ...perTask[key]!.tokenUsage, provisional: provisional && !down },
                },
            })),
            usageSnapshotAt: '2026-09-01T00:10:00.000Z',
            totals: { tokenUsage: total, usageUnavailableTasks: down ? 1 : 0 },
        },
    };
}
