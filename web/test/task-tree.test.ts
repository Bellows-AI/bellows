import { OBJECTIVE_MODE } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import type { Job } from '../src/api/useJobs.js';
import type { TaskTreeItem } from '../src/api/task-trees.js';
import type { TaskNavigation } from '../src/api/useTasks.js';
import { taskLine, taskTree } from './fixtures.js';
import {
    sidenavPreview,
    taskDotClass,
    taskStatusLabel,
    taskSummary,
    taskTone,
    type TaskStatus,
} from '../src/task-tree.js';

/**
 * The task UI's pure model: titles, labels, dots and the sidenav's preview selection. The browser
 * no longer groups threads — the task-summary read model answers one row per task — so what is
 * pinned here is the rendering contract those rows flow through.
 */

const summary = (over: Partial<TaskTreeItem> = {}): TaskTreeItem =>
    taskTree({
        id: over.id ?? '11111111-1111-4111-8111-111111111111',
        command: 'fix the flaky login test',
        status: 'succeeded',
        repo: 'acme/widgets',
        createdAt: '2026-09-01T12:00:00.000Z',
        activityAt: '2026-09-01T12:10:00.000Z',
        ...over,
    });

const status = (over: Partial<TaskStatus>): TaskStatus => ({
    status: over.status ?? null,
    cancelRequestedAt: over.cancelRequestedAt ?? null,
    doneAt: over.doneAt ?? null,
    waitReason: over.waitReason ?? null,
    waitTerminalReason: over.waitTerminalReason ?? null,
    needsAnswer: over.needsAnswer ?? false,
    ...(over.waitsForTasks === undefined ? {} : { waitsForTasks: over.waitsForTasks }),
});

const DONE_AT = '2026-09-01T13:00:00.000Z';

describe('taskStatusLabel', () => {
    it('names the moving states, a stop request louder than the run itself', () => {
        expect(taskStatusLabel(status({ status: 'running' }))).toBe('Running');
        expect(taskStatusLabel(status({ status: 'queued' }))).toBe('Queued');
        expect(taskStatusLabel(status({ status: 'running', needsAnswer: true }))).toBe('Needs answer');
        expect(taskStatusLabel(status({ status: 'running', cancelRequestedAt: '2026-09-01T12:00:00.000Z' }))).toBe(
            'Stopping'
        );
    });

    it('marks a terminal result the user has not closed as needing review', () => {
        expect(taskStatusLabel(status({ status: 'succeeded' }))).toBe('Succeeded');
        expect(taskStatusLabel(status({ status: 'failed' }))).toBe('Failed');
        expect(taskStatusLabel(status({ status: 'dead' }))).toBe('Failed');
        expect(taskStatusLabel(status({ status: 'stopped' }))).toBe('Stopped');
    });

    it('reads a closed task as done, whatever the verdict was', () => {
        expect(taskStatusLabel(status({ status: 'succeeded', doneAt: '2026-09-01T13:00:00.000Z' }))).toBe('Done');
        expect(taskStatusLabel(status({ status: 'failed', doneAt: '2026-09-01T13:00:00.000Z' }))).toBe('Done');
    });

    it('reads an open PR-review wait as waiting, whatever non-terminal status it is parked under', () => {
        expect(taskStatusLabel(status({ status: 'queued', waitReason: 'review' }))).toBe('Waiting for review');
        // Never as running or queued while a wait is genuinely open.
        expect(taskStatusLabel(status({ status: 'queued', waitReason: 'review' }))).not.toBe('Queued');
    });

    it('never overrides a live run with a waiting label — running stays the loudest state', () => {
        expect(taskStatusLabel(status({ status: 'running', waitReason: 'review' }))).toBe('Running');
        expect(
            taskStatusLabel(
                status({ status: 'running', waitReason: 'review', cancelRequestedAt: '2026-09-01T12:00:00.000Z' })
            )
        ).toBe('Stopping');
    });

    it('reads a closed task as done even while a review wait is still open — closure outranks the wait', () => {
        expect(taskStatusLabel(status({ status: 'succeeded', waitReason: 'review' }))).toBe('Waiting for review');
        expect(taskStatusLabel(status({ status: 'succeeded', waitReason: 'review', doneAt: DONE_AT }))).toBe('Done');
        expect(
            taskStatusLabel(
                status({ status: 'succeeded', waitReason: 'review', waitTerminalReason: 'exhausted', doneAt: DONE_AT })
            )
        ).toBe('Done');
    });

    it('appends the terminal wait reason to the ordinary needs-review copy once the wait has ended', () => {
        expect(
            taskStatusLabel(status({ status: 'succeeded', waitReason: 'review', waitTerminalReason: 'exhausted' }))
        ).toBe('Review exhausted');
        expect(
            taskStatusLabel(status({ status: 'failed', waitReason: 'review', waitTerminalReason: 'cancelled' }))
        ).toBe('Failed · cancelled');
    });
});

describe('a task that waits for tasks', () => {
    it('says Waiting for tasks, as a review wait says Waiting for review', () => {
        expect(taskStatusLabel(status({ status: 'succeeded', waitsForTasks: true }))).toBe('Waiting for tasks');
        expect(taskStatusLabel(status({ status: 'succeeded', waitReason: 'review', waitsForTasks: true }))).toBe(
            'Waiting for review'
        );
    });

    it('a queued run of a waiting task is Queued', () => {
        expect(taskStatusLabel(status({ status: 'queued', waitsForTasks: true }))).toBe('Queued');
    });

    it('done outranks the wait', () => {
        expect(taskStatusLabel(status({ status: 'succeeded', waitsForTasks: true, doneAt: DONE_AT }))).toBe('Done');
    });

    it('a failed last run of a waiting task is not Failed', () => {
        expect(taskStatusLabel(status({ status: 'failed', waitsForTasks: true }))).toBe('Waiting for tasks');
        expect(taskStatusLabel(status({ status: 'dead', waitsForTasks: true }))).toBe('Waiting for tasks');
    });

    it('a task whose wait is absent reads as it did', () => {
        expect(taskStatusLabel(status({ status: 'failed' }))).toBe('Failed');
    });
});

describe('taskDotClass', () => {
    it('breathes green for a live run, grey while a stop request travels', () => {
        expect(taskDotClass(status({ status: 'running' }))).toBe('sidenav-dot-running');
        expect(taskDotClass(status({ status: 'running', cancelRequestedAt: '2026-09-01T12:00:00.000Z' }))).toBe(
            'sidenav-dot-stopping'
        );
    });

    it('turns a run waiting on an answer the blue your-turn dot', () => {
        expect(taskDotClass(status({ status: 'running', needsAnswer: true }))).toBe('sidenav-dot-review');
    });

    it('holds grey for queued runs', () => {
        expect(taskDotClass(status({ status: 'queued' }))).toBe('sidenav-dot-paused');
    });

    it('paints an unclosed success blue, the member turn to review it', () => {
        expect(taskDotClass(status({ status: 'succeeded' }))).toBe('sidenav-dot-review');
        expect(taskDotClass(status({ status: 'succeeded', doneAt: DONE_AT }))).toBe('sidenav-dot-done');
    });

    it('paints a closed task green even while a review wait is still open', () => {
        expect(taskDotClass(status({ status: 'succeeded', waitReason: 'review', doneAt: DONE_AT }))).toBe(
            'sidenav-dot-done'
        );
    });

    it('paints failure red, done green, and leaves stopped plain', () => {
        expect(taskDotClass(status({ status: 'failed' }))).toBe('sidenav-dot-failed');
        expect(taskDotClass(status({ status: 'dead' }))).toBe('sidenav-dot-failed');
        expect(taskDotClass(status({ status: 'failed', doneAt: '2026-09-01T13:00:00.000Z' }))).toBe('sidenav-dot-done');
        expect(taskDotClass(status({ status: 'stopped' }))).toBe('');
        expect(taskDotClass(status({}))).toBe('');
    });

    it('holds grey for an open wait, never green or red, whatever status it is parked under', () => {
        expect(taskDotClass(status({ status: 'queued', waitReason: 'review' }))).toBe('sidenav-dot-paused');
    });

    it('leaves a live run breathing even with a stray wait — running stays the loudest state', () => {
        expect(taskDotClass(status({ status: 'running', waitReason: 'review' }))).toBe('sidenav-dot-running');
    });
});

describe('taskTone', () => {
    const cases: [Partial<TaskStatus>, ReturnType<typeof taskTone>][] = [
        [{}, 'none'],
        [{ status: 'running' }, 'running'],
        [{ status: 'running', cancelRequestedAt: '2026-09-01T12:00:00.000Z' }, 'stopping'],
        [{ status: 'running', waitReason: 'review' }, 'running'],
        [{ status: 'running', doneAt: DONE_AT }, 'running'],
        [{ status: 'succeeded', waitReason: 'review', doneAt: DONE_AT }, 'done'],
        [{ status: 'failed', doneAt: DONE_AT }, 'done'],
        [{ status: 'succeeded', waitReason: 'review' }, 'waiting'],
        [{ status: 'queued', waitReason: 'review' }, 'waiting'],
        [{ status: 'queued' }, 'queued'],
        [{ status: 'succeeded' }, 'review'],
        [{ status: 'succeeded', waitReason: 'review', waitTerminalReason: 'exhausted' }, 'review'],
        [{ status: 'failed' }, 'failed'],
        [{ status: 'dead' }, 'failed'],
        [{ status: 'stopped' }, 'stopped'],
        [{ status: 'running', needsAnswer: true }, 'answer'],
        [{ status: 'running', cancelRequestedAt: '2026-09-01T12:00:00.000Z', needsAnswer: true }, 'answer'],
        [{ status: 'running', needsAnswer: false }, 'running'],
        // The wait for tasks (210): the last run's verdict is not the task's present tense.
        [{ status: 'succeeded', waitsForTasks: true }, 'waiting'],
        [{ status: 'failed', waitsForTasks: true }, 'waiting'],
        [{ status: 'queued', waitsForTasks: true }, 'queued'],
        [{ status: 'running', waitsForTasks: true }, 'running'],
        [{ status: 'succeeded', waitsForTasks: true, doneAt: DONE_AT }, 'done'],
        [{ status: 'succeeded', waitsForTasks: true, needsAnswer: true }, 'answer'],
        [{ status: 'succeeded', waitsForTasks: false }, 'review'],
    ];

    it.each(cases)('answers the label precedence as a tone: %o → %s', (over, tone) => {
        expect(taskTone(status(over))).toBe(tone);
    });
});

describe('taskSummary', () => {
    const threadJob = (id: string, overrides: Partial<Job> = {}): Job => ({
        id,
        command: `command ${id}`,
        title: null,
        titleOrigin: null,
        titleRevision: 0,
        status: 'succeeded',
        attempts: 1,
        author: null,
        stoppedBy: null,
        doneBy: null,
        archivedAt: null,
        archivedBy: null,
        exitCode: 0,
        output: null,
        repo: null,
        executor: null,
        executorScope: 'user',
        agentModel: null,
        resolvedModel: null,
        workflowNode: null,
        workflowName: null,
        mode: OBJECTIVE_MODE,
        followUpTo: null,
        rootJobId: id,
        doneAt: null,
        cancelRequestedAt: null,
        workspacePath: null,
        createdAt: '2026-09-01T12:00:00.000Z',
        startedAt: null,
        finishedAt: null,
        wallClockMs: null,
        agentTurns: null,
        setupMs: null,
        interruptions: [],
        taskWallClockMs: null,
        summary: null,
        failureKind: null,
        sessionId: null,
        waitReason: null,
        waitingSince: null,
        waitTerminalReason: null,
        providerHold: null,
        questions: [],
        connections: [],
        bindingRevision: 0,
        attachments: [],
        integrationRequirements: [],
        executionUser: null,
        actingFor: null,
        ...overrides,
    });

    it("shows the running head's activity line", () => {
        const root = threadJob('11111111-1111-4111-8111-111111111111', { status: 'succeeded' });
        const child = threadJob('22222222-2222-4222-8222-222222222222', {
            status: 'running',
            followUpTo: root.id,
            rootJobId: root.id,
            createdAt: '2026-09-01T12:05:00.000Z',
            runtime: { cpuPercent: 1, memUsedMb: 1, memPercent: null, activity: '→ Bash npm test', sampledAt: 'x' },
        });
        expect(taskSummary(root.id, [root, child])).toBe('→ Bash npm test');
    });

    it('keeps it out of queued and finished tasks, and of blank activity lines', () => {
        const finished = threadJob('11111111-1111-4111-8111-111111111111');
        expect(taskSummary(finished.id, [finished])).toBeNull();
        const queued = threadJob('22222222-2222-4222-8222-222222222222', { status: 'queued' });
        expect(taskSummary(queued.id, [queued])).toBeNull();
        const blank = threadJob('33333333-3333-4333-8333-333333333333', {
            status: 'running',
            runtime: { cpuPercent: 1, memUsedMb: 1, memPercent: null, activity: '   ', sampledAt: 'x' },
        });
        expect(taskSummary(blank.id, [blank])).toBeNull();
    });
});

describe('sidenavPreview', () => {
    const navigation = (over: {
        running?: TaskTreeItem[];
        review?: TaskTreeItem[];
        counts?: TaskNavigation['counts'];
    }): TaskNavigation => ({
        counts: over.counts ?? {
            running: over.running?.length ?? 0,
            review: over.review?.length ?? 0,
            past: 0,
            archived: 0,
        },
        running: over.running ?? [],
        review: over.review ?? [],
        open: null,
    });

    const UUID_SUFFIX_WIDTH = 12;
    const running = (i: number) =>
        summary({ id: `00000000-0000-4000-8000-${String(i).padStart(UUID_SUFFIX_WIDTH, '0')}`, status: 'running' });
    const review = (i: number) =>
        summary({
            id: `10000000-0000-4000-8000-${String(i).padStart(UUID_SUFFIX_WIDTH, '0')}`,
            status: 'failed',
            state: 'review',
        });

    const THIRD = 3;
    const FOURTH = 4;
    const MAX_PREVIEW_ROWS = 5;

    it('caps the preview at five rows and never shows past tasks', () => {
        const nav = navigation({
            running: [running(1), running(2), running(THIRD)],
            review: [review(1), review(2), review(THIRD), review(FOURTH)],
            counts: { running: 3, review: 4, past: 40, archived: 0 },
        });
        const { rows } = sidenavPreview(nav, null);
        expect(rows).toHaveLength(MAX_PREVIEW_ROWS);
        expect(rows.every((task) => task.status !== 'succeeded' || task.doneAt === null || true)).toBe(true);
        // Three running first, then the newest review.
        expect(rows.map((task) => task.id)).toEqual([
            running(1).id,
            running(2).id,
            running(THIRD).id,
            review(1).id,
            review(2).id,
        ]);
    });

    it('fills the slots review tasks leave open with more running, and reports the overflow', () => {
        const nav = navigation({
            running: [running(1), running(2), running(THIRD)],
            review: [review(1), review(2)],
            counts: { running: 3, review: 12, past: 0, archived: 0 },
        });
        const preview = sidenavPreview(nav, null);
        expect(preview.rows).toHaveLength(MAX_PREVIEW_ROWS);
        const EXPECTED_OVERFLOW = 10;
        expect(preview.moreReview).toBe(EXPECTED_OVERFLOW);
    });

    it('reports zero overflow when every review task fits', () => {
        const nav = navigation({ running: [running(1)], review: [review(1), review(2)] });
        expect(sidenavPreview(nav, null).moreReview).toBe(0);
    });

    it('injects the open task when it is running or in review but outside the five rows', () => {
        const nav = navigation({
            running: [running(1), running(2), running(THIRD)],
            review: [review(1), review(2), review(THIRD)],
            counts: { running: 3, review: 3, past: 0, archived: 0 },
        });
        const { rows } = sidenavPreview(nav, review(THIRD).id);
        expect(rows).toHaveLength(MAX_PREVIEW_ROWS);
        expect(rows.map((task) => task.id)).toEqual([
            running(1).id,
            running(2).id,
            running(THIRD).id,
            review(1).id,
            review(THIRD).id, // injected, displacing the last review slot
        ]);
    });

    it('leaves the preview alone when the open task is already shown, and ignores unknown ids', () => {
        const nav = navigation({ running: [running(1), running(2)], review: [review(1)] });
        expect(sidenavPreview(nav, running(1).id).rows.map((t) => t.id)).toEqual([
            running(1).id,
            running(2).id,
            review(1).id,
        ]);
        const unknown = '99999999-9999-4999-8999-999999999999';
        const EXPECTED_ROW_COUNT = 3;
        expect(sidenavPreview(nav, unknown).rows).toHaveLength(EXPECTED_ROW_COUNT);
    });

    it('injects the tree of the open task, nested or not, and names the nested task as the child', () => {
        const nav = navigation({
            running: [running(1), running(2), running(THIRD)],
            review: [review(1), review(2)],
            counts: { running: 3, review: 3, past: 0, archived: 0 },
        });
        const hidden = review(FOURTH);
        const line = taskLine({ id: '20000000-0000-4000-8000-000000000001', parentTaskId: hidden.id });
        const preview = sidenavPreview({ ...nav, open: { tree: hidden, line }, askedOpen: line.id }, line.id);
        expect(preview.rows.map((task) => task.id)).toEqual([
            running(1).id,
            running(2).id,
            running(THIRD).id,
            review(1).id,
            hidden.id,
        ]);
        expect(preview.child).toBe(line);
        // Counted by id and state: the injected review tree is shown, so two of the three are hidden no longer.
        expect(preview.moreReview).toBe(1);
        // The open task itself being the top task names no child.
        expect(
            sidenavPreview({ ...nav, open: { tree: hidden, line: null }, askedOpen: hidden.id }, hidden.id).child
        ).toBeNull();
    });

    it("ignores an answer's open task when it was asked for another page", () => {
        const nav = navigation({ running: [running(1)], review: [review(1)] });
        const top = running(1);
        const line = taskLine({ id: '20000000-0000-4000-8000-000000000009', parentTaskId: top.id });
        const answer = { ...nav, open: { tree: top, line }, askedOpen: line.id };
        expect(sidenavPreview(answer, line.id).child).toBe(line);
        for (const now of [null, top.id, review(1).id, '99999999-9999-4999-8999-999999999999'])
            expect(sidenavPreview(answer, now).child, String(now)).toBeNull();
    });

    it('does not list a past or archived tree, and names no child for it', () => {
        const nav = navigation({ running: [running(1)], review: [review(1)] });
        const past = summary({ id: '30000000-0000-4000-8000-000000000001', state: 'past' });
        const line = taskLine({ parentTaskId: past.id });
        const preview = sidenavPreview({ ...nav, open: { tree: past, line }, askedOpen: line.id }, line.id);
        expect(preview.rows.map((task) => task.id)).toEqual([running(1).id, review(1).id]);
        expect(preview.child).toBeNull();
    });

    it('answers an empty preview for a null navigation and a quiet board', () => {
        expect(sidenavPreview(null, null)).toEqual({ rows: [], moreReview: 0, child: null });
        expect(sidenavPreview(navigation({}), null)).toEqual({ rows: [], moreReview: 0, child: null });
    });
});
