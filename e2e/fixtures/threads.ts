/**
 * Task threads shaped like the board's own `GET /api/jobs/:id/thread` payload — every field
 * `toJob()` (server/src/db/jobs/job-store-rows.ts) writes, in its order, spelled the way it spells
 * them (ISO stamps with milliseconds, the wait triple on every member of the thread, as
 * `threadOf()` in server/src/db/jobs/job-store-reads.ts reads it). The seed only writes succeeded
 * jobs, so every other state a spec needs lives here instead of in an ad-hoc `page.route` object.
 *
 * `task-detail.spec.ts` seeds `nullAuthorThread` into the real board and asserts the thread
 * route answers it back verbatim — that parity check holds `run()`'s field set, order and
 * spelling to the board. It seeds one member with no wait, so `thread()`'s chaining, clock sum
 * and wait copy rest on the reads cited above, not on the check. The type is copied rather than imported from web/src: a fixture that shares
 * the SPA's type drifts with the SPA, not with the server.
 *
 * Append-only after #278: lanes add fixtures, they never change an existing one.
 */
import {
    type AgentInvocationSource,
    type AttachmentMeta,
    type JobSubagent,
    OBJECTIVE_MODE,
    type ReplyTarget,
    WORKFLOW_MODE,
    type JobMode,
} from '@factory-ai/core/contract';
import { emptyBlock, type Tokens, type UsageBlock, type UsageRow } from '@factory-ai/core/usage';
import type { Page } from '@playwright/test';

export type ThreadStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'dead' | 'stopped';

export interface ThreadUser {
    id: string;
    login: string;
    name: string | null;
    // Always null here: a URL would make the offline page request a remote image.
    avatarUrl: string | null;
}

export interface ThreadGate {
    name: string;
    status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
    exitCode: number | null;
    output: string | null;
    startedAt?: string;
}

export interface ThreadRuntime {
    cpuPercent: number | null;
    memUsedMb: number | null;
    memPercent: number | null;
    activity: string | null;
    sampledAt: string;
    contextTokens?: number | null;
    costUsd?: number | null;
}

export interface ThreadPublication {
    repo: string;
    prNumber: number;
    prUrl: string;
    headBranch: string;
    baseBranch: string;
}

/** One AskUserQuestion call of a run (`JobQuestion` in server/src/db/jobs/job-store-questions.ts). */
export interface ThreadQuestion {
    id: string;
    attempt: number;
    questions: {
        question: string;
        header: string;
        multiSelect: boolean;
        options: { label: string; description?: string }[];
    }[];
    status: 'pending' | 'answered' | 'expired' | 'closed';
    answerable: boolean;
    answers: Record<string, string> | null;
    answeredBy: ThreadUser | null;
    answeredByTask?: { taskId: string | null } | null;
    workAskedBy?: 'task' | 'person';
    askedAt: string;
    answeredAt: string | null;
}

export interface ThreadJob {
    id: string;
    command: string;
    status: ThreadStatus;
    attempts: number;
    maxAttempts: number;
    claimedBy: string | null;
    createdBy: string | null;
    author: ThreadUser | null;
    stoppedBy: ThreadUser | null;
    doneBy: ThreadUser | null;
    archivedAt: string | null;
    archivedBy: ThreadUser | null;
    sessionId: string | null;
    exitCode: number | null;
    output: string | null;
    summary: string | null;
    /** The full answer behind `summary`; null on every fixture here: they stand for runs older than the field. */
    answer?: string | null;
    // The structured terminal reason; null on every fixture here — the seed writes
    // succeeded jobs, and a failed-with-kind run is a lane fixture's to add, never this file's
    // to retrofit.
    failureKind: string | null;
    /** What caused a gate, publish or helper failure (served by #652); null on every fixture here. */
    failureCause: string | null;
    gates: ThreadGate[] | null;
    runtime: ThreadRuntime | null;
    repo: string | null;
    executor: string | null;
    /** Which list the executor label was chosen from (issue 391); `user` on every fixture here. */
    executorScope: 'user' | 'org';
    /** The requested model; null on every fixture here. */
    agentModel: string | null;
    /** The model the latest claim handed the runner; null on every fixture here. */
    resolvedModel: string | null;
    followUpTo: string | null;
    rootJobId: string;
    workflowNode: string | null;
    workflowName: string | null;
    /** The branch the thread bases on; null means the repository default. */
    baseBranch: string | null;
    /** The thread root's stored title, null while the command-derived fallback stands. */
    title: string | null;
    titleOrigin: 'user' | 'agent' | null;
    titleRevision: number;
    /** The task's stored execution mode (issue 543): workflow on every row of a named workflow's thread. */
    mode: JobMode;
    doneAt: string | null;
    cancelRequestedAt: string | null;
    workspacePath: string | null;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    wallClockMs: number | null;
    agentTurns: number | null;
    /** How long `environment.setup` ran before the agent; null when none ran. */
    setupMs: number | null;
    /** The attempts the infrastructure interrupted; empty when none was. */
    interruptions: { at: string; reason: string; claimSeq: number; refunded?: boolean }[];
    taskWallClockMs: number | null;
    waitReason: string | null;
    waitingSince: string | null;
    waitTerminalReason: string | null;
    providerHold: { reason: 'deactivated' | 'not_allowed' | 'key_rejected'; message: string } | null;
    /** The matched `job_pr` row (036), null unless the run published one. */
    publication: ThreadPublication | null;
    /** The request the run belongs to (the id of its first run); a fixture's runs are each their own. */
    requestId: string | null;
    /** The thread's pending waits for the answers of several requests (210); empty on every fixture that waits for none. */
    waitingFor: {
        waitId: string;
        requestId: string;
        answered: number;
        expected: number;
        mode: 'all' | 'any';
        deadlineAt: string;
    }[];
    /** Whether any task was started below the thread; false on every fixture without one. */
    hasTasksBelow: boolean;
    /** The run's agent questions, `asked_at` order; empty on every fixture that asked none. */
    questions: ThreadQuestion[];
    /** The files the request carried, in the order named; empty on every fixture that carried none. */
    attachments: AttachmentMeta[];
    /** The thread root's connection bindings (094); empty on every fixture that bound none. */
    connections: {
        connectionId: string | null;
        provider: string;
        account: string | null;
        site: string | null;
        revision: number;
        source: string;
        live: boolean;
    }[];
    /** The thread root's `binding_revision`; 0 until a connection is bound. */
    bindingRevision: number;
    /** The open requirements holding the thread; empty on every fixture that is not held. */
    integrationRequirements: ThreadRequirement[];
    /** The thread root's frozen execution user: who a requirement waits on. */
    executionUser: ThreadUser | null;
    /** The owner when an admin queued this row on their behalf; null on every fixture the owner queued. */
    actingFor: ThreadUser | null;
    /** The agent of the thread root's task; null on every fixture no agent started. */
    agent: ThreadAgent | null;
    /** The root of the task that started this thread through its task principal; null on every fixture a person started. */
    orchestratorRootJobId: string | null;
    /** The subagent the thread was started as; null on every fixture no subagent started. */
    subagent: JobSubagent | null;
}

/** The agent a task belongs to as the job view shows it; copied from the server's job read. */
export interface ThreadAgent {
    id: string;
    name: string;
    invocationId: string | null;
    source: AgentInvocationSource | null;
    sourceRef: string | null;
    replyTarget: ReplyTarget | null;
}

/** One open connection requirement as the job view shows it. */
export interface ThreadRequirement {
    provider: string;
    label: string;
    reason: 'missing' | 'ambiguous' | 'reconnect';
    source: 'create' | 'runtime';
    connectionId: string | null;
    target: string | null;
    createdAt: string;
}

type Wait = Pick<ThreadJob, 'waitReason' | 'waitingSince' | 'waitTerminalReason' | 'providerHold'>;

/** The stand-in account AUTH_MODE=none attributes every action to (server/src/db/migrate.ts). */
export const LOCAL_AUTHOR: ThreadUser = {
    id: 'cccccccc-0000-4000-8000-000000000001',
    login: '__local__',
    name: 'Local',
    avatarUrl: null,
};

/** Someone else in the org — the task the viewer did not start. */
const OTHER_AUTHOR: ThreadUser = {
    id: 'cccccccc-0000-4000-8000-000000000002',
    login: 'octo-reviewer',
    name: 'Octo Reviewer',
    avatarUrl: null,
};

const WORKER = 'e2e-worker';
const REPO = 'acme/widgets';
const REVIEW_WORKFLOW = 'github-review';

/** A thread parked on its review wait: open (no terminal reason), active since the publish. */
const OPEN_REVIEW_WAIT: Wait = {
    waitReason: 'review',
    waitingSince: '2026-09-01T12:30:00.000Z',
    waitTerminalReason: null,
    providerHold: null,
};

const NO_WAIT: Wait = { waitReason: null, waitingSince: null, waitTerminalReason: null, providerHold: null };

const publishLine = (branch: string, pr: number) =>
    `[driver] published ${branch} — https://github.com/${REPO}/pull/${pr}`;

/** A finished-run runtime: vitals cleared, the session's measured totals kept. */
const finishedRuntime = (sampledAt: string): ThreadRuntime => ({
    cpuPercent: null,
    memUsedMb: null,
    memPercent: null,
    activity: null,
    sampledAt,
    contextTokens: 30_433,
    costUsd: 0.01,
});

const liveRuntime = (activity: string, sampledAt: string): ThreadRuntime => ({
    cpuPercent: 12,
    memUsedMb: 300,
    memPercent: 2,
    activity,
    sampledAt,
});

type RunFields = Pick<ThreadJob, 'id' | 'command'> & Partial<Omit<ThreadJob, 'createdBy'>>;

/** One member, defaulting to a finished, succeeded, open run by the local author. The thread
 *  fields (`followUpTo`, `rootJobId`, `taskWallClockMs`, the wait) are `thread()`'s to set. */
function run(fields: RunFields): ThreadJob {
    const author = fields.author === undefined ? LOCAL_AUTHOR : fields.author;
    return {
        status: 'succeeded',
        attempts: 1,
        maxAttempts: 3,
        claimedBy: WORKER,
        stoppedBy: null,
        doneBy: null,
        archivedAt: null,
        archivedBy: null,
        sessionId: null,
        exitCode: 0,
        output: null,
        summary: null,
        answer: null,
        failureKind: null,
        failureCause: null,
        gates: null,
        runtime: null,
        repo: null,
        executor: 'main',
        executorScope: 'user',
        agentModel: null,
        resolvedModel: null,
        followUpTo: null,
        rootJobId: fields.id,
        workflowNode: null,
        workflowName: null,
        baseBranch: null,
        title: null,
        titleOrigin: null,
        titleRevision: 0,
        mode: fields.workflowName != null ? WORKFLOW_MODE : OBJECTIVE_MODE,
        doneAt: null,
        cancelRequestedAt: null,
        workspacePath: null,
        createdAt: '2026-09-01T12:00:00.000Z',
        startedAt: '2026-09-01T12:00:01.000Z',
        finishedAt: '2026-09-01T12:30:00.000Z',
        wallClockMs: 1_799_000,
        agentTurns: null,
        setupMs: null,
        interruptions: [],
        taskWallClockMs: null,
        publication: null,
        requestId: fields.id,
        waitingFor: [],
        hasTasksBelow: false,
        questions: [],
        attachments: [],
        connections: [],
        bindingRevision: 0,
        integrationRequirements: [],
        ...NO_WAIT,
        ...fields,
        author,
        executionUser: fields.executionUser === undefined ? author : fields.executionUser,
        actingFor: fields.actingFor === undefined ? null : fields.actingFor,
        agent: fields.agent === undefined ? null : fields.agent,
        orchestratorRootJobId: fields.orchestratorRootJobId === undefined ? null : fields.orchestratorRootJobId,
        subagent: null,
        createdBy: author?.id ?? null,
    };
}

/** Chain the runs (oldest first) the way `threadOf()` answers them: one root, each member the
 *  follow-up to the one before, the thread's clock and its wait carried on every member. */
function thread(runs: ThreadJob[], wait: Wait = NO_WAIT): ThreadJob[] {
    const root = runs[0]!.id;
    const clocks = runs.map((r) => r.wallClockMs).filter((ms): ms is number => ms !== null);
    const taskWallClockMs = clocks.length === 0 ? null : clocks.reduce((a, b) => a + b, 0);
    return runs.map((r, i) => ({
        ...r,
        followUpTo: i === 0 ? null : runs[i - 1]!.id,
        rootJobId: root,
        taskWallClockMs,
        ...wait,
    }));
}

/** The line the driver appends to a run's output when a gate fails it (driver/src/loop/loop-run.ts). */
const gateFailedLine = (gate: ThreadGate) =>
    `[driver] gate "${gate.name}" failed (exit ${gate.exitCode})\n${gate.output}`;

const unfinished = { exitCode: null, finishedAt: null, wallClockMs: null } as const;

/** Queued, never claimed: no worker, no session, no clock. */
export const queuedThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000101',
        command: 'queued and waiting for a worker',
        status: 'queued',
        attempts: 0,
        claimedBy: null,
        startedAt: null,
        ...unfinished,
    }),
]);

/** One requirement for a provider other than any real one, so a spec proves the block is provider-generic. */
export const requirement = (fields: Partial<ThreadRequirement> = {}): ThreadRequirement => ({
    provider: 'jira',
    label: 'Jira',
    reason: 'missing',
    source: 'runtime',
    connectionId: null,
    target: null,
    createdAt: '2026-09-01T12:05:00.000Z',
    ...fields,
});

/** The queued row a requirement holds: `create` never started, `runtime` ran and was handed back. */
export const heldThread = (...open: ThreadRequirement[]): ThreadJob[] =>
    thread([
        run({
            id: 'aaaaaaaa-0000-4000-8000-000000000111',
            command: 'queued and held for a connection',
            status: 'queued',
            attempts: 0,
            claimedBy: null,
            startedAt: null,
            integrationRequirements: open,
            ...unfinished,
        }),
    ]);

/** Running, with a live activity line and an output tall enough to clip the live well. */
export const runningThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000102',
        command: 'watch me run',
        status: 'running',
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000102',
        output: `${Array.from({ length: 80 }, (_, i) => `step ${i + 1} ok`).join('\n')}\nstep 81 running`,
        runtime: liveRuntime('→ Bash npm test', '2026-09-01T12:02:00.000Z'),
        ...unfinished,
    }),
]);

/** Still running, a stop requested: the request stamps `cancelRequestedAt` and `stoppedBy`. */
export const stoppingThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000103',
        command: 'stop me while I run',
        status: 'running',
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000103',
        output: 'step 1 ok\nstep 2 running',
        runtime: liveRuntime('→ Bash npm run build', '2026-09-01T12:02:00.000Z'),
        stoppedBy: LOCAL_AUTHOR,
        cancelRequestedAt: '2026-09-01T12:02:30.000Z',
        ...unfinished,
    }),
]);

/** Stopped and settled: the park clears `cancelRequestedAt`, `stoppedBy` stays. */
export const stoppedThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000104',
        command: 'stopped halfway',
        status: 'stopped',
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000104',
        output: 'step 1 ok\nstep 2 interrupted',
        // The park hands back the attempt the claim took.
        attempts: 0,
        stoppedBy: LOCAL_AUTHOR,
        exitCode: null,
        finishedAt: '2026-09-01T12:03:00.000Z',
        wallClockMs: 179_000,
    }),
]);

const parkedRoot = run({
    id: 'aaaaaaaa-0000-4000-8000-000000000105',
    command: 'fix the flaky retry and open a PR',
    repo: REPO,
    workflowName: REVIEW_WORKFLOW,
    workflowNode: 'verify',
    sessionId: 'bbbbbbbb-0000-4000-8000-000000000105',
    summary: 'Fixed the retry and opened a pull request for review.',
    output: `retry fixed\n${publishLine('factory/flaky-retry', 12)}`,
    gates: [{ name: 'test', status: 'passed', exitCode: 0, output: 'all green' }],
    runtime: finishedRuntime('2026-09-01T12:29:00.000Z'),
});

/** Terminal and parked on its review wait: succeeded, published, open, never marked done. */
export const parkedReviewWaitThread = thread([parkedRoot], OPEN_REVIEW_WAIT);

/** The same parked thread after Mark done: done stamped, the wait fields untouched — done does
 *  not close the wait row the thread reads its wait from. */
export const parkedReviewWaitDoneThread = thread(
    [
        {
            ...parkedRoot,
            id: 'aaaaaaaa-0000-4000-8000-000000000106',
            sessionId: 'bbbbbbbb-0000-4000-8000-000000000106',
            doneAt: '2026-09-01T13:00:00.000Z',
            doneBy: LOCAL_AUTHOR,
        },
    ],
    OPEN_REVIEW_WAIT
);

/** A review event woke the parked thread: the continuation is queued on the review node, a fresh
 *  session, and the wait stays open until it completes. */
export const wokenContinuationThread = thread(
    [
        {
            ...parkedRoot,
            id: 'aaaaaaaa-0000-4000-8000-000000000107',
            sessionId: 'bbbbbbbb-0000-4000-8000-000000000107',
        },
        run({
            id: 'aaaaaaaa-0000-4000-8000-000000000108',
            command: 'react to review',
            status: 'queued',
            attempts: 0,
            claimedBy: null,
            repo: REPO,
            workflowName: REVIEW_WORKFLOW,
            workflowNode: 'review',
            createdAt: '2026-09-01T12:45:00.000Z',
            startedAt: null,
            ...unfinished,
        }),
    ],
    OPEN_REVIEW_WAIT
);

/** The user asked for a follow-up on a parked thread: it runs on the root's session, off the
 *  graph, and the wait stays open over it. */
export const followUpOverWaitThread = thread(
    [
        {
            ...parkedRoot,
            id: 'aaaaaaaa-0000-4000-8000-000000000109',
            sessionId: 'bbbbbbbb-0000-4000-8000-000000000109',
        },
        run({
            id: 'aaaaaaaa-0000-4000-8000-000000000110',
            command: 'also cover the timeout path',
            status: 'running',
            repo: REPO,
            workflowName: REVIEW_WORKFLOW,
            sessionId: 'bbbbbbbb-0000-4000-8000-000000000109',
            output: 'reading src/retry.ts',
            runtime: liveRuntime('→ Read src/retry.ts', '2026-09-01T12:50:30.000Z'),
            createdAt: '2026-09-01T12:50:00.000Z',
            startedAt: '2026-09-01T12:50:01.000Z',
            ...unfinished,
        }),
    ],
    OPEN_REVIEW_WAIT
);

const failedLintGate: ThreadGate = {
    name: 'lint',
    status: 'failed',
    exitCode: 1,
    output: `error:${'0123456789abcdef'.repeat(25)}`,
};

/** A gate failed the run: the first failing gate fails the job, so the gates before it passed,
 *  none ran after it, and nothing was published. Its output is one long unbroken line. */
export const failedGateThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000111',
        command: 'tighten the lint config',
        status: 'failed',
        exitCode: 1,
        repo: REPO,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000111',
        summary: 'Tightened the lint config.',
        output: `lint config updated\n${gateFailedLine(failedLintGate)}`,
        gates: [
            { name: 'build', status: 'passed', exitCode: 0, output: 'built' },
            { name: 'test', status: 'passed', exitCode: 0, output: 'all green' },
            failedLintGate,
        ],
        runtime: finishedRuntime('2026-09-01T12:29:00.000Z'),
        // The install ran before the agent: shown beside the wall clock, apart from it.
        setupMs: 240_000,
        taskWallClockMs: 1_799_000,
    }),
]);

/** The agent itself failed: a non-zero exit, no gates run, no response captured. */
export const agentFailedThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000112',
        command: 'migrate the config loader',
        status: 'failed',
        exitCode: 1,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000112',
        output: 'reading config.ts\nError: agent exited with code 1',
        wallClockMs: 42_000,
        finishedAt: '2026-09-01T12:00:43.000Z',
    }),
]);

/** Succeeded and open, published to a pull request, with checks, a response and metadata. The
 *  command is long enough to wrap at a phone width. */
export const publishedThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000113',
        command: 'fix #177 please — rebuild the task detail layout and its outcome summary so it reads at every width',
        repo: REPO,
        exitCode: 0,
        summary: 'Rebuilt the task detail layout and outcome summary.',
        output: `hunk 1 applied\n${publishLine('fix/177', 9)}`,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000113',
        gates: [{ name: 'test', status: 'passed', exitCode: 0, output: 'all green' }],
        runtime: finishedRuntime('2026-09-01T12:02:00.000Z'),
        wallClockMs: 1_800_000,
    }),
]);

/** Succeeded and marked done. */
export const doneThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000114',
        command: 'closed task',
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000114',
        doneAt: '2026-09-01T13:00:00.000Z',
        doneBy: LOCAL_AUTHOR,
    }),
]);

const nopeLintGate: ThreadGate = { name: 'lint', status: 'failed', exitCode: 1, output: 'nope' };

/** One follow-up: the root published, the follow-up's lint gate failed it. */
export const followUpThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000115',
        command: 'root command',
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000115',
        summary: 'First pass done.',
        output: publishLine('fix/1', 1),
    }),
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000116',
        command: 'follow-up command',
        status: 'failed',
        exitCode: 1,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000116',
        summary: 'Adjustment applied.',
        output: gateFailedLine(nopeLintGate),
        gates: [nopeLintGate],
        createdAt: '2026-09-01T12:30:00.000Z',
        startedAt: '2026-09-01T12:30:01.000Z',
        finishedAt: '2026-09-01T12:45:00.000Z',
        wallClockMs: 899_000,
    }),
]);

/** Three runs: the root and two follow-ups, all succeeded, the last one published. */
export const multiFollowUpThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000117',
        command: 'add the export button',
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000117',
        summary: 'Added the export button.',
    }),
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000118',
        command: 'make it a CSV',
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000117',
        summary: 'Export now writes CSV.',
        createdAt: '2026-09-01T12:31:00.000Z',
        startedAt: '2026-09-01T12:31:01.000Z',
        finishedAt: '2026-09-01T12:40:00.000Z',
        wallClockMs: 539_000,
    }),
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000119',
        command: 'open a PR',
        repo: REPO,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000117',
        summary: 'Opened the pull request.',
        output: publishLine('feat/export', 21),
        createdAt: '2026-09-01T12:41:00.000Z',
        startedAt: '2026-09-01T12:41:01.000Z',
        finishedAt: '2026-09-01T12:44:00.000Z',
        wallClockMs: 179_000,
    }),
]);

/** Succeeded with a session but no captured response: no summary, no output. */
export const missingSummaryThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000120',
        command: 'seed task',
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000120',
    }),
]);

/** Terminal with no session to resume — a follow-up starts a fresh session. */
export const sessionlessThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000121',
        command: 'sessionless task',
    }),
]);

/** Started by someone other than the viewer. */
export const otherAuthorThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000122',
        command: 'refactor the billing module',
        author: OTHER_AUTHOR,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000122',
        summary: 'Split billing into invoices and payments.',
    }),
]);

/** A pre-accounts row: no author. Everything else it carries lives in the job table alone, which
 *  is what lets the parity check seed it into the real board. */
export const nullAuthorThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000123',
        command: 'a task from before accounts',
        author: null,
        repo: REPO,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000123',
        summary: 'Bumped the dependency.',
        output: `bumped\n${publishLine('chore/bump', 33)}`,
        gates: [{ name: 'test', status: 'passed', exitCode: 0, output: 'all green' }],
        runtime: finishedRuntime('2026-09-01T12:29:00.000Z'),
    }),
]);

/** Interrupted twice by the infrastructure and then succeeded: both attempts were
 *  refunded, so the run spent one try. */
export const interruptedThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000127',
        command: 'a task the infrastructure interrupted twice',
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000127',
        summary: 'Finished on the third claim.',
        interruptions: [
            { at: '2026-09-01T12:05:00.000Z', reason: 'the driver was drained', claimSeq: 1, refunded: true },
            {
                at: '2026-09-01T12:12:00.000Z',
                reason: 'infrastructure loss: the runner pod was deleted before it exited (Evicted)',
                claimSeq: 2,
                refunded: true,
            },
        ],
    }),
]);

/** A measured block of exactly these tokens; a type left out was never measured (null, never zero). */
export function measuredBlock(tokens: Partial<Tokens>): UsageBlock {
    const t: Tokens = { input: null, output: null, cacheRead: null, cacheCreation: null, ...tokens };
    const precision = (v: number | null) => (v === null ? null : ('exact' as const));
    return {
        ...emptyBlock('measured'),
        tokens: t,
        assigned: t,
        precision: {
            input: precision(t.input),
            output: precision(t.output),
            cacheRead: precision(t.cacheRead),
            cacheCreation: precision(t.cacheCreation),
        },
    };
}

/** The gate and PR half of an activity answer when the board recorded nothing: null counts, never zeros. */
const NO_RECORDS = (() => {
    const gates = {
        coverage: null,
        executions: null,
        byOutcome: null,
        measuredMs: null,
        measuredCount: 0,
        unmeasuredCount: 0,
        reused: [],
        observed: null,
    };
    const prs = { coverage: null, counts: null, operations: [], distinct: [] };
    return { gates, prs, taskActivity: { gates, prs } };
})();

/**
 * The activity payload a mocked thread answers with: the newest run
 * measured on three of the four token types (cache creation was never measured: null, rendered
 * "—"), plus the canonical task around it - the thread's other runs unmeasured and one review run
 * that is not a row of the thread - so the page's activity summary and statistics modal render
 * figures, the "—" and the review note. A thread whose newest run has no session answers the
 * unmeasured payload. The page fetches `GET /api/jobs/:id/activity` once, for the newest run, beside
 * its thread poll - a mocked thread must answer that too, or the real board 404s a task id the
 * fixture only names, and the console watcher fails the spec.
 */
export function mockedActivityOf(jobs: readonly ThreadJob[]): unknown {
    const head = jobs[jobs.length - 1] ?? null;
    const base = {
        jobId: head?.id ?? null,
        sessionId: head?.sessionId ?? null,
        from: head?.startedAt ?? null,
        to: head?.finishedAt ?? head?.startedAt ?? null,
        bucketMs: null,
        buckets: [],
        ...NO_RECORDS,
    };
    if (head === null || head.sessionId === null) return { ...base, usage: emptyBlock('unmeasured'), task: null };
    const mine = measuredBlock({ input: 1200, output: 300, cacheRead: 9000 });
    const review = measuredBlock({ input: 40, output: 10 });
    const run = (job: ThreadJob, kind: 'run' | 'follow-up', usage: UsageBlock) => ({
        jobId: job.id,
        kind,
        reviewOf: null,
        live: false,
        operational: true,
        startedAt: job.startedAt,
        endedAt: job.finishedAt,
        usage,
    });
    const runs = [
        ...jobs.slice(0, -1).map((job, index) => run(job, index === 0 ? 'run' : 'follow-up', emptyBlock('unmeasured'))),
        run(head, jobs.length === 1 ? 'run' : 'follow-up', mine),
        {
            jobId: 'cccccccc-0000-4000-8000-000000000001',
            kind: 'review',
            reviewOf: head.id,
            live: false,
            operational: false,
            startedAt: head.finishedAt,
            endedAt: head.finishedAt,
            usage: review,
        },
    ];
    return {
        ...base,
        usage: mine,
        task: {
            taskId: jobs[0]!.id,
            removed: false,
            usage: {
                ...measuredBlock({ input: 1240, output: 310, cacheRead: 9000 }),
                counts: { sessions: 1, runs: 2, tasks: 1 },
            },
            runs,
            taskOwned: null,
        },
    };
}

/**
 * The activity payload of a task with everything the statistics modal can show: runs
 * [run, follow-up, review of the newest], model rows (a `[1m]` raw variant with `main`/`subagent`
 * children, and an `unknown` row), a type measured by one of two sessions, an estimated cache read,
 * located-nowhere tokens, and a task-owned amount with no run. The task total deliberately differs
 * from the newest run's, so a spec that sees the task figures proves the modal reads `task.usage`.
 * `live` makes the newest run provisional.
 */
export function measuredActivityOf(jobs: readonly ThreadJob[], options: { live?: boolean } = {}): unknown {
    const head = jobs[jobs.length - 1]!;
    const live = options.live === true;
    const modelA: UsageRow = {
        model: 'model-a',
        rawModels: ['model-a', 'model-a[1m]'],
        querySource: null,
        tokens: { input: 5000, output: 900, cacheRead: 40_000, cacheCreation: 700 },
        children: [
            {
                model: 'model-a',
                rawModels: [],
                querySource: 'main',
                tokens: { input: 4000, output: 700, cacheRead: 30_000, cacheCreation: 700 },
            },
            {
                model: 'model-a',
                rawModels: [],
                querySource: 'subagent',
                tokens: { input: 1000, output: 200, cacheRead: 10_000, cacheCreation: null },
            },
        ],
    };
    const unknown: UsageRow = {
        model: 'unknown',
        rawModels: [],
        querySource: null,
        tokens: { input: 100, output: 20, cacheRead: null, cacheCreation: null },
    };
    const precision = { input: 'exact', output: 'exact', cacheRead: 'estimated', cacheCreation: 'exact' } as const;
    const block = (tokens: Tokens, over: Partial<UsageBlock> = {}): UsageBlock => ({
        ...emptyBlock('measured'),
        tokens,
        assigned: tokens,
        precision,
        ...over,
    });
    const newest = block(
        { input: 2000, output: 400, cacheRead: 15_000, cacheCreation: 300 },
        { rows: [modelA], provisional: live, counts: { sessions: 1, runs: 1, tasks: 1 } }
    );
    const first = block({ input: 3100, output: 520, cacheRead: 25_000, cacheCreation: null }, { rows: [unknown] });
    const review = block({ input: 40, output: 10, cacheRead: null, cacheCreation: null });
    const owned = block(
        { input: 500, output: null, cacheRead: null, cacheCreation: null },
        {
            unassigned: [
                { reason: 'no-segment', tokens: { input: 500, output: null, cacheRead: null, cacheCreation: null } },
            ],
        }
    );
    const total = block(
        { input: 5640, output: 930, cacheRead: 40_000, cacheCreation: 300 },
        {
            rows: [modelA, unknown],
            provisional: live,
            unlocated: { input: 1234, output: null, cacheRead: null, cacheCreation: null },
            coverage: {
                input: { measured: 2, contributors: 2 },
                output: { measured: 2, contributors: 2 },
                cacheRead: { measured: 2, contributors: 2 },
                cacheCreation: { measured: 1, contributors: 2 },
            },
            counts: { sessions: 2, runs: 3, tasks: 1 },
        }
    );
    const run = (job: ThreadJob, kind: 'run' | 'follow-up', usage: UsageBlock) => ({
        jobId: job.id,
        kind,
        reviewOf: null,
        live: live && job.id === head.id,
        operational: true,
        startedAt: job.startedAt,
        endedAt: job.finishedAt,
        usage,
    });
    return {
        ...NO_RECORDS,
        jobId: head.id,
        sessionId: head.sessionId,
        from: head.startedAt,
        to: head.finishedAt ?? head.startedAt,
        bucketMs: 300_000,
        buckets: [
            {
                start: '2026-09-01T12:00:00.000Z',
                tokens: { input: 900, output: 100, cacheRead: 6000, cacheCreation: 300 },
                edits: 1,
            },
            {
                start: '2026-09-01T12:05:00.000Z',
                tokens: { input: 1100, output: 300, cacheRead: 9000, cacheCreation: null },
                edits: 2,
            },
        ],
        usage: newest,
        task: {
            taskId: jobs[0]!.id,
            removed: false,
            usage: total,
            runs: [
                ...jobs.slice(0, -1).map((job, index) => run(job, index === 0 ? 'run' : 'follow-up', first)),
                run(head, jobs.length === 1 ? 'run' : 'follow-up', newest),
                {
                    jobId: 'cccccccc-0000-4000-8000-000000000002',
                    kind: 'review',
                    reviewOf: head.id,
                    live: false,
                    operational: false,
                    startedAt: head.finishedAt,
                    endedAt: head.finishedAt,
                    usage: review,
                },
            ],
            taskOwned: owned,
        },
    };
}

/** What the tree-budget read answers for a task whose budgets have room: nothing is shown. */
const ROOMY_BUDGET = {
    descendants: { used: 0, max: 100, branch: { taskId: '00000000-0000-4000-8000-000000000000', used: 0 } },
    tokens: { used: 0, max: null, branch: { taskId: '00000000-0000-4000-8000-000000000000', used: 0 } },
};

/** A task of the tree, as `GET /api/jobs/:id/tree` lists it (`TaskTreeNode` in server/src/db/jobs/job-store-tree.ts). */
export interface TreeFixtureNode {
    taskId: string;
    parentTaskId: string | null;
    title: string;
    kind: 'task' | 'subtask';
    repo: string | null;
    agent: string | null;
    executor: string | null;
    headRunId: string;
    status: ThreadStatus;
    cancelRequestedAt: string | null;
    doneAt: string | null;
    archivedAt: string | null;
    waitReason: string | null;
    waitTerminalReason: string | null;
    needsAnswer: boolean;
    open: boolean;
    waits: {
        mode: 'all' | 'any';
        deadlineAt: string;
        requests: { taskId: string | null; answered: boolean }[];
    }[];
    tokens: number | null;
}

export interface TreeFixtureQuestion {
    taskId: string;
    title: string;
    jobId: string;
    question: ThreadQuestion;
}

/** What `GET /api/jobs/:id/tree` answers (`TaskTree` in server/src/db/jobs/job-store-tree.ts). */
export interface TreeFixture {
    taskId: string;
    above: { taskId: string; title: string }[];
    total: number;
    counts: { open: number; questions: number; failed: number; finished: number };
    tasks: TreeFixtureNode[];
    tokens: { used: number; reported: number };
    questions: { total: number; items: TreeFixtureQuestion[] };
}

/** One tree node with the defaults of a running task by the local executor; `open` follows the status unless given. */
export function treeNode(
    fields: Pick<TreeFixtureNode, 'taskId' | 'title'> & Partial<TreeFixtureNode>
): TreeFixtureNode {
    const status = fields.status ?? 'running';
    return {
        parentTaskId: null,
        kind: 'task',
        repo: null,
        agent: null,
        executor: 'main',
        headRunId: fields.taskId,
        status,
        cancelRequestedAt: null,
        doneAt: null,
        archivedAt: null,
        waitReason: null,
        waitTerminalReason: null,
        needsAnswer: false,
        open: status === 'queued' || status === 'running' || status === 'failed' || status === 'dead',
        waits: [],
        tokens: null,
        ...fields,
    };
}

/**
 * A tree as the board would read it for its first node: the counts, the total and the token sum follow from the nodes,
 * the way the board derives them. `total` overrides for a cut list (the nodes are what fits, the total is what exists),
 * and `questions` lists the open questions of the whole tree.
 */
export function treeOf(
    nodes: TreeFixtureNode[],
    extra: {
        above?: TreeFixture['above'];
        total?: number;
        counts?: Partial<TreeFixture['counts']>;
        questions?: TreeFixtureQuestion[];
        questionsTotal?: number;
    } = {}
): TreeFixture {
    const below = nodes.slice(1);
    const failed = (node: TreeFixtureNode) =>
        node.open &&
        (node.status === 'failed' || node.status === 'dead') &&
        !node.needsAnswer &&
        node.waits.length === 0;
    const questions = extra.questions ?? [];
    return {
        taskId: nodes[0]!.taskId,
        above: extra.above ?? [],
        total: extra.total ?? below.length,
        counts: {
            open: below.filter((node) => node.open).length,
            questions: below.filter((node) => node.needsAnswer).length,
            failed: below.filter(failed).length,
            finished: below.filter((node) => !node.open).length,
            ...extra.counts,
        },
        tasks: nodes,
        tokens: {
            used: nodes.reduce((sum, node) => sum + (node.tokens ?? 0), 0),
            reported: nodes.filter((node) => node.tokens !== null).length,
        },
        questions: { total: extra.questionsTotal ?? questions.length, items: questions },
    };
}

/** The tree of a task nothing is below: the task itself, no waits, no questions. */
export const loneTreeOf = (taskId: string): TreeFixture =>
    treeOf([treeNode({ taskId, title: 'Task', status: 'succeeded', open: false })]);

const COORDINATOR_ID = '5c1e07ab-0000-4000-8000-000000000201';
const COORDINATOR_WAIT_AT = '2026-09-01T18:40:00.000Z';
const API_ID = 'aaaaaaaa-0000-4000-8000-000000000202';
const MENU_ID = 'aaaaaaaa-0000-4000-8000-000000000203';
const GUIDE_ID = 'aaaaaaaa-0000-4000-8000-000000000204';
const MEASURE_ID = 'c48e7d21-0000-4000-8000-000000000205';
const NOTES_ID = 'aaaaaaaa-0000-4000-8000-000000000206';
const DATES_ID = 'aaaaaaaa-0000-4000-8000-000000000207';

/** The coordinator of the design: it split a job into three tasks and waits for all of them. Its run ended; the task did not. */
export const coordinatorThread = thread([
    run({
        id: COORDINATOR_ID,
        command: 'Ship saved filters for the orders list: API, menu and user docs. Split the work as you see fit.',
        title: 'Ship saved filters for the orders list',
        titleOrigin: 'user',
        summary:
            'I split this into three tasks and compared the filter libraries first. I continue when all three are finished.',
        waitingFor: [
            {
                waitId: 'dddddddd-0000-4000-8000-000000000201',
                requestId: COORDINATOR_ID,
                answered: 0,
                expected: 3,
                mode: 'all',
                deadlineAt: COORDINATOR_WAIT_AT,
            },
        ],
    }),
]);

const MENU_QUESTION: ThreadQuestion = {
    id: 'toolu_menu_1',
    attempt: 1,
    questions: [
        {
            question: 'Who should see a saved filter?',
            header: 'Scope',
            multiSelect: false,
            options: [
                { label: 'Only its author', description: 'Simplest. Sharing can follow later.' },
                { label: 'Everyone in the workspace', description: 'Needs a name and an owner on each filter.' },
            ],
        },
    ],
    status: 'pending',
    answerable: true,
    answers: null,
    answeredBy: null,
    answeredByTask: null,
    workAskedBy: 'task',
    askedAt: '2026-09-01T18:20:00.000Z',
    answeredAt: null,
};

/** The tree of `coordinatorThread`: four open tasks (one asks, one failed subtask), two finished. */
export const coordinatorTree: TreeFixture = treeOf(
    [
        treeNode({
            taskId: COORDINATOR_ID,
            title: 'Ship saved filters for the orders list',
            status: 'succeeded',
            open: true,
            waits: [
                {
                    mode: 'all',
                    deadlineAt: COORDINATOR_WAIT_AT,
                    requests: [
                        { taskId: API_ID, answered: false },
                        { taskId: MENU_ID, answered: false },
                        { taskId: GUIDE_ID, answered: false },
                    ],
                },
            ],
            tokens: 48_210,
        }),
        treeNode({
            taskId: MENU_ID,
            parentTaskId: COORDINATOR_ID,
            title: 'Build the filter menu',
            agent: 'ui-builder',
            repo: 'web-app',
            needsAnswer: true,
            tokens: 87_000,
        }),
        treeNode({
            taskId: API_ID,
            parentTaskId: COORDINATOR_ID,
            title: 'Add saved filters to the orders API',
            executor: 'Claude Code',
            repo: 'web-api',
            tokens: 133_000,
        }),
        treeNode({
            taskId: MEASURE_ID,
            parentTaskId: API_ID,
            title: 'Measure the orders query with five filters',
            kind: 'subtask',
            executor: 'Claude Code',
            repo: 'web-api',
            status: 'failed',
            tokens: 9_120,
        }),
        treeNode({
            taskId: GUIDE_ID,
            parentTaskId: COORDINATOR_ID,
            title: 'Write the user guide for saved filters',
            agent: 'docs-writer',
            repo: 'web-app',
            status: 'queued',
        }),
        treeNode({
            taskId: NOTES_ID,
            parentTaskId: COORDINATOR_ID,
            title: 'Update the release notes',
            status: 'succeeded',
            tokens: 21_000,
        }),
        treeNode({
            taskId: DATES_ID,
            parentTaskId: COORDINATOR_ID,
            title: 'Fix the date filter offset',
            status: 'succeeded',
            tokens: 19_541,
        }),
    ],
    {
        questions: [{ taskId: MENU_ID, title: 'Build the filter menu', jobId: MENU_ID, question: MENU_QUESTION }],
    }
);

/** The ids of `coordinatorTree`'s tasks, for a spec that names them. */
export const COORDINATOR_TASKS = {
    coordinator: COORDINATOR_ID,
    api: API_ID,
    menu: MENU_ID,
    guide: GUIDE_ID,
    measure: MEASURE_ID,
    notes: NOTES_ID,
    dates: DATES_ID,
} as const;

/**
 * Answer the page's reads of the budget and the tasks below for a task the board does not hold: the real board
 * would 404 a fixture's id, and a task page whose tile reads an error is not what the spec is about. The tree is a lone
 * task unless `tree` is given (then it answers every id with it).
 */
export async function routeTreeReads(page: Page, tree?: TreeFixture | ((id: string) => TreeFixture)): Promise<void> {
    await page.unroute('**/api/jobs/*/tree-budget');
    await page.route('**/api/jobs/*/tree-budget', (route) => {
        const [, id] = /\/api\/jobs\/([^/]+)\/tree-budget/.exec(route.request().url()) ?? [];
        return route.fulfill({ json: { rootTaskId: id, ...ROOMY_BUDGET } });
    });
    await page.unroute('**/api/jobs/*/tree');
    await page.route('**/api/jobs/*/tree', (route) => {
        const [, id] = /\/api\/jobs\/([^/]+)\/tree/.exec(route.request().url()) ?? [];
        const body = typeof tree === 'function' ? tree(id!) : (tree ?? loneTreeOf(id!));
        return route.fulfill({ json: body });
    });
}

/** Answer every thread poll on the page with `jobs` — the rest of the page stays the real board's. */
export async function routeThread(page: Page, jobs: readonly ThreadJob[]): Promise<void> {
    await routeTreeReads(page);
    await page.unroute('**/api/jobs/*/thread*');
    await page.route('**/api/jobs/*/thread*', (route) => route.fulfill({ json: { jobs } }));
    await page.unroute('**/api/jobs/*/activity');
    await page.route('**/api/jobs/*/activity', (route) => route.fulfill({ json: mockedActivityOf(jobs) }));
}

/** The same thread queued by `author` — every member, the way the board attributes a chain. Only
 *  the task's author is offered a follow-up, so a spec that needs the composer re-authors
 *  a fixture to whoever is signed in. */
export function authoredBy(jobs: readonly ThreadJob[], author: ThreadUser | null): ThreadJob[] {
    return jobs.map((job) => ({ ...job, author, createdBy: author?.id ?? null, executionUser: author }));
}

/** The signed-in account, as a thread author. Under AUTH_MODE=none this is the stand-in account,
 *  whose id the database mints — not `LOCAL_AUTHOR.id` — so it is read, never assumed. */
export async function sessionAuthor(page: Page): Promise<ThreadUser> {
    const response = await page.request.get('/api/auth/me');
    const me = (await response.json()) as { user: { id: string; login: string; name: string | null } };
    return { id: me.user.id, login: me.user.login, name: me.user.name, avatarUrl: null };
}

/** The parked task's first state, before it parked: the same id, still running, no wait yet. */
export const parkedReviewWaitRunningThread = thread([
    {
        ...parkedRoot,
        status: 'running',
        summary: null,
        output: 'reading src/retry.ts',
        gates: null,
        runtime: liveRuntime('→ Edit src/retry.ts', '2026-09-01T12:10:00.000Z'),
        ...unfinished,
    },
]);

/** `parkedReviewWaitThread` after Mark done, keeping its id so one task can be followed through
 *  every state — `parkedReviewWaitDoneThread` is the same state under an id of its own. */
export const parkedReviewWaitMarkedDoneThread = thread(
    [{ ...parkedRoot, doneAt: '2026-09-01T13:00:00.000Z', doneBy: LOCAL_AUTHOR }],
    OPEN_REVIEW_WAIT
);

/** `failedGateThread` after its author asked for another pass: the follow-up is queued on the
 *  root's session and repo, which is what the board gives a follow-up. */
export const failedGateFollowUpThread = thread([
    failedGateThread[0]!,
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000125',
        command: 'fix the lint failures and keep the stricter rules',
        status: 'queued',
        attempts: 0,
        claimedBy: null,
        repo: REPO,
        sessionId: failedGateThread[0]!.sessionId,
        createdAt: '2026-09-01T12:40:00.000Z',
        startedAt: null,
        ...unfinished,
    }),
]);

/** The inbox row the board would answer for `jobs`' thread — the root's identity, the head's state. */
export function taskSummaryOf(jobs: readonly ThreadJob[]) {
    const root = jobs[0]!;
    const head = jobs[jobs.length - 1]!;
    return {
        id: root.id,
        command: root.command,
        title: root.title,
        titleOrigin: root.titleOrigin,
        status: head.status,
        cancelRequestedAt: head.cancelRequestedAt,
        doneAt: head.doneAt,
        archivedAt: root.archivedAt,
        repo: head.repo,
        executor: head.executor,
        author: root.author,
        activity: null,
        summary: head.summary,
        waitReason: head.waitReason,
        waitingSince: head.waitingSince,
        waitTerminalReason: head.waitTerminalReason,
        createdAt: root.createdAt,
        activityAt: head.doneAt ?? head.finishedAt ?? head.createdAt,
        needsAnswer: jobs.some((job) => job.questions.some((question) => question.answerable)),
        waitsForTasks: head.waitingFor.length > 0,
    };
}

const LONG_REPO = `acme/${'very-long-repository-name-'.repeat(4)}`;
const LONG_BRANCH = `fix/${'an-unbroken-branch-name-'.repeat(6)}`;

/** Someone whose login and name never break — the byline must wrap or clip in its own row. */
const LONG_AUTHOR: ThreadUser = {
    id: 'cccccccc-0000-4000-8000-000000000003',
    login: 'a-contributor-with-an-unbroken-login-'.repeat(2),
    name: 'Averyveryverylongfirstnamewithoutanyspaces Andanequallylongsurname',
    avatarUrl: null,
};

const longGate: ThreadGate = {
    name: `integration-${'suite-'.repeat(12)}`,
    status: 'failed',
    exitCode: 1,
    output: `FAIL:${'x'.repeat(2_000)}`,
};

/** Every string the detail page renders is one unbroken run (issue 287): command, repository,
 *  author, summary, branch, gate name and a 2,000-character log line. The page must hold its
 *  width and let the log scroll inside its own well. */
export const longContentThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000126',
        command: 'refactor-'.repeat(24),
        status: 'failed',
        exitCode: 1,
        author: LONG_AUTHOR,
        repo: LONG_REPO,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000126',
        summary: 'Unbroken'.repeat(30),
        output: [
            '0123456789'.repeat(200),
            `[driver] published ${LONG_BRANCH} — https://github.com/${LONG_REPO}/pull/42`,
            gateFailedLine(longGate),
        ].join('\n'),
        gates: [{ name: 'build', status: 'passed', exitCode: 0, output: 'built' }, longGate],
        runtime: finishedRuntime('2026-09-01T12:29:00.000Z'),
    }),
]);

const WIDE_URL = `https://example.com/${'segment/'.repeat(40)}file.ts?query=${'a1b2c3'.repeat(40)}`;
const WIDE_TABLE = [
    `| ${'column-one-'.repeat(8)} | ${'column-two-'.repeat(8)} | ${'column-three-'.repeat(8)} |`,
    `| ${'-'.repeat(88)} | ${'-'.repeat(88)} | ${'-'.repeat(88)} |`,
    `| ${'cell-a-'.repeat(12)} | ${'cell-b-'.repeat(12)} | ${'cell-c-'.repeat(12)} |`,
].join('\n');

/** The conversation's own prose: a prompt, a summary and a live run whose every line is wider
 *  than any phone — a URL, a code line, a pipe table, an unbroken token. The chat must hold the
 *  viewport and let only its blocks scroll. */
export const longChatThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000127',
        command: `look at ${WIDE_URL} and ${'prompt'.repeat(60)}`,
        summary: [
            `See ${WIDE_URL}`,
            `const result = await fetchEverything(${'argument, '.repeat(24)});`,
            WIDE_TABLE,
            'Unbroken'.repeat(60),
        ].join('\n'),
        output: [WIDE_TABLE, `$ curl ${WIDE_URL}`, '0123456789'.repeat(200)].join('\n'),
        gates: [{ name: 'build', status: 'passed', exitCode: 0, output: WIDE_TABLE }],
        runtime: finishedRuntime('2026-09-01T12:29:00.000Z'),
    }),
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000128',
        command: `and ${WIDE_URL}`,
        status: 'running',
        attempts: 1,
        repo: REPO,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000127',
        createdAt: '2026-09-01T12:40:00.000Z',
        startedAt: '2026-09-01T12:40:05.000Z',
        ...unfinished,
        output: [WIDE_TABLE, `$ curl ${WIDE_URL}`, '0123456789'.repeat(200)].join('\n'),
        runtime: liveRuntime(`reading ${WIDE_URL}`, '2026-09-01T12:41:00.000Z'),
    }),
]);

/**
 * The measured task plus its gate and PR activity: three gate executions (two passed,
 * one failed) none of which carries a timing, so the duration is "-" and the coverage partial; one
 * completion check that reused an earlier pass; and one PR touched by two operations, so operations
 * (2) and distinct PRs (1) differ.
 */
export function recordedActivityOf(jobs: readonly ThreadJob[]): unknown {
    const head = jobs[jobs.length - 1]!;
    const none = { passed: 0, failed: 0, setup_failed: 0, not_started: 0, incomplete: 0, running: 0, unknown: 0 };
    const url = 'https://github.com/acme/web/pull/7';
    const gates = {
        coverage: 'partial',
        executions: 3,
        byOutcome: { ...none, passed: 2, failed: 1 },
        measuredMs: null,
        measuredCount: 0,
        unmeasuredCount: 3,
        reused: [
            {
                jobId: head.id,
                gate: 'lint',
                executionId: '0a1b2c3d-0000-4000-8000-000000000001',
                finishedAt: null,
                reason: 'tree unchanged',
            },
        ],
        observed: { executions: 0, byOutcome: none },
    };
    const prs = {
        coverage: 'complete',
        counts: { operations: 2, distinct: 1 },
        operations: [
            {
                jobId: head.id,
                operationId: 'aaaaaaaa-0000-4000-8000-000000000001',
                kind: 'created',
                repo: 'acme/web',
                number: 7,
                url,
            },
            {
                jobId: head.id,
                operationId: 'aaaaaaaa-0000-4000-8000-000000000002',
                kind: 'reused',
                repo: 'acme/web',
                number: 7,
                url,
            },
        ],
        distinct: [{ repo: 'acme/web', number: 7, url }],
    };
    return { ...(measuredActivityOf(jobs) as object), gates, prs, taskActivity: { gates, prs } };
}

/** The `startedAt` of `closingGatesThread`'s running gate: the spec pins the clock 134 s after it. */
export const CLOSING_GATE_STARTED_AT = '2026-09-01T12:10:00.000Z';

/** The agent finished and the close phase is walking its gates: three passed, one running, one pending. */
export const closingGatesThread = thread([
    run({
        id: 'aaaaaaaa-0000-4000-8000-000000000130',
        command: 'tighten the lint config',
        status: 'running',
        repo: REPO,
        sessionId: 'bbbbbbbb-0000-4000-8000-000000000130',
        output: 'lint config updated\nagent done',
        gates: [
            { name: 'build', status: 'passed', exitCode: 0, output: 'built' },
            { name: 'test', status: 'passed', exitCode: 0, output: 'all green' },
            { name: 'typecheck', status: 'passed', exitCode: 0, output: 'clean' },
            { name: 'lint', status: 'running', exitCode: null, output: null, startedAt: CLOSING_GATE_STARTED_AT },
            { name: 'prettier', status: 'pending', exitCode: null, output: null },
        ],
        runtime: liveRuntime('→ closing', '2026-09-01T12:12:00.000Z'),
        ...unfinished,
    }),
]);
