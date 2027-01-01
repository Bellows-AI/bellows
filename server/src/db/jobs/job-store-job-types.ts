/** The job record and the vocabulary around it: status, outcome, failure kinds, gate reports, vitals, and the lease/settle results. Types only. */

import type { SourceChanged } from './source-changed.js';
import type {
    AgentInvocationSource,
    AttachmentMeta,
    ExecutorScope,
    GateResult,
    JobMode,
    JobSubagent,
    ProviderHold,
    ReplyTarget,
    TaskTitleOrigin,
    UserRef,
} from '@factory-ai/core/contract';
import type { PublicationState } from '../pr-lifecycle-store.js';
import type { JobQuestion } from './job-store-questions.js';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'dead' | 'stopped';

/**
 * Why a settle long-poll returned: the thread's chain head is `terminal`, an open workflow wait
 * has it `parked` (nothing the poller does moves it), the running head has a pending `answerable`
 * agent question (`question`: only a person's answer moves it), or the hold's deadline passed with
 * the thread still moving (`timeout`). The wire value, copied by `cli/src/board.ts`.
 */
export type SettleResult = 'terminal' | 'parked' | 'question' | 'timeout';

/** The settle long-poll's answer: the result, and the thread identity it was judged on. */
export interface SettleOutcome {
    result: SettleResult;
    rootJobId: string;
    headJobId: string;
    headStatus: JobStatus;
    /** The open wait's reason when `parked`, else null. */
    waitReason: string | null;
    /** The head's oldest pending answerable question when `question`, else null. */
    questionId: string | null;
}

/** What a worker may report. 'dead' is the board's verdict, never a worker's. */
export type JobOutcome = 'succeeded' | 'failed';

/**
 * The structured terminal reason of a run, stored as `job.failure_kind` and served on
 * every job read: why a failed run failed — the timeout kill, a prompt-cache loss, an agent
 * reporting itself blocked, a failed gate, an unlanded publish, a failed block-helper, a dead
 * declared service, or the runner erroring. Null is "not a failure": a success, or a row older
 * than the column (044). Copied here rather than imported because the driver depends on nothing;
 * the spellings are a wire contract kept in step by the route's validation.
 */
export type FailureKind =
    | 'timeout'
    | 'cache_lost'
    | 'blocked'
    | 'gate'
    | 'publish'
    | 'helper'
    | 'services'
    | 'config'
    | 'policy'
    | 'checkpoint_unrestorable'
    | 'attachment_unavailable'
    | 'skill_unavailable'
    | 'runner_error';

/**
 * What lies under a `gate`, `publish` or `helper` failure, stored as
 * `job.failure_cause`: a conflict or failed check, a transport loss or an environment fault, a refusal or bad configuration. Null on every other kind. Copied from the driver's `board.ts`, which depends on nothing.
 */
export type FailureCause = 'verification' | 'conflict' | 'denied' | 'config' | 'transport' | 'environment' | 'unknown';

/** Where one declared gate is, right now. 'pending' is a gate not yet started, 'running' the worker's claim, the others its verdict. */
export interface GateReport {
    name: string;
    status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
    exitCode: number | null;
    /** When the gate started (ISO): a `running` entry's, kept on the settled one; absent on a gate not run. */
    startedAt?: string;
    /** When the gate settled (ISO); only on a settled entry that ran. */
    finishedAt?: string;
    /** The deadline the gate ran under, in ms; only on a settled entry that ran. */
    timeoutMs?: number;
    /** Set when the gate was killed at that deadline: the driver's outcome, never inferred from elapsed time. */
    timedOut?: true;
    /** The gate's tail. Bounded by the driver's window; truncated again at the route. */
    output: string | null;
    /** The recorded execution this entry is; absent for a gate no record covers. */
    executionId?: string;
    /** What the gate recorded beside its tail: failed tests, selection, slowest files, resources. */
    result?: GateResult;
    /** Set when the gate was not launched but served from an earlier verified pass. */
    reused?: { executionId: string; finishedAt: string | null; reason: string };
}

/**
 * The latest stored verdict of one declared gate in the task's thread, as a claim carries it: what
 * `factory-gate <name> --last` answers. `output` is bounded like `{{gate.output}}`.
 */
export interface LastGateReport {
    name: string;
    status: 'passed' | 'failed';
    exitCode: number | null;
    output: string | null;
    /** What the gate recorded beside its tail, when it did. */
    result?: GateResult;
    /** The recorded run this report is — for a reused pass, the run it was served from: the key of its log stream. */
    executionId?: string;
}

/**
 * One declared service of the attempt's `.bellows.yaml`, as the driver's platform reports it:
 * the declared name (the DNS name inside the job), the image, and a lowercase state word —
 * docker's container State, or the pod phase under kubernetes.
 */
export interface ServiceStatus {
    name: string;
    image: string;
    state: string;
    /** Why a dead service died: present only once the driver read its ending. */
    exitCode?: number | null;
    reason?: string | null;
    logTail?: string;
    hint?: string;
}

/**
 * One model's usage over a run: four token counts and the dollars the executor reported. A figure the
 * executor did not report is null — never 0, which means zero usage.
 */
export interface ModelUsage {
    model: string;
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheCreation: number | null;
    costUsd: number | null;
}

/**
 * The running attempt's vitals, sampled by the driver off its runner container and reported beside
 * the output tail: whether the container is actually doing work (CPU, memory) and what the agent
 * says it is doing right now (the stream's last line, its tool call most often). Current/last
 * state only — this is the "is it stuck or working" answer, not a sampling history. Null on every
 * job with no sample yet (a fresh attempt, or a kubernetes runner, which reports none).
 */
export interface RuntimeVitals {
    /** Whole-container CPU, percent of one host core; null when it could not be read this round. */
    cpuPercent: number | null;
    /** Resident memory, in MiB; null when it could not be read this round. */
    memUsedMb: number | null;
    /** Resident memory against the container's limit, percent; null when the daemon reports none. */
    memPercent: number | null;
    /** The agent's newest output line, ANSI-stripped and capped — the current tool call, usually. */
    activity: string | null;
    /** When the driver took the sample. A reader can see staleness from this alone. */
    sampledAt: string;
    /**
     * The run's usage per model, read by the runner from the executor's own session record at close and
     * stored with the verdict, beside `contextTokens` and `costUsd`. Absent when the read answered none —
     * not reported, never an empty list.
     */
    modelUsage?: ModelUsage[];
    /**
     * The attempt's declared `.bellows.yaml` services and their current states — present only
     * when the attempt declared any and the driver could read them. Cleared with the numbers on
     * the next claim: the fleet describes the attempt that took the lease.
     */
    services?: ServiceStatus[];
    /**
     * How far behind the continuous transcript export is: the bytes the board has not yet
     * acknowledged and the age of the oldest of them. Present only on a run that exports its
     * transcript; like the fleet, a missing key leaves the last report standing.
     */
    transcriptExport?: TranscriptExportVitals;
}

/** The transcript exporter's backlog, as the driver reports it with the vitals. */
export interface TranscriptExportVitals {
    pendingBytes: number;
    oldestUnackedMs: number;
}

/** One attempt the infrastructure interrupted (071). */
export interface JobInterruption {
    at: string;
    reason: string;
    claimSeq: number;
    /** A hand-back that waited on a leftover still terminating: outside the interruption budget. */
    blocked?: true;
    /** A read-only run's hand-back before its start, its commit unanswered for: the retry waited, inside the interruption budget. */
    deferred?: true;
    /** A hand-back that waited on a connection the task asked for: outside the interruption budget. */
    requirement?: true;
    /** The platform took the attempt away: outside the interruption budget, bounded by `NODE_LOSS_BUDGET`. */
    nodeLoss?: true;
    /**
     * A docker class's dockerd lost under a failed gate. Refunded beside `nodeLoss` twice in a row; the
     * third consecutive one on is stored without `nodeLoss`, unrefunded (`REPEATED_DAEMON_LOSS_NOTE`).
     */
    daemonLoss?: true;
    /** A hand-back while the organization was suspended: never a failure or a node loss, outside every budget. */
    orgSuspended?: true;
    /** A lease that expired under a silent driver, recorded by the claim that took the row over: bounded like a node loss. */
    leaseExpired?: true;
    /** Whether the interruption's attempt was refunded; absent on entries written before the field existed. */
    refunded?: boolean;
}

/** One pending wait of a thread: `answered` of the `expected` requests it names have their results. */
export interface JobWaitingFor {
    waitId: string;
    /** The request that waits: the one whose run registered the wait. */
    requestId: string;
    answered: number;
    expected: number;
    mode: 'all' | 'any';
    deadlineAt: string;
}

export interface Job {
    id: string;
    /** The request the run belongs to (its first run's id); filled by the detail reads (get/thread) only. */
    requestId: string | null;
    command: string;
    /** The thread root's stored title, or null while the fallback derived from `command` stands. */
    title: string | null;
    /** Who set `title`: null exactly when `title` is. */
    titleOrigin: TaskTitleOrigin | null;
    /** The root's compare-and-set token a rename sends back. */
    titleRevision: number;
    status: JobStatus;
    attempts: number;
    maxAttempts: number;
    claimedBy: string | null;
    /**
     * The account that queued this job, or null for one queued before accounts existed.
     *
     * This is the audit trail on a route that runs shell commands, and it is also the seam the
     * per-user Claude credential and per-user workspace work reads: a claim reports it so the driver
     * can resolve them without ever touching the database.
     */
    createdBy: string | null;
    /**
     * Who `createdBy` resolves to — the account labels, joined at read time and never stored on
     * the row: logins and display names go stale, joins do not. Null for a pre-accounts row, and
     * for a job whose author's account has since been deleted (`on delete set null`) — rendered
     * as "unknown" rather than papered over with a synthetic author.
     */
    author: UserRef | null;
    /**
     * Who asked to stop the task — the person's verdict, stamped at REQUEST time (a running row
     * settles later through suspend; the asker is the actor, not the parking that delivered the
     * ask). First asker wins, so a retried click cannot rewrite history. Null on every task
     * nobody has asked to stop.
     */
    stoppedBy: UserRef | null;
    /**
     * Who marked the task done. First writer wins beside `doneAt`, the same idempotence rule.
     * Null on every task closed before attribution existed.
     */
    doneBy: UserRef | null;
    /**
     * When the task was archived: it left the active list, its thread stays readable. The stamp rides every member
     * of the thread, like `doneAt`, and is null on an active task. Filled by the detail reads (get/thread) only.
     */
    archivedAt: string | null;
    /** Who archived the task; first writer wins beside `archivedAt`. Filled by the detail reads only. */
    archivedBy: UserRef | null;
    /** The agent session this attempt runs as, once its driver has reported it. */
    /** The branch the thread bases on (the root's request), or null for the remote default. Filled by the detail reads (get/thread) only. */
    baseBranch: string | null;
    /**
     * The skills this row's CLI does not list and why: `switched_off` or `needs_connection`. Filled by `get`
     * only; absent on a list and on the thread read.
     */
    hiddenSkills?: { name: string; reason: 'switched_off' | 'needs_connection' }[];
    sessionId: string | null;
    exitCode: number | null;
    output: string | null;
    /**
     * What the run did, in the agent's own last words — lifted from the session records the
     * executor's close-time read already walks, and reported with the verdict. Null is
     * UNMEASURED (no read, a run cut off before any final text, a row predating the column) —
     * the command above records what was ASKED; this records what was done.
     */
    summary: string | null;
    /** The full final answer behind `summary`, line breaks kept. Detail reads only; absent from lists. */
    answer?: string | null;
    /**
     * The structured terminal reason — why a FAILED run failed: the timeout kill, a
     * prompt-cache loss, an agent reporting itself blocked, a failed gate, an unlanded publish, a
     * failed block-helper, or the runner erroring. Null on every success, and on every row that predates the column (044) — "not a
     * failure", never "unknown failure".
     */
    failureKind: FailureKind | null;
    /**
     * What caused a `gate`, `publish` or `helper` failure — the half that says what to do next. Null beside any other kind, on success, and when the worker reported none.
     */
    failureCause: FailureCause | null;
    /**
     * A subtask's answer to whether the files it read changed while it ran (204): `yes`, also when they were changed
     * back; `no`; or `unknown`, only for a check that failed. Absent for a run that is no subtask, and until one ended.
     */
    sourceChanged?: SourceChanged;
    /**
     * The verification gates this run has run or is running — the checks the job's checkout
     * declares in `.bellows.yaml` and the driver executes in the declared environment image.
     * Current/last state only, replaced on every worker report: the UI deliberately shows no
     * history. Null on every job that predates gates and on any job whose repository declares
     * none.
     */
    gates: GateReport[] | null;
    /**
     * The attempt's last sampled vitals — CPU, memory and the agent's current activity line — as
     * the driver reports them beside the output tail. Null until the first sample lands; left on
     * the row when the run ends, where "was it doing anything when it died" reads off `sampledAt`.
     */
    runtime: RuntimeVitals | null;
    /**
     * The repository (`owner/name`) the task was queued against, and the member's executor name it
     * was stamped with. Both remain audit labels; executor is additionally resolved against the
     * stamped scope's profile at claim time (issue 391), and the resolved type chooses what the
     * worker runs. See docs/jobs.md.
     */
    repo: string | null;
    executor: string | null;
    /**
     * The scope the executor label names (issue 391): `user` resolves against the author's own
     * profiles, `org` against the organization's. Normalized to `user` on every read — rows
     * stamped before the column existed carry null, which IS the pre-391 meaning. Copied by
     * follow-ups, retries and workflow successors wherever the label is.
     */
    executorScope: ExecutorScope;
    /**
     * The model requested for the task: one chosen at create or on a follow-up, over the profile's `config.model`.
     * Null when none was requested. Copied wherever `executor` is.
     */
    agentModel: string | null;
    /**
     * The model the latest claim of this run handed the runner (`run_model`): the requested model, else the profile's
     * `config.model`. Null before a claim, and when the profile sets no model.
     */
    resolvedModel: string | null;
    /**
     * The finished task this job asks for adjustments on, when it is a follow-up. The tasks chat's
     * conversation thread; null on every job queued before the mechanic and on every first task.
     * A follow-up carries a copy of the parent's session ids from insert, which is what makes the
     * run a continuation of that conversation rather than a fresh start.
     */
    followUpTo: string | null;
    /**
     * The id of the thread's ROOT job — the job itself, unless it is a follow-up, and then the
     * chain's first job. Stored on every row (022): the composite is served, never re-derived by
     * the reader. The worktree is keyed by it, and every member of one conversation
     * carries the same value from insert.
     */
    rootJobId: string;
    /**
     * The workflow node this run walks, when the task runs a workflow (027). Null on every other
     * row — workflow-less tasks, user follow-ups, and every job that predates workflows. This is
     * the graph position: the loop counts and the task view's node labels read it.
     */
    workflowNode: string | null;
    /**
     * The NAME of the workflow the task's thread was launched under, frozen at create (033): the
     * route stamps the resolved record's name onto the root row, and every successor and user
     * follow-up inherits it. This is the reusable process the member chose — `workflowNode` is
     * only a position in its graph. A later rename or delete of the source workflow never
     * rewrites it (no foreign key, no read-time join — `workflow_id`'s audit doctrine), and null
     * is honest on workflow-less tasks and on rows whose definition was already gone.
     */
    workflowName: string | null;
    /**
     * The task's execution mode (051): 'objective' for a task created without a
     * workflow, 'workflow' for one that walks a named workflow's graph. Fixed on the root at
     * create and inherited by every follow-up, retry and successor.
     */
    mode: JobMode;
    /**
     * When the user declared the task done — the verdict no run can make. Null until they say so,
     * and only settable on a finished task; it never replaces the run's own outcome.
     */
    doneAt: string | null;
    /**
     * When a stop was requested on this ROW while it was running — the user's `/stop` landed on a
     * moving run and the worker has not parked it yet. The request is delivered through the
     * heartbeat the worker already sends (`cancelRequested`), and the flag is cleared when the
     * stop happens — parking (suspend) or finishing (complete) — never by the request itself. A
     * run whose worker died mid-stop never waits out a reclaim: the claim settles the stamped row
     * `stopped`, the stop's own landing, and `/stop` on a row whose lease already
     * expired settles it in place. Null on every job nobody asked to stop.
     */
    cancelRequestedAt: string | null;
    /**
     * Where the author's checkouts are, RELATIVE to the workspace root: `<orgId>/<userId>` — the
     * same field the claim carries, derived here for the reads the dashboard polls so the task
     * view can show it. Null when the job has no author or this deployment has no workspace root,
     * exactly as on the claim: naming a directory that was never created would be worse than
     * saying nothing.
     */
    workspacePath: string | null;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    /**
     * The wall clock THIS row's own attempts banked (024) — the executed segments accumulated
     * at the settle points, never the time a queued row sat waiting nor the time a run waited
     * for an answer to its questions (`wallTickFragment`). The thread's total is
     * `taskWallClockMs` below; this is the run's own figure — the row's own on the per-run
     * reads, the chain head's own on the grouped terminal list. Null where nothing was ever
     * banked for the row — never zero, which would claim a measurement that was never made.
     */
    wallClockMs: number | null;
    /**
     * The assistant response cycles in THIS run's root conversation, as the executor counted them
     * at close (026). Null is unmeasured — the read failed, the run is still going, or the row
     * predates the column — never zero; a genuine zero-response run stores 0.
     */
    agentTurns: number | null;
    /**
     * How long this run's `environment.setup` ran before the agent started (069), as the
     * driver reported it on the verdict — part of `wallClockMs`, shown apart from the agent's time.
     * Null when no setup ran or the read does not select it (the per-run lists).
     */
    setupMs: number | null;
    /**
     * The attempts the infrastructure interrupted (071), oldest first: when, why, and
     * the claim sequence each ran under. Empty when none was; the per-run lists serve it empty too.
     */
    interruptions: JobInterruption[];
    /**
     * The wall clock the task's WHOLE thread has banked — every executed segment of every run,
     * accumulated by the board at the settle points (claim, the dead retirement, the verdict,
     * the suspend park) into `wall_clock_ms` and summed over the thread by the read. Served by
     * `thread()` and by the grouped terminal list, whose rows ARE tasks — the figure the
     * task view's head clock and the recently-completed panel both render. Null where nothing
     * has accumulated — never zero, which would claim a measurement that was never made.
     */
    taskWallClockMs: number | null;
    /**
     * The thread's PR-review wait (036), when it has one — the open wait first, else the most
     * recently active terminal one, the same rule the task-summary read model follows. Carried on
     * every member of the thread alike, since the wait belongs to the ROOT, not the run: the task
     * view renders it beside whichever member it is looking at. Served by `get()` and `thread()`
     * — the per-run lists answer null, exactly as they do for a thread that never waited.
     */
    waitReason: string | null;
    waitingSince: string | null;
    waitTerminalReason: string | null;
    /**
     * Why this queued task, never started, is held by its executor's provider (deactivated, not allowed): its own
     * field, never a workflow wait. Served by `get()` and `thread()`; null elsewhere and once the task has run.
     */
    providerHold: ProviderHold | null;
    /**
     * The thread's recorded publication (036) — the PR identity the publishing verdict
     * landed: repo, PR number and URL, the head branch the task pushed and the base it branched
     * from. Belongs to the ROOT, so every member of the thread carries the same one. Null on a
     * thread that never published — a no-op or a failed publish writes no `job_pr` row. Served by
     * `get()` and `thread()`; the per-run lists answer null, the same rule the wait fields above
     * follow.
     */
    publication: PublicationState | null;
    /**
     * The thread's pending waits for the answers of several requests (210), oldest first: what each waits for and how
     * far it is. Carried on every member of the thread alike. Served by `get()` and `thread()`; every other read
     * answers an empty array, as does a thread that waits for nothing.
     */
    waitingFor: JobWaitingFor[];
    /**
     * Whether any task was started below this thread (188): one `exists` through `job_orchestrator_idx`. Carried on every
     * member alike, served by `get()` and `thread()`, false everywhere else. The task page holds the place of "Tasks below".
     */
    hasTasksBelow: boolean;
    /**
     * The questions the agent asked during THIS run (050), oldest first. Served by
     * `get()` and `thread()`; the per-run lists answer an empty array.
     */
    questions: JobQuestion[];
    /** The files this request carried (116), in the order named. `thread()` only; every other read answers an empty array. */
    attachments: AttachmentMeta[];
    /**
     * The thread root's connection bindings (094), oldest first, including ones whose connection was since
     * disconnected (`live: false`). Served by `get()` and `thread()`; the per-run lists answer an empty array.
     */
    connections: JobConnection[];
    /** The thread root's `binding_revision`: what `POST /api/jobs/:id/connections` must echo. `get()`/`thread()` only, else 0. */
    bindingRevision: number;
    /** The open requirements holding the thread: a skill's provider with no live binding, or one a run asked for. `get()`/`thread()` only. */
    integrationRequirements: JobIntegrationRequirement[];
    /** The thread root's frozen execution user: who a connection requirement waits on. `get()`/`thread()` only, else null. */
    executionUser: UserRef | null;
    /**
     * The thread's owner (`executionUser`) when this row was queued by someone else, an admin acting for them;
     * null when the owner queued it. `get()`/`thread()` only, else null.
     */
    actingFor: UserRef | null;
    /** The thread root's agent (`agent_id` rides every row of an agent thread). `get()`/`thread()` only, else null. */
    agent: JobAgent | null;
    /** The root of the task that started this thread through its task principal (188); `get()`/`thread()` only, else null. */
    orchestratorRootJobId: string | null;
    /** The subagent the thread was started as (214); get()/thread() only, else null. */
    subagent: JobSubagent | null;
}

/** The agent a task belongs to and how its thread started; the detail reads attach it from the thread root. */
export interface JobAgent {
    id: string;
    name: string;
    /** The invocation that started the thread; null when the thread has none. */
    invocationId: string | null;
    source: AgentInvocationSource | null;
    sourceRef: string | null;
    /** The GitHub thread the invocation answers; null when it names none or the stored value does not parse. */
    replyTarget: ReplyTarget | null;
}

/** One open requirement as the job view shows it. */
export interface JobIntegrationRequirement {
    provider: string;
    /** What a person calls the provider. */
    label: string;
    reason: 'missing' | 'ambiguous' | 'reconnect';
    /** `create`: never started; `runtime`: it ran, asked, and was handed back. */
    source: 'create' | 'runtime';
    /** The bound connection a `reconnect` is about; null otherwise. */
    connectionId: string | null;
    /** What the asking helper needs of the provider (for Jira the site); null when it named none. */
    target: string | null;
    createdAt: string;
}

/** One bound connection as the job view shows it: ids and labels only, never a credential. */
export interface JobConnection {
    connectionId: string | null;
    provider: string;
    account: string | null;
    site: string | null;
    revision: number;
    source: string;
    live: boolean;
}

/**
 * Why a write was refused.
 *
 * - `lost`    the job is no longer running under this token — the lease expired and someone else
 *             has it, or the board gave up on it. The caller must stop working.
 * - `missing` no such job in this organization.
 */
export type LeaseResult = 'ok' | 'lost' | 'missing';

/**
 * What a suspend (park) did.
 *
 * - `ok`      the run left `running`, and `status` says where it landed: `stopped`, the
 *             user's stop landing (the stamp the heartbeat delivered).
 * - `lost`    the job is no longer running under this token — the lease expired and someone else
 *             has it, or the board gave up on it. The caller must stop working.
 * - `missing` no such job in this organization.
 * - `conflict` the attempt staged a conclusion under this token: that is its outcome.
 */
export type SuspendResult = { result: 'ok'; status: JobStatus } | SettleRefusal;

export type SettleRefusal = { result: 'lost' } | { result: 'missing' } | { result: 'conflict' };

/** `JobStore.artifactScope`: where a job's artifacts are filed and how far its claim sequence has advanced. */
export interface JobArtifactScope {
    /** The author, or null for an unattributed job. */
    member: string | null;
    root: string;
    /** The row's newest claim sequence; a claim above it has not happened. */
    claimSeq: number;
}
