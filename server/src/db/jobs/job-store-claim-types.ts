/** The claim a driver receives when it takes a job. Types only. */

import type { ClaimAttachment } from './job-store-attachments.js';
import type { AgentAccess, ExecutorType } from '@factory-ai/core/contract';
import type { HiddenSkill, PinnedSkill } from './job-store-skill-pin.js';
import type { BellowsConfig } from '../../workspace/bellows.js';
import type { LastGateReport } from './job-store-job-types.js';
import type { ServiceSpec } from '../../workspace/bellows-services.js';
import type { EvidencePolicy, ReviewEvidence } from '../evidence-policy.js';

/**
 * One declared block-helper step, resolved onto a claim (issue #207's transport, #122's first
 * producer): the driver's `HelperPlan` shape by wire convention — this package does not import
 * driver's types, and never needs to; the field names alone are the contract. `input` is resolved
 * here, generically for every helperId alike — today just the thread's recorded PR publication,
 * when it has one.
 */
export interface ClaimHelperPlan {
    helperId: string;
    phase: 'pre' | 'post';
    githubWriting: boolean;
    input: unknown;
}

/** What a worker gets back from a successful claim. The lease token is its proof for later. */
export interface Claim {
    id: string;
    command: string;
    /**
     * The files this run carries (116), computed at read: the thread's files bound at or before the row's creation, oldest
     * carrier first. A review carries the row it reviews. The runner fetches each through the lease-scoped worker route
     * and verifies its sha256.
     */
    attachments: ClaimAttachment[];
    attempts: number;
    maxAttempts: number;
    /**
     * Whether a loss of this attempt ends the job: its attempts and its interruption
     * budget are both spent, so the board retires it `dead` when this lease expires. Until then a
     * lost attempt is an interruption, and a driver that cannot run it leaves it to the lease.
     */
    lastAttempt: boolean;
    /** The row's claim sequence (057): bumped by every claim, never refunded like `attempts`. */
    claimSeq: number;
    /**
     * When the run's FIRST claim was taken, across every attempt that ever held it (the earliest
     * `job_execution.created_at`). The close-time usage read is bounded by it, so a run a node loss
     * interrupted and a new runner adopted counts the first attempt's usage too. Absent on a claim that
     * records no execution (a review); a follow-up is its own row and starts its own window.
     */
    runStartedAt?: string | null;
    leaseToken: string;
    /**
     * The attempt's telemetry export credential (with its id), rendered into the runner's telemetry
     * config. Unlike `leaseToken` no claim rotates it, so an adopted runner keeps exporting under it.
     */
    ingestToken: string;
    /** The attempt's gateway token (docs/gateway.md): minted by this claim, shown once, never stored in the clear and never logged. A takeover claim gets a new one. */
    gatewayToken: string;
    leaseExpiresAt: string;
    /**
     * The organization's key (`auth/org-key.ts`), the same on every claim of every row of the org whichever driver
     * claims it: the drivers key gate identities and helper receipts with it, so both survive a takeover.
     */
    orgKey?: string;
    /**
     * The executor profile type selected by the task's stamped executor label. Null when the
     * profile no longer exists; the driver reports that as a task failure instead of choosing a
     * deployment-wide CLI.
     */
    executorType: ExecutorType | null;
    /**
     * Why the stamped profile may not launch (issue 440) — set when it is suspended, with
     * `executorType` null and its config withheld. The driver fails the task with this sentence
     * before any runner starts; a removed profile stays the plain null `executorType`.
     */
    executorRefusal: string | null;
    /**
     * Whether the key in the agent's auth slot came from exactly one provider connection (`keySourceOf`): only then
     * may a provider's auth refusal be handed back as a key-rejected hand-back; otherwise it is an ordinary failure.
     */
    providerKeyFromConnection: boolean;
    /**
     * The runner class the stamped profile names, resolved at claim; null runs in the driver's default.
     * The driver is the authority on the name: one it does not declare fails the task `config`.
     */
    runnerClass: string | null;
    /**
     * Why the task's selected skills cannot run — a skill the catalog lacks, or a
     * connection whose env names the task's environment does not hold. Names only, never a value.
     * The driver fails the task `config` with this sentence before any runner starts; null when
     * nothing was selected or every requirement is met.
     */
    skillRefusal: string | null;
    /**
     * The org and workspace skill versions this row's task runs with, pinned when the row was made: `[]`
     * when it selected none and for a reviewer. Each version's bytes are the runner's to fetch under this lease
     * (`POST /api/jobs/:id/skills/:versionId/content`, `x-content-sha256` = `sha256`); a pin is never re-resolved
     * across claims, so a takeover or retry delivers the same versions.
     */
    skillPin: PinnedSkill[];
    /**
     * The skills this row's CLI must not list, decided once when the row's skills were pinned and never
     * re-read by a claim: `{name, source: builtin | org | workspace, reason: switched_off | needs_connection,
     * connection?}`. `[]` when nothing is hidden; a reviewer row decides with no bindings.
     */
    skillHidden: HiddenSkill[];
    /**
     * Why the task's execution plan cannot launch: its `.bellows.yaml` at the claimed revision does
     * not parse, declares an image the pod cannot run, or declares services whose ports collide in
     * the task pod's shared network namespace — or the installation cannot read the revision at
     * all. An actionable sentence. The driver fails the task `config` with it before any runner
     * starts; null when the plan is schedulable (or the repository declares none).
     */
    planRefusal: string | null;
    /**
     * Who queued the job, so a worker can run it as them. Null for an unattributed job.
     *
     * It was shipped ahead of any consumer so that the per-user work would be a change to the
     * driver alone. `workspacePath` below is the first half of that arriving; the per-user Claude
     * credential is still to come, and this field is what it will read.
     */
    userId: string | null;
    /**
     * The board-owned Factory execution context, rendered by `master-prompt.ts` from
     * trusted claim metadata alone — never from `job.command`, a node's own prompt text, or any
     * other author-supplied content. Delivered through the executor's native system-instruction
     * channel, never concatenated into the command. Null only when the trusted metadata could not
     * produce a valid, bounded prompt (a workflow node claim whose snapshot is missing or does not
     * contain it) — the driver refuses the launch explicitly rather than running with no contract.
     * Thread-invariant: this claim's node and capabilities ride `turnContext` instead.
     */
    masterPrompt: string | null;
    /**
     * This claim's node and Factory-managed capabilities, rendered by `master-prompt.ts` like
     * `masterPrompt` and null exactly when it is. The driver delivers it per turn (a hook's env for
     * claude, a prompt prefix for opencode), never into `command` itself, which also names the commit.
     */
    turnContext: string | null;
    /**
     * Where that person's checkouts are, RELATIVE to the workspace root: `<orgId>/<userId>`.
     *
     * Ready-made rather than a raw id, because each side owns what it knows. The server owns the
     * layout — it is the thing that created the directory — and the driver owns where the volume is
     * mounted, which need not be the same path the server sees. Handing over a uuid would make the
     * driver reimplement a layout it cannot verify.
     *
     * Relative for the same reason: an absolute server-side path is meaningless inside a container
     * that mounts the volume somewhere else.
     *
     * Null when the job has no author, or when this deployment has no workspace root. The driver
     * FAILS such a job rather than falling back — see driver/src/loop/loop.ts.
     */
    workspacePath: string | null;
    /**
     * The id of the thread's ROOT job — the job itself, unless it is a follow-up, and then the
     * chain's first job. Read straight off the row's `root_job_id` column (022). The task worktree
     * is keyed by it, so every attempt of a task and every follow-up resuming its
     * session lands in the same tree, branched off the remote default. The driver cannot walk the
     * chain — the board owns the rows — so the claim is where the root travels.
     */
    rootJobId: string;
    /**
     * The branch the run bases its checkout and its PR on: the branch the thread's root
     * was created with. Absent when it named none, where the remote default (`origin/HEAD`) is the base.
     */
    baseBranch?: string;
    /**
     * The failed finish passes a run of this thread may answer before the close-time verifier judges it: the
     * root's `gate_fix_rounds`, frozen at create for every mode (163), carried as stored. Absent only when the root
     * holds none, which the schema refuses; the driver reads absence as unknown, never as 0.
     */
    finishRounds?: number;
    /** The commit a replay run started from, the root's `replay_start_revision`; absent on an ordinary task's claim. */
    replayStartRevision?: string;
    /**
     * The thread root's recorded start commit (`start_revision`); absent until the first starting sync reports it. A
     * read-only claim always carries it: null says none is recorded, so an absent one is a malformed claim.
     */
    startRevision?: string | null;
    /** The thread's access, present only when it is not `write` (docs/agents.md). */
    access?: AgentAccess;
    /**
     * Present only for a subtask (204): the thread whose volume it reads, read-only, and the identity the board recorded for
     * that volume at its first mount (`null` before the first one), and the repository of that thread (`null`: it has none, as a
     * coordinator's). Absent: the run reads no other volume.
     */
    sourceVolume?: { rootJobId: string; identity: string | null; repo: string | null };
    /** Present only when the run uses the slot of the run that asked for it (212): that run's id. Absent for every other run. */
    askerSlotOf?: string;
    /**
     * Whether the run is given the `bellows` MCP server: the board's rule (`board-access.ts`) decided from the thread's
     * root, true or false on every claim. A replay gets true, which may only read; a review's claim says false.
     */
    boardTools: boolean;
    /**
     * The ROOT job's command — `command` itself unless this is a follow-up. The driver's publisher
     * closes the issue it names: the run that publishes is often a follow-up whose own command
     * ("both OK") names none.
     */
    rootCommand: string;
    /**
     * The session this claim resumes, which the worker restores instead of starting a new one: a
     * follow-up's copy of its parent's, or the one an interrupted attempt of this row reported — a
     * lease-expiry takeover or a handover. Null when the claim starts a new
     * conversation: a first run, or a reclaim that spends an attempt.
     */
    resumeSessionId: string | null;
    /**
     * True when this claim should still deliver a follow-up's command — its first (or crashed)
     * attempt: into the parent conversation when `resumeSessionId` is set, behind a recap of the
     * thread when it is not (`follow-up-recap.ts`). Absent on a board that predates
     * follow-ups, so it is read as `?? false` on the driver side.
     */
    followUp: boolean;
    /**
     * Whether `resumeSessionId` was minted by an attempt of THIS row — a root's, a fresh workflow
     * node's, a sessionless follow-up's — rather than inherited from an earlier row of the thread.
     * Only such a session can be lost unwritten, with a driver gone before the CLI's
     * first write, so only its resume may start that id anew (`BELLOWS_RESUME_MAY_BE_UNWRITTEN`).
     * False when there is no session.
     */
    ownSession: boolean;
    /**
     * Whether this claim continues, in its session, the interrupted attempt it supersedes — a
     * lease-expiry takeover or a handover. `command` stays what that attempt's first
     * claim was delivered, the text its runner is marked with for adoption; the driver frames the
     * prompt as a continuation (`driver/src/continuation.ts`).
     */
    continuesInterrupted: boolean;
    /**
     * What became of the connections this job asked for while it ran, told once to the claim that
     * continues it (and again to a takeover of that claim). Absent when there is nothing to tell.
     */
    connectionOutcomes?: { provider: string; label: string; outcome: 'bound' | 'dismissed'; target: string | null }[];
    /**
     * The environment the runner starts with, resolved at claim time for THIS job's author and
     * repo label: org < workspace < repo, the more specific scope winning. Optional — absent on a
     * board built without an env store, which the driver reads as "no environment".
     *
     * It never carries `GITHUB_TOKEN` or `GH_TOKEN` (`withoutGithubToken`): the runner obtains the
     * App's installation token from the board's credential endpoint (docs/connections.md).
     *
     * Deliberately NOT persisted on the job row: `GET /api/jobs/:id` serves output and metadata to
     * every member, and storing the merged values there would publish the very secrets this
     * feature exists to hold.
     */
    env?: Record<string, string>;
    /**
     * The job's `owner/name` label, repeated on the claim so the driver can key the gate
     * environment container and resolve per-repo env without a second lookup. Absent on a board
     * that predates gates, which the driver reads as "no repo".
     */
    repo?: string | null;
    /**
     * The gates the repository's `.bellows.yaml` declares at `planRevision` — the environment image
     * they run in and the named commands they run — resolved by the board through the GitHub API.
     * Null when none is declared (the ordinary case); absent when the board resolved no plan.
     */
    gates?: BellowsConfig | null;
    /**
     * The latest passed or failed report per gate name across the thread's earlier rows, read at claim: empty when
     * the thread never stored one. The driver answers `factory-gate <name> --last` from it, so a gate whose
     * timeout refuses an ad hoc run can still be read.
     */
    lastGateReports: LastGateReport[];
    /** The services that file declares, validated as a whole with the gates; absent when there are none. */
    services?: readonly ServiceSpec[];
    /** The commit the plan was read at: the tip of the base branch (the default branch when none) at claim time. */
    planRevision?: string;
    /**
     * The evidence the repository requires before this work publishes or completes, read from the
     * `.bellows.yaml` at `planRevision`. ABSENT means none is required. `review` is the thread's review
     * evidence as of this claim; the driver refuses a publish the pair does not authorise.
     */
    policy?: EvidencePolicy;
    review?: ReviewEvidence;
    /**
     * The names of the reviewer profiles the repository declares, present when there
     * are any: what the driver provisions one dormant reviewer for. Absent on a reviewer's own claim.
     */
    reviewerProfiles?: readonly string[];
    /**
     * Present only on a named-profile review's claim: the git ref its worktree starts
     * from, and the wall-clock budget its profile grants. Such a claim gets no GitHub credential and
     * no member env beyond the profile's `connections`, never publishes, runs no gates and opens
     * no publish or question relay — the board decides all of that, never the caller.
     */
    reviewRun?: { profile: string; ref: string; timeoutMinutes: number };
    /**
     * Whether the driver may publish after this run's succeeded gated run. ABSENT on a
     * workflow-less claim — the driver reads its absence as "publish", the exact behavior before
     * workflows existed, which is what keeps the no-workflow claim byte-identical. On a workflow
     * row the board decides from the graph: true only for a publish node's run, so a mid-loop
     * review success never pushes (docs/workflows.md).
     */
    publish?: boolean;
    /**
     * False when the claimed workflow node launches no agent turn: the driver runs the node's
     * helpers, gates and publish and never starts a runner session. ABSENT means an agent node.
     */
    agent?: false;
    /**
     * Declared pre/post block-helper steps for this node's claim, resolved from
     * the snapshot node's own `helperPlans` — absent on every claim outside a block's expansion,
     * which is the ordinary case for every workflow-less and plain `agent`-node task today.
     */
    helperPlans?: ClaimHelperPlan[];
}
