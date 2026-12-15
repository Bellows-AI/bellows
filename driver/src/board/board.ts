import { type ConnectionOutcome, connectionCalls, type RequirementVerdict } from './board-connection.js';
import type { GateResult } from '../gates/gate-result.js';
import type { ModelUsage } from '../model-usage.js';
import type { LastGateReport } from './board-gate-runs.js';
import { heldBeat } from './board-heartbeat.js';
import type { Interruption } from './board-interruption.js';
import { artifactCalls } from './artifact-calls.js';
import { type AttachmentContent, attachmentCalls, type ClaimAttachment } from './board-attachments.js';
import { claimOf, parseClaim } from './board-claim.js';
import { type ClaimSkills, skillCalls } from './board-skills.js';
import { type CheckpointRead, checkpointCalls, type TranscriptRef, type TranscriptStream } from './board-checkpoint.js';
import { BoardHttpError, uncodedAnswer } from './board-retry.js';
import { type GithubGrant, githubCredentialCall } from './github-credential-call.js';
import { type Reclaim, reclaimCalls } from './reclaim-calls.js';
import { recordCalls, type RecordBoard } from './board-pr-operations.js';
import { phaseCheckpointCalls, type PhaseCheckpointBoard } from './board-phase-checkpoints.js';
import { verdictCalls } from './board-verdict.js';
import type { TaskRestore } from '../task-restore.js';
import type { EvidencePolicy, GatesOutcome, ReviewEvidence } from '../evidence-policy.js';
import type { ExecutorType } from '../executors.js';
import { CONTENT_TYPE_HEADER, JSON_CONTENT_TYPE, LEASE_LOST_CODE, NOT_FOUND_CODE } from '../http.js';
import type { HelperPlan } from '../supervisor/helpers.js';
import type { ServiceSpec } from '../services/services.js';
import { logger } from '../log.js';
import type { ClaimPollOutcome } from '../driver-metrics.js';
import { markIdlePoll, markUnconfirmedPoll } from '../lifecycle-span.js';
import { isThreadFacts, type BoardThreadFacts } from './board-thread-facts.js';

export type { BoardThreadFacts };

/**
 * One declared service of the attempt's `.bellows.yaml`, as the platform reports it right now:
 * the declared name (the DNS name inside the job), the image, and a lowercase state word —
 * docker's container State, or the pod phase under kubernetes. Platform-native on purpose:
 * `restarting` and `pending` carry real, platform-specific meaning the panel renders verbatim.
 */
export interface ServiceStatus {
    name: string;
    image: string;
    state: string;
    /**
     * Why a dead service died, read once when the sampler first sees it dead: the
     * exit code, the platform's word for the ending, its last log lines, and the fix a known
     * signature points at. Absent while the service lives.
     */
    exitCode?: number | null;
    reason?: string | null;
    logTail?: string;
    hint?: string;
}

/**
 * One gate a checkout's `.bellows.yaml` declares; `timeoutMinutes` is its own budget, else GATE_TIMEOUT_MS.
 * An `onDemand` gate runs ad hoc only — the end-of-run gates pass skips it.
 */
export interface DeclaredGate {
    name: string;
    command: string;
    timeoutMinutes?: number;
    onDemand?: true;
    /** The ad-hoc endpoint accepts a `filter` for it, passed as env `GATE_FILTER` for that one run. */
    filter?: true;
    /** The end-of-run pass runs it together with the `parallel` gates declared right beside it. */
    parallel?: true;
}

export interface BoardJob extends ClaimSkills {
    id: string;
    gitIdentity?: import('../git-identity.js').GitIdentity; // the commits' author, the board's App bot; absent: FALLBACK_GIT_IDENTITY
    attachments?: ClaimAttachment[];
    command: string;
    attempts: number;
    /** The attempts the board allows. */
    maxAttempts: number;
    /**
     * Whether a loss of this attempt ends the job: its attempts and the board's interruption budget
     * are both spent. Only then does an attempt that cannot run report what ends it.
     */
    lastAttempt: boolean;
    /**
     * When the run's first claim was taken, across every attempt: the start of the close-time usage window, so a
     * run an earlier runner began and a later one finished counts both. Absent on an older board; the readers then
     * fall back to the runner's own start.
     */
    runStartedAt?: string | null | undefined;
    /**
     * The board's claim sequence for this row: bumped by every claim and never refunded, unlike
     * `attempts`. What the kubernetes checkout claim orders contenders by.
     */
    claimSeq: number;
    leaseToken: string;
    /**
     * The attempt's telemetry export credential, rendered with its id into the runner's telemetry
     * config (telemetry-config.ts). No claim rotates it, so an adopted runner's file stays valid.
     */
    ingestToken: string;
    leaseExpiresAt: string;
    /**
     * The board's key for this row's organization, the same on every claim of it whichever driver holds it: it keys
     * gate identities and helper receipts (`gate-identity.ts`). Driver-only: never handed to a runner.
     */
    orgKey?: string;
    /**
     * The CLI/image family selected by this task's executor profile. Null means the stamped
     * executor no longer resolves; the loop fails that task explicitly instead of choosing a
     * process-wide fallback.
     */
    executorType: ExecutorType | null;
    /**
     * Why the board refuses to launch this task's executor (a suspended profile): the loop fails
     * the task with this sentence before any runner starts, on docker and kubernetes alike.
     */
    executorRefusal: string | null;
    /**
     * Whether the key in the agent's auth slot came from exactly one provider connection: only then is a provider's
     * auth refusal of it handed back as a key-rejected interruption; otherwise it is an ordinary failure.
     */
    providerKeyFromConnection: boolean;
    /**
     * The runner class this task runs in (`runner-classes.ts`); null (or absent) is the driver's
     * default. A name the driver does not declare fails the task `config` before anything launches,
     * unless a surviving group is adopted or taken over.
     */
    runnerClass?: string | null;
    /**
     * Why the task's selected skills cannot run: a skill the board lacks, or a
     * connection its environment does not authorize — env NAMES only, never a value. The loop
     * fails the task `config` with this sentence before any runner starts, on docker and
     * kubernetes alike.
     */
    skillRefusal: string | null;
    /**
     * Why the task's execution plan cannot launch: its `.bellows.yaml` at the claimed revision is
     * unreadable or invalid, or its services cannot share one network namespace (a port collision,
     * an unsupported image). An actionable sentence the loop fails the task `config` with before
     * any runner, gate or service starts, on docker and kubernetes alike.
     */
    planRefusal: string | null;
    /**
     * The board-owned Factory execution context — the master-prompt.ts renderer's
     * text, delivered through the executor's own system-instruction channel, never concatenated
     * into `command`. Read defensively as `?? null`, like every board field: a board that predates
     * the feature, or a render failure, both mean the loop must refuse the launch explicitly
     * rather than run the agent with no Factory execution context (see loop-run.ts).
     */
    masterPrompt: string | null;
    /**
     * This claim's node and Factory-managed capabilities, delivered per turn
     * (master-prompt.ts) so `masterPrompt` stays the same for every claim of a thread. Absent when
     * the board sent no non-empty string.
     */
    turnContext?: string;
    /**
     * Set when this claim resumes a session: a follow-up its parent's, or a takeover or handover the
     * row's own attempt's. The runner restores that session rather than starting one,
     * and the tree is restored, not synced (`claimContinuesSession`). Read defensively as `?? null`.
     */
    resumeSessionId: string | null;
    /**
     * True when this claim resumes a session AND should still deliver the command into it — a
     * follow-up on a finished task, whose restored transcript is the parent conversation and whose
     * command is the new adjustment.
     * Read defensively like everything else here: a board that predates follow-ups omits it.
     */
    followUp: boolean;
    /**
     * Whether `resumeSessionId` was minted by an attempt of this row rather than inherited from an
     * earlier row of the thread: only such a session can have been lost before the
     * CLI's first write, so only its resume may start the id anew (`runner-plan.ts`). False when
     * there is no session.
     */
    ownSession: boolean;
    /**
     * Whether this claim continues, in its session, the interrupted attempt it supersedes — a
     * takeover or a handover. The agent's prompt alone is framed as a continuation
     * (`continuation.ts`); `command` is what every claim of the attempt carries, so the runner's
     * adoption mark, helper receipts and commit title read the same text on each.
     */
    continuesInterrupted: boolean;
    /** What became of the connection requirement an earlier attempt raised; told to the resumed agent. */
    connectionOutcomes?: ConnectionOutcome[];
    /**
     * The account that queued the job, or null for an unattributed one.
     *
     * Still not read here — the per-user Claude credential is what will read it. `workspacePath`
     * below is what the workspace half turned into. Read defensively, like `resumeSessionId`,
     * because a board that predates the field omits it.
     */
    userId: string | null;
    /**
     * Where that person's checkouts live, relative to the mounted workspace volume.
     *
     * `<org>/<user id>`, built by the board. A ready-made path rather than the raw `userId` because
     * the board owns the layout — it is what created the directory — and this process owns only the
     * mount point. Reimplementing `<org>/<uuid>` here would be a second copy of a rule this side
     * cannot verify.
     *
     * Null when the job has no author or the board has no workspace root, and a null is FAILED
     * rather than fallen back from. See dockerArgs.
     */
    workspacePath: string | null;
    /**
     * The id of the thread's ROOT job — the job itself, unless it is a follow-up, and then the
     * chain's first job. The task worktree is keyed by it, so every attempt of a task
     * and every follow-up resuming its session lands in the same tree, branched off the remote
     * default. Read defensively like everything else here: a board that predates the field omits
     * it, and the job is then its own root — the correct answer for every non-follow-up.
     */
    rootJobId?: string | null;
    /**
     * The generation of the thread's task volume this attempt runs on, and the restore still owed to it.
     * Set by the driver's runner once the claim has found, adopted or created the volume,
     * never read off the wire.
     */
    taskGeneration?: number | undefined;
    taskRestore?: TaskRestore | undefined;
    /**
     * The branch the run bases its checkout and its PR on — a batch task's target branch. Absent
     * outside a batch, where the remote default (`origin/HEAD`) is the base. Copied from the
     * board's claim, never imported; read through `baseBranchOf`, which drops a malformed value.
     */
    baseBranch?: string | null;
    /**
     * The failed finish passes a run of this thread may answer: the root's frozen round cap. Present only when the
     * claim carried a non-negative integer (`claimOf`); absent is unknown, never 0.
     */
    finishRounds?: number;
    /**
     * The thread ROOT job's command — the job's own, unless it is a follow-up. The publisher reads
     * the task's issue from it: the run that publishes is often a follow-up ("both OK") whose own
     * command names nothing.
     */
    rootCommand: string;
    /**
     * The environment the board resolved for this job — org < workspace < repo, secrets included.
     * Read defensively (`?? {}` at claim): a board that predates the field omits it, and the
     * runner's environment is then exactly what this process's own configuration forwards.
     */
    env?: Record<string, string>;
    /**
     * The job's `owner/name` label — the checkout the job's gates are declared in, and the key the
     * gate environment container is filed under. Read defensively: a board that predates gates
     * omits it.
     */
    repo?: string | null;
    /**
     * The gates the repository declares in `.bellows.yaml` at `planRevision`, resolved by the board
     * at claim time: the environment image they run in and the named commands. Null when the
     * repository declares none — the ordinary case. Absent when the board resolved no plan, read
     * as "no gates". `cache` lists the env names pointed at the repo's package cache
     * (`repoCacheEnv`).
     */
    gates?: { image: string; setup?: string; cache?: readonly string[]; gates: readonly DeclaredGate[] } | null;
    /**
     * The thread's latest passed or failed report per gate name, read by the board at claim (copied from the board's
     * `LastGateReport`): what `factory-gate <name> --last` answers. Absent on a board that predates it.
     */
    lastGateReports?: readonly LastGateReport[];
    /**
     * The services the same file declares, already validated as one plan (`planRefusal` carries a
     * refusal). Both executors start exactly this list; the driver reads no file. Absent: none.
     */
    services?: readonly ServiceSpec[];
    /**
     * The names of the reviewer profiles the caller's thread may ask; the task pod holds a
     * reviewer container exactly when this is non-empty. Absent: none.
     */
    reviewerProfiles?: readonly string[];
    /** The commit the claim's plan was read at — the tip of the base branch when the board resolved it. */
    planRevision?: string;
    /**
     * The evidence the repository requires before this work may publish (`policy`), and the
     * thread's review evidence as of the claim (`review`). Absent means nothing is required —
     * today's behaviour. Enforced in `evidence-policy.ts` at the draft and end-of-run publish.
     */
    policy?: EvidencePolicy;
    review?: ReviewEvidence;
    /**
     * The gate registration key the LOOP mints for this attempt (`BELLOWS_GATE_TOKEN`) — set just
     * before spawn, never by the board, which is why it sits beside `env` rather than inside it:
     * the reserved-name filter that keeps a member's claim env from spoofing the name must not
     * strip the driver's own. It is no runner env: the agent asks for a gate through the control
     * socket (`POST /tools/call`) and holds neither a gate URL nor a token.
     */
    gateEnv?: Record<string, string>;
    /**
     * The task supervisor's control pair (`SUPERVISOR_CONTROL_URL` / `SUPERVISOR_CONTROL_TOKEN`)
     * and the transcript exporter's own token (`SUPERVISOR_EXPORT_TOKEN`) — minted by the LOOP
     * beside `gateEnv`, and kept apart from the claim env on purpose: these are credentials the
     * agent container must never hold. The supervisor receives its pair, the exporter the URL and
     * its own token.
     */
    supervisorEnv?: Record<string, string>;
    /** The lease the group's objects were made under, set by the LOOP on a takeover; unset: `leaseToken`'s own. */
    groupLease?: string;
    /** Set by `ownGroup` alone: the lease that holds the checkout claim when `leaseToken` names the group's. */
    claimHolder?: string;
    /**
     * How long this attempt's `environment.setup` ran before the agent started — set
     * by the LOOP, never by the board; the runner's deadline is the run budget less it.
     */
    setupMs?: number;
    /**
     * The attempt's `environment.setup` failure (exit code and output tail), set by the LOOP when
     * the pre-agent setup failed and cleared once a later run of it — or every declared gate — passed.
     */
    setupFailure?: { exitCode: number | null; output: string } | null;
    /**
     * Whether the driver may publish after this run's succeeded gated run. The BOARD's decision —
     * on a workflow task only the graph's publish node may push (docs/workflows.md), so a mid-loop
     * review success never does. Read defensively like every board field: ABSENT means a board
     * that predates the flag, which published every succeeded gated run — so absent is read as
     * "publish", and every claim without the field behaves byte-identically to before it existed.
     */
    publish?: boolean;
    /**
     * `false` when the claimed workflow node launches no agent: the loop runs the
     * node's helpers, gates and publish without a runner session. Absent means an agent node.
     */
    agent?: false;
    /**
     * Declared pre/post block-helper steps for this row's node — an expanded
     * workflow `block` node's runtime plan, when its compiler produced one. Read defensively like
     * every board field added after launch: absent on a board that predates the field, and on
     * every claim of a workflow-less or `agent`-node task, which is the ordinary case — nothing
     * here is populated by any producer yet (docs/workflows.md), so this stays empty on every real
     * claim until a future issue threads a real plan through the compiler and the claim.
     */
    helperPlans?: HelperPlan[];
}

/** Whether the board still recognises this worker as the holder of the job. */
export type LeaseState = 'held' | 'lost';

export type { Interruption } from './board-interruption.js';
export type { ConnectionOutcome, RequirementAnswer, RequirementVerdict } from './board-connection.js';

/**
 * The job statuses the board answers a lease lookup with — the row statuses of
 * `POST /api/jobs/leases`, copied rather than imported (this package depends on nothing).
 * `succeeded`, `failed`, `dead` and `stopped` are the terminal set; `queued` and `running` are
 * the live ones.
 */
export type BoardJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'dead' | 'stopped';

/**
 * One row of the batched lease lookup the orphan reaper sweeps with: the job's
 * status and its CURRENT lease token, or null when the row holds no live lease — the answer
 * that marks every labelled object of the job as a dead attempt's.
 */
export interface BoardLease {
    id: string;
    status: BoardJobStatus;
    leaseToken: string | null;
    /** On a thread's ROOT row only: what its task volume is decided on. */
    thread?: BoardThreadFacts;
}

/**
 * How many job ids one `POST /api/jobs/leases` may carry — the same bound the server's route
 * enforces, copied here because this package imports nothing from the server. The reaper chunks
 * its sweep by it.
 */
export const LEASE_BATCH_MAX = 100;

const BOARD_JOB_STATUSES: readonly BoardJobStatus[] = ['queued', 'running', 'succeeded', 'failed', 'dead', 'stopped'];

/** The shape of every id this board speaks — job ids and lease tokens alike. */
export const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How one heartbeat landed.
 *
 * `held` carries the stop flag the board set on a Stop while this attempt was running: the driver
 * kills its container and hands the row back — the board settles the turn `stopped`
 * (docs/jobs.md).
 * `lost` is the pre-existing 409 — the lease was reclaimed and the run must die. `removed` is the
 * board answering 404, which only a Remove can have produced (the thread's rows are gone); the
 * container dies and nothing is parked or reported — there is nobody left to park against.
 * `held` also carries `answeredQuestions`: every question of this lease the board has an answer for,
 * on every beat — the driver applies them idempotently.
 */
export type HeartbeatVerdict =
    | {
          result: 'held';
          cancelRequested: boolean;
          answeredQuestions?: AnsweredQuestion[];
          /** An open runtime connection requirement this job's attempt raised: hand the attempt back. */
          requirementWait?: boolean;
          /** The task's organization is suspended: hand the attempt back as a resumable interruption. */
          release?: 'org-suspended';
      }
    | 'lost'
    | 'removed';

/** One option of a question the agent asked. Copied from the board's `AskedQuestion` — no `core` import. */
export interface AskedQuestion {
    question: string;
    header: string;
    multiSelect: boolean;
    options: { label: string; description?: string }[];
}

/** The answer to one asked question: the question text → the member's answer. */
export interface AnsweredQuestion {
    questionId: string;
    answers: Record<string, string>;
}

/**
 * How the board took a question report: `held` (stored, or already stored), `refused` (the
 * attempt already holds its question limit — 429), `lost` (409) or `removed` (404).
 */
export type QuestionVerdict = 'held' | 'refused' | 'lost' | 'removed';

/** What the caller asks of the board for one review: the driver measured `revision` and froze it under `ref`. */
export interface ReviewRequest {
    key: string;
    profile: string;
    revision: string;
    ref: string;
}

/**
 * A named reviewer's claim, handed to the caller's driver in-band with the review
 * it created or re-leased: the snapshot ref the reviewer's worktree starts from and the wall-clock
 * budget its profile grants. The reviewer runs inside the caller's task pod, with no publish or
 * question relay, no gates and no publication — the board decided that when it built the claim.
 */
export type ReviewClaim = BoardJob & { reviewRun: { profile: string; ref: string; timeoutMinutes: number } };

/**
 * One review as the board reports it: the review row's own status, the verdict read
 * from its output's final marker (`none` until a succeeded run ends on one), its findings, the
 * revision it is bound to, and the THREAD's review evidence as the policy validator sees it now —
 * which the loop adopts as `job.review`. Copied from the board's `ReviewView`; no `core` import.
 */
export interface ReviewReport {
    id: string;
    key: string;
    profile: string;
    status: BoardJobStatus;
    verdict: 'clean' | 'blockers' | 'none';
    revision: string;
    findings: string | null;
    failureKind: FailureKind | null;
    evidence: ReviewEvidence;
}

/**
 * How the board took a review request or read: the review (`created` when the request started a
 * new one), a `refused` with the board's own reason (an undeclared profile, a workflow task, a bad
 * ref, no such key), or the lease verdicts `lost` and `removed`.
 */
export type ReviewAnswer =
    | { result: 'ok'; review: ReviewReport; created: boolean; claim?: ReviewClaim }
    | { result: 'refused'; reason: string }
    | { result: 'lost' | 'removed' };

/**
 * The structured terminal reason of a run: what class of ending the verdict records,
 * reported with the verdict and stored by the board as `job.failure_kind`. Null — the field off
 * the wire — means "not a failure": a success, or a row older than the column. Copied here rather
 * than imported because this package depends on nothing.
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
 * `job.failure_cause`: the board recovers by it — a conflict or a failed check is repaired, a
 * transport loss or an environment fault retried, a refusal or bad configuration left to a person,
 * `unknown` never guessed. Copied here rather than imported because this package depends on nothing.
 */
export type FailureCause = 'verification' | 'conflict' | 'denied' | 'config' | 'transport' | 'environment' | 'unknown';

/**
 * The attempt's evidence record, reported with the verdict: the tree fingerprint the run started
 * from, the one its gates assessed, and how the declared gates ended (copied from the board's
 * `evidence-policy.ts`).
 */
export interface VerdictEvidence {
    treeBefore: string | null;
    treeAfter: string | null;
    gates: GatesOutcome;
}

export type { Reclaim };

/** What acking a reclaim answered: consumed, or another worker already has it. */
export type ReclaimAck = 'ok' | 'lost' | 'missing';

/** What renewing a reclaim answered: extended, another acquisition holds it, or it is gone. */
export type ReclaimRenewal = 'held' | 'lost' | 'missing';

/**
 * The runner container's vitals at one sample, plus the agent's current activity line — what the
 * board stores beside the output tail and the task view renders as the "is it working" answer.
 * Shapes the board's own validation; the driver sends only samples it took. The numbers are null
 * when they could not be read this round (a cluster with no metrics-server, for one) — a sample
 * may carry service states with no numbers beside them, never the reverse.
 */
export interface RuntimeReport {
    cpuPercent: number | null;
    memUsedMb: number | null;
    memPercent: number | null;
    activity: string | null;
    sampledAt: string;
    /** The attempt's declared `.bellows.yaml` services and their current states, when it declared any. */
    services?: ServiceStatus[];
    /**
     * How far behind the continuous transcript export is: the bytes not yet acknowledged by the
     * board and the age of the oldest of them. Present only on a run that exports its transcript.
     */
    transcriptExport?: { pendingBytes: number; oldestUnackedMs: number };
}

/** The stream one artifact upload belongs to, below the job and the claim sequence the job carries. */
export interface ArtifactStreamRef {
    executor: string;
    session: string;
    stream: string;
}

/** What the board makes of one chunk. `rejected` is a 4xx that a retry cannot change. */
export type ChunkAnswer =
    | { result: 'stored' | 'duplicate' | 'rejected' }
    /** `recorded`: the chunk the board holds at that offset, when it said which. */
    | { result: 'conflict'; recorded?: { length: number; sha256: string } }
    | { result: 'refused'; cause: string };

/** A stream's closing record; copied from the board's manifest shape, times as ISO strings. */
export interface ArtifactManifest {
    producer: string;
    schemaVersion: number;
    startedAt: string;
    finishedAt: string;
    state: 'complete' | 'partial' | 'truncated';
    terminalCause: string | null;
}

export interface Board extends PhaseCheckpointBoard, RecordBoard {
    /**
     * Stores one chunk of an artifact stream at its source byte offset. Authorized by the job's
     * claim sequence, not its lease, so a superseded attempt may still call it; a repeat of the
     * same bytes answers `duplicate`. Throws on a transient failure (a 5xx, a dropped connection).
     */
    putArtifactChunk(job: BoardJob, ref: ArtifactStreamRef, offset: number, bytes: Uint8Array): Promise<ChunkAnswer>;
    /** Closes the stream with its manifest; the same claim-sequence authorization and retry rules. */
    finalizeArtifact(
        job: BoardJob,
        ref: ArtifactStreamRef,
        manifest: ArtifactManifest
    ): Promise<'stored' | 'duplicate' | 'conflict' | 'rejected'>;
    /**
     * What the board holds as the thread's checkpoint, read under the live lease. Throws
     * on a lease the board no longer honours and on an answer it cannot read: never a guess.
     */
    checkpoint(job: BoardJob): Promise<CheckpointRead>;
    /** One chunk of that checkpoint's stream, its sha256 verified; null when the board has no such chunk. */
    checkpointChunk(job: BoardJob, offset: number): Promise<{ bytes: Uint8Array; sha256: string } | null>;
    /** One task input's bytes under `job`'s lease (task or review row), sha256 verified; null when not in its set (see board-attachments.ts). */
    attachmentContent: AttachmentContent;
    /** One pinned skill bundle's tar under `job`'s lease, sha256 verified; null when the version is not in its pin (see board-skills.ts). */
    skillContent: AttachmentContent;
    /** The thread's raw Claude transcript streams, read under the live lease like `checkpoint`. */
    transcripts(job: BoardJob): Promise<TranscriptStream[]>;
    /** One chunk of one such stream, its sha256 verified; null when the board has no such chunk. */
    transcriptChunk(
        job: BoardJob,
        ref: TranscriptRef,
        offset: number
    ): Promise<{ bytes: Uint8Array; sha256: string } | null>;
    /** Null means the queue is empty, which is the ordinary case, not an error. */
    claim(worker: string): Promise<BoardJob | null>;
    /** Renews the lease. `signal` bounds the request: an aborted beat rejects, which the caller reads as inconclusive. */
    heartbeat(job: BoardJob, signal?: AbortSignal): Promise<HeartbeatVerdict>;
    /** Reports one question the agent asked (`POST /api/jobs/:id/question`); a repeat of a stored id is `held`. */
    question(job: BoardJob, questionId: string, questions: AskedQuestion[]): Promise<QuestionVerdict>;
    /** Starts a named reviewer's separate run (`POST /api/jobs/:id/review`); a repeated key answers the stored review. */
    requestReview(job: BoardJob, request: ReviewRequest): Promise<ReviewAnswer>;
    /** Reads the review asked for under `key` and the thread's review evidence (`POST /api/jobs/:id/review-read`). */
    readReview(job: BoardJob, key: string): Promise<ReviewAnswer>;
    /**
     * Claims one row of the removed-thread queue put there by a Remove: the thread's
     * rows are gone and the tree is this worker's to take down. Null means the queue is empty.
     * The claim leases the row so the reclaim that follows holds the checkout against a live
     * attempt's startup sync for its duration.
     */
    claimReclaim(worker: string): Promise<Reclaim | null>;
    /**
     * Tells the board the removed thread's tree was reclaimed, so the row leaves the queue
     * instead of being offered again — under the acquisition's `token`. `lost` means another
     * acquisition holds the row now; the identical ack replayed answers `ok`.
     */
    ackReclaim(id: string, token: string): Promise<ReclaimAck>;
    /**
     * Extends the row's lease by the driver's `leaseSeconds` while `token` still owns it, so a
     * removal longer than its claim's lease is never re-offered under it. `signal` bounds the request.
     */
    renewReclaim(id: string, token: string, signal?: AbortSignal): Promise<ReclaimRenewal>;
    /**
     * Streams a rolling tail of the runner's output while the job runs, so the dashboard shows the
     * work instead of a spinner. `runtime` rides beside it when the driver has a fresh sample of
     * the container's vitals; absent means none this round, and the board keeps the last one.
     * Best-effort by contract: a failure here costs freshness, never the run — the complete report
     * carries the final tail.
     */
    progress(job: BoardJob, output: string, runtime?: RuntimeReport): Promise<LeaseState>;
    /**
     * Replaces the job's gate state — what is running, what passed, what failed — so the task view
     * can show the checks while they happen. Best-effort by contract, like `progress`: a failure
     * costs freshness, never the run, and a `409` here is not a kill order.
     */
    gates(
        job: BoardJob,
        results: readonly {
            name: string;
            status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
            exitCode: number | null;
            output: string | null;
            startedAt?: string;
            finishedAt?: string;
            timeoutMs?: number;
            result?: GateResult;
        }[]
    ): Promise<LeaseState>;
    /**
     * Tells the board which agent session this attempt runs as; null clears one that never ran.
     * `observed` is true only when the report is evidence the process ran (a readout of a finished
     * run); a report made before the spawn leaves the launch undecided. The job's agent rides along.
     */
    session(job: BoardJob, sessionId: string | null, observed?: boolean): Promise<LeaseState>;
    /**
     * A GitHub token for this attempt, minted now by the board's credential endpoint
     * (`POST /api/jobs/:id/credentials/github`, docs/connections.md) — asked right before each
     * supervised step that reaches GitHub (the sync's fetch, a publish, a github-writing helper)
     * and at gate start, so no step runs on an hour-old token. The attempt pair is its credential,
     * never the driver credential. Null — no App installation (409), a refused attempt, a failed ask —
     * runs the step without one; the step then fails honestly on a private repository.
     */
    githubCredential(job: BoardJob): Promise<string | null>;
    /** The same ask answered as what the board said (token and expiry, `refused`, or `unanswered` at `signal`'s deadline). */
    githubGrant(job: BoardJob, signal: AbortSignal): Promise<GithubGrant>;
    /** Parks the job: its container is gone, but it is not finished and keeps its session. */
    suspend(job: BoardJob): Promise<LeaseState>;
    /**
     * Records an attempt the infrastructure interrupted, with its attempt refunded:
     * `release` hands the claim back claimable at once, else this claim adopted the attempt
     * `claimSeq` names and keeps its lease. `exhausted` once the job's interruption budget is
     * spent — nothing changed, and the caller treats the attempt as it did before; `lost` when
     * the lease is no longer this attempt's, or the job is gone.
     */
    interrupt(job: BoardJob, interruption: Interruption): Promise<LeaseState | 'exhausted'>;
    /** Tells the board the task lacks a connection its helper needs (docs/connections.md); a throw is no answer. */
    requireConnection(job: BoardJob, provider: string, target?: string): Promise<RequirementVerdict>;
    /**
     * Asks the board what it thinks of a batch of job ids: each known id's status
     * and CURRENT lease token. Unknown ids are ABSENT from the answer — that absence is the
     * board saying "no such job here", which is exactly the fact a reaper acts on. Null — a
     * refused, failed, or malformed answer — means "the board cannot answer", and the reaper
     * reaps nothing on it: absence must be proven, never guessed.
     */
    leases(ids: readonly string[], withThreads?: boolean): Promise<BoardLease[] | null>;
    /**
     * Reports the verdict. `contextTokens` / `contextCostUsd` ride beside it when the runner
     * scraped them out of the session database — the context the run reached and what it cost,
     * stored beside the attempt's vitals on the board. `agentTurns` rides when the runner
     * counted the run's root-conversation assistant response cycles at close — a number only:
     * an unmeasured read is omitted, and the board stores null, never zero. `summary` rides
     * when the close-time read lifted the run's last words — what the run did, for the
     * recently-completed view; omitted stays null on the board. The answer carries
     * `reclaimId` — the worktree reclaim the board queued, claimed by this worker, when EVERY job
     * of the task's thread is terminal ('succeeded'/'failed'/'dead'/'stopped') AND the user has
     * closed the thread (a `done_at` on some member), in the SAME lease-guarded transaction as the
     * verdict. The worker removes the tree and acks that id; the board marks the
     * tree reclaimed only on the ack. A follow-up still queued or running keeps it null; so does a
     * thread that finished but was never declared done — a failed task's tree is exactly what its
     * next turn continues from, and the tree is the user's to free. The answer is a settle receipt:
     * the identical verdict retried after a lost response answers it again.
     */
    complete(
        job: BoardJob,
        result: {
            status: 'succeeded' | 'failed';
            exitCode: number | null;
            output: string;
            contextTokens?: number | null;
            contextCostUsd?: number | null;
            /** Per-model usage the close-time read lifted; absent when it answered none — never an empty list. */
            modelUsage?: ModelUsage[];
            agentTurns?: number | null;
            /** How long `environment.setup` ran before the agent; absent when none ran. */
            setupMs?: number;
            summary?: string | null;
            /**
             * The structured terminal reason: why a failed run failed — the timeout
             * kill, a cache loss, a blocked agent, a failed gate, an unlanded publish, a failed
             * helper, or the runner erroring. Absent when the run succeeded, so the board stores null and the
             * row stays queryable as "not a failure".
             */
            failureKind?: FailureKind;
            /** What lies under a `gate`, `publish` or `helper` kind; null and absent stay off the wire. */
            failureCause?: FailureCause | null;
            /** The revision-bound evidence record; absent when the attempt measured none. */
            evidence?: VerdictEvidence;
            /**
             * What the publish landed, when a publish did: the board's only trusted record of a
             * thread's repository — review traffic and the thread's wait key on it. Omitted when
             * the run published nothing.
             */
            publication?: {
                repo: string;
                prNumber: number;
                prUrl: string;
                headBranch: string;
                baseBranch: string;
            } | null;
        }
    ): Promise<{ state: LeaseState; reclaimId: string | null; conflict?: true }>;
    /**
     * Stages the attempt's final envelope under its lease before the verdict and the teardown:
     * the very body `complete` sends, so the board fingerprints both alike, with the
     * lease renewed beside it. The board commits it should the lease expire before the complete
     * lands. `lost` when the lease is not this attempt's, `conflict` when it staged another,
     * `removed` when the thread is gone; any other failure throws for the retry.
     */
    stageConclusion(
        job: BoardJob,
        result: Parameters<Board['complete']>[1]
    ): Promise<LeaseState | 'conflict' | 'removed'>;
}

type Fetch = typeof globalThis.fetch;

const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_MANY_REQUESTS = 429;
const ERROR_BODY_PREVIEW_LENGTH = 200;

/** Whether a row of the leases answer is fully readable — every field present and well-shaped. */
const isLeaseRow = (row: unknown): row is BoardLease => {
    const lease = row as Partial<BoardLease> | null;
    return (
        typeof lease?.id === 'string' &&
        UUID_SHAPE.test(lease.id) &&
        BOARD_JOB_STATUSES.includes(lease.status as BoardJobStatus) &&
        (lease.leaseToken === null || (typeof lease.leaseToken === 'string' && UUID_SHAPE.test(lease.leaseToken))) &&
        (!('thread' in lease) || isThreadFacts(lease.thread, UUID_SHAPE))
    );
};

/**
 * The readable rows of a leases answer. FAIL-CLOSED: one row the driver cannot read nulls the
 * WHOLE answer — a partially-trusted answer would read the dropped rows as "unknown to board",
 * which is a reap verdict, and a server/driver version skew must never manufacture one.
 */
const parseLeaseRows = (rows: unknown[]): BoardLease[] | null =>
    rows.every(isLeaseRow) ? (rows as BoardLease[]) : null;

/**
 * The whole leases exchange — best-effort by contract: a refused, failed, or malformed answer is
 * null ("board cannot answer"), never a partial list the reaper would act on.
 */
const bestEffortLeases = async (
    post: (path: string, body: unknown, allow404?: boolean) => Promise<Response>,
    ids: readonly string[],
    withThreads: boolean
): Promise<BoardLease[] | null> => {
    try {
        const response = await post('/api/jobs/leases', { ids: [...ids], ...(withThreads ? { threads: true } : {}) });
        if (!response.ok) return null;
        const bodyJson = (await response.json()) as { jobs?: unknown };
        return Array.isArray(bodyJson.jobs) ? parseLeaseRows(bodyJson.jobs) : null;
    } catch {
        return null;
    }
};

/** The board's answer to a question report, read as a verdict. */
async function questionVerdictOf(response: Response): Promise<QuestionVerdict> {
    if (response.status === HTTP_TOO_MANY_REQUESTS) return 'refused';
    if (response.status === HTTP_CONFLICT) return 'lost';
    if (response.status === HTTP_NOT_FOUND) return 'removed';
    // A stored question the board reports closed or expired can never be answered: refuse it, so
    // the bridge cancels instead of waiting on an answer that cannot come.
    if (!response.ok) return 'held';
    const stored = (await response.json().catch(() => null)) as { status?: unknown } | null;
    return stored?.status === 'closed' || stored?.status === 'expired' ? 'refused' : 'held';
}

const HTTP_BAD_REQUEST = 400;
const HTTP_CREATED = 201;

/**
 * The board's answer to a review request or read. A 409 is two things here — the lease verdict, and
 * a refusal such as an undeclared profile — so the code in the body decides; a 404 is the removed
 * thread, or a key nothing was asked under.
 */
async function reviewAnswerOf(response: Response): Promise<ReviewAnswer> {
    if (response.ok) {
        const { claim, ...review } = (await response.json()) as ReviewReport & { claim?: Partial<ReviewClaim> };
        return {
            result: 'ok',
            review,
            created: response.status === HTTP_CREATED,
            ...(claim?.reviewRun ? { claim: claimOf(claim) as ReviewClaim } : {}),
        };
    }
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
    if (body.code === LEASE_LOST_CODE) return { result: 'lost' };
    if (response.status === HTTP_NOT_FOUND && body.code === NOT_FOUND_CODE) return { result: 'removed' };
    return {
        result: 'refused',
        reason: typeof body.error === 'string' ? body.error : `the board answered ${response.status}`,
    };
}

/**
 * The one POST every board call goes through: the JSON headers, the driver credential when there is one,
 * and the status policy. 409 is a verdict, not a failure; 404 is a verdict too for the calls that
 * ask for one (a heartbeat against a removed thread, an ack for a row that left the queue) — both only
 * when the board's own `code` rides the body, an uncoded 4xx throws `BoardUncodedAnswerError`; `allow`
 * names any further status a call reads as an answer (a question report's 429). Everything else
 * outside 2xx is the board being broken or the driver being wrong, and neither should be swallowed
 * into a silent no-op.
 */
function createPost({ url, credential, fetch }: { url: string; credential: () => string; fetch: Fetch }) {
    return async (
        path: string,
        body: unknown,
        allow404 = false,
        { signal, allow = [] }: { signal?: AbortSignal | undefined; allow?: readonly number[] } = {}
    ): Promise<Response> => {
        // Read per call: a rotated credential travels from the next call on (`board-credential.ts`).
        const token = credential();
        const response = await fetch(`${url}${path}`, {
            method: 'POST',
            headers: {
                [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE,
                // Omitted rather than sent empty: a board with no auth would otherwise see a Bearer
                // header with nothing in it, which is a credential that failed rather than one that
                // was never offered.
                ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body),
            ...(signal ? { signal } : {}),
        });
        // A 4xx the board did not give (a route miss on a replica mid-roll, a load balancer page) is no verdict.
        const uncoded = await uncodedAnswer(response, path);
        if (uncoded) throw uncoded;
        if (
            !response.ok &&
            response.status !== HTTP_CONFLICT &&
            !(allow404 && response.status === HTTP_NOT_FOUND) &&
            !allow.includes(response.status)
        ) {
            throw new BoardHttpError(
                response.status,
                `${path} answered ${response.status}: ${(await response.text()).slice(0, ERROR_BODY_PREVIEW_LENGTH)}`
            );
        }
        return response;
    };
}

/** The two named-reviewer calls: both lease-fenced, both reading a 400 as the board's refusal. */
function reviewCalls(post: ReturnType<typeof createPost>): Pick<Board, 'requestReview' | 'readReview'> {
    const allow = [HTTP_BAD_REQUEST];
    return {
        async requestReview(job, request) {
            const body = { leaseToken: job.leaseToken, ...request };
            return reviewAnswerOf(await post(`/api/jobs/${job.id}/review`, body, true, { allow }));
        },
        async readReview(job, key) {
            const body = { leaseToken: job.leaseToken, key };
            return reviewAnswerOf(await post(`/api/jobs/${job.id}/review-read`, body, true, { allow }));
        },
    };
}

export function createBoard({
    url,
    leaseSeconds,
    credential = () => '',
    fetch = globalThis.fetch,
    onMalformedClaim = (fields: string[]) =>
        logger('driver').error(`the board delivered a malformed claim (${fields.join(', ')}); left to its lease`),
    onPoll = () => undefined,
}: {
    url: string;
    leaseSeconds: number;
    /** Told the names of the fields that made a claim malformed; the claim is then left to its lease. */
    onMalformedClaim?: (fields: string[]) => void;
    /** Told the outcome of every job claim poll. */
    onPoll?: (outcome: ClaimPollOutcome) => void;
    /**
     * This driver's credential (`board-credential.ts`), read for every call; '' against a board with AUTH_MODE=none.
     *
     * This is the driver's entire share of authentication: one header. It stays that way on purpose
     * — this process depends on nothing, `core` included, because it is a client of an HTTP board
     * and giving it the server's types would hand a process that needs only `fetch` and `docker` the
     * whole server dependency tree.
     */
    credential?: () => string;
    fetch?: Fetch;
}): Board {
    const post = createPost({ url, credential, fetch });

    return {
        async claim(worker) {
            let response: Response;
            try {
                response = await post('/api/jobs/claim', { worker, leaseSeconds });
            } catch (e) {
                onPoll('error');
                throw e;
            }
            if (response.status === HTTP_NO_CONTENT) {
                markIdlePoll();
                onPoll('idle');
                return null;
            }
            const parsed = parseClaim(await response.json().catch(() => null));
            if ('claim' in parsed) {
                onPoll('claimed');
                return parsed.claim;
            }
            // Never a verdict on an unconfirmed read: the job is left to its lease, and the poll's trace is kept.
            markUnconfirmedPoll();
            onPoll('malformed');
            onMalformedClaim(parsed.malformed);
            return null;
        },

        async heartbeat(job, signal) {
            const response = await post(
                `/api/jobs/${job.id}/heartbeat`,
                {
                    leaseToken: job.leaseToken,
                    leaseSeconds,
                },
                true,
                { signal }
            );
            // The 404 only a Remove can have produced: the thread's rows are gone, so the answer
            // is "die and report nothing" — there is nothing left to park against or hand a
            // verdict to. Read after the 409 check is redundant (they are exclusive statuses);
            // both are verdicts, and a defensive read keeps a future where the board blurs them
            // into a decision this side of the fence.
            if (response.status === HTTP_NOT_FOUND) return 'removed';
            if (response.status === HTTP_CONFLICT) return 'lost';
            return heldBeat(response);
        },

        async question(job, questionId, questions) {
            const body = { leaseToken: job.leaseToken, questionId, questions };
            const allow = [HTTP_TOO_MANY_REQUESTS];
            return questionVerdictOf(await post(`/api/jobs/${job.id}/question`, body, true, { allow }));
        },

        ...reviewCalls(post),

        ...verdictCalls(post, leaseSeconds),
        ...phaseCheckpointCalls(post),
        ...recordCalls(post),
        ...artifactCalls({ url, credential, fetch }),
        ...checkpointCalls(post),
        ...attachmentCalls(post),
        ...skillCalls(post),
        ...githubCredentialCall({ url, fetch }),
        ...connectionCalls(post),

        ...reclaimCalls(post, leaseSeconds),

        async progress(job, output, runtime) {
            const response = await post(`/api/jobs/${job.id}/output`, {
                leaseToken: job.leaseToken,
                output,
                ...(runtime ? { runtime } : {}),
            });
            return response.status === HTTP_CONFLICT ? 'lost' : 'held';
        },

        async gates(job, results) {
            const response = await post(`/api/jobs/${job.id}/gates`, {
                leaseToken: job.leaseToken,
                gates: results,
            });
            return response.status === HTTP_CONFLICT ? 'lost' : 'held';
        },

        async session(job, sessionId, observed = false) {
            const response = await post(`/api/jobs/${job.id}/session`, {
                leaseToken: job.leaseToken,
                sessionId,
                agent: job.executorType,
                observed,
            });
            return response.status === HTTP_CONFLICT ? 'lost' : 'held';
        },

        async suspend(job) {
            const response = await post(`/api/jobs/${job.id}/suspend`, { leaseToken: job.leaseToken });
            return response.status === HTTP_CONFLICT ? 'lost' : 'held';
        },

        async interrupt(job, interruption) {
            const response = await post(
                `/api/jobs/${job.id}/interrupt`,
                { leaseToken: job.leaseToken, ...interruption },
                true
            );
            if (response.status === HTTP_NOT_FOUND) return 'lost';
            if (response.status !== HTTP_CONFLICT) return 'held';
            const answer = (await response.json().catch(() => ({}))) as { code?: unknown };
            return answer.code === 'INTERRUPTIONS_EXHAUSTED' ? 'exhausted' : 'lost';
        },

        async leases(ids, withThreads = false) {
            return bestEffortLeases(post, ids, withThreads);
        },
    };
}
