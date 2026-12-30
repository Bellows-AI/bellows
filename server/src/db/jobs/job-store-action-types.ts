/**
 * The member-action half of the job store's interface: what `createJobStore` serves for create, follow up, retry,
 * edit, done, stop, suspend, interrupt, archive, remove, the wait pair and reopen.
 */

import type { BindConnectionResult, DismissRequirementResult } from './job-store-connections.js';
import type { IdempotencyInput } from './job-store-idempotency.js';
import type { SuspendResult } from './job-store-job-types.js';
import type { JobStore } from './job-store-types.js';
import type { ParamValues, WorkflowDefinition } from '../workflows/workflow-schema.js';
import type { ExecutorScope, ReplayOverrides, ResultSchema } from '@factory-ai/core/contract';
import type { TaskClaim } from './caller-claim.js';
import type { JobStatus } from './job-store-job-types.js';
import type { AgentSnapshot } from '../agents/agent-store.js';

/** The job and thread transitions the board writes: create, follow up, retry, edit, done, stop, remove, waits, reopen, and the worker-initiated suspend and interrupt. */
export interface JobActionStore {
    /**
     * `createdBy` is a parameter rather than something read off the body, and the route passes the
     * authenticated caller's id. A client-supplied one would be impersonation on the audit trail of
     * a route that runs shell commands.
     *
     * `target` carries the optional repo/executor labels the tasks chat groups and displays by,
     * and — when the task runs a workflow — the resolved workflow: the id, the ENTRY node the
     * thread's first run walks, and the definition SNAPSHOT frozen onto the root row. The snapshot
     * is the graph the whole thread walks: editing the workflow mid-flight changes later tasks,
     * never this one (docs/workflows.md). Null when no workflow resolved, which is the ordinary
     * create and behaves exactly as it did before 027.
     */
    create(
        command: string,
        createdBy: string | null,
        target: {
            repo: string | null;
            executor: string | null;
            /**
             * The scope the executor label names (issue 391): which profile list claim-time
             * resolution reads — the author's own rows (`user`) or the organization's (`org`).
             * Absent is `user`, the pre-391 meaning; the route normalizes the body's field and
             * refuses anything outside the pair, and the store stamps the resolved value.
             */
            executorScope?: ExecutorScope;
            /** The saved agent this task runs as (180): written with its frozen snapshot on the root, copied by follow-up, retry and workflow successor. */
            agent?: { id: string; snapshot: AgentSnapshot } | undefined;
            /** The model chosen for the task, over the profile's `config.model`. Absent is none. */
            agentModel?: string | null;
            /**
             * The skills the task selects, names the route validated against the
             * catalog. Stored on the root row only; a follow-up, retry or successor reads the
             * root's selection at claim time (055). Absent is none.
             */
            skills?: readonly string[];
            /**
             * The branch the task bases its checkout and PR on; null or absent is the remote default.
             * Stored on the ROOT row only: every later row of the thread reads it from there at claim.
             */
            baseBranch?: string | null;
            /** An explicit title, normalized by the route: stored on the root (origin `user`, revision 1) in the create transaction. */
            title?: string | null;
            /**
             * The connections (054, 094) the task names, bound on the ROOT in the create
             * transaction: each must be bindable by the author or the create is refused with
             * `ConnectionRefusedError`. A bindable provider the author has exactly one personal
             * connection for binds by default; a provider a selected skill requires with none
             * becomes an open requirement the claim waits on. Absent is none named.
             */
            connectionIds?: readonly string[];
            /**
             * Completed uploads (116) the task carries, bound to the new job in the create transaction in the order named:
             * each must be a ready file of the author or the create is refused with `AttachmentRefusedError`. Absent is none.
             */
            attachmentIds?: readonly string[];
            /**
             * Published artifact versions (202) granted to the new thread, named by this request: each must be readable
             * by the caller or the create is refused with `ArtifactGrantRefusedError`. Absent is none.
             */
            artifactIds?: readonly string[];
            /** The result schema the request requires (205); a run that succeeds without one is a contract error. Absent is none. */
            expectedResult?: ResultSchema | null;
            /**
             * When the task runs a workflow: the resolved workflow — the id, the NAME frozen on
             * the root row as workflow_name, the ENTRY node the thread's first run walks, the
             * definition SNAPSHOT frozen onto the root row, and the validated launch parameter
             * values (`{{param.*}}` resolves from them on every row of the thread). The route
             * validates the values against the definition's declarations before calling; the
             * store freezes them as given. The name comes off the resolved record, the same trust
             * pattern as `createdBy` — never off the body. Null when no workflow was named: the
             * row is stamped objective mode (051) and no graph ever walks it.
             */
            workflow?: {
                id: string;
                name: string;
                node: string;
                snapshot: WorkflowDefinition;
                params: ParamValues;
            } | null;
            /**
             * The request's `Idempotency-Key`: a repeat of a recorded request answers
             * the row it made (`replayed`), a key reused for a different request throws
             * `IdempotencyKeyReusedError`. The same holds for `createFollowUp` and `createRetry`.
             */
            idempotency?: IdempotencyInput | undefined;
            /** The root of the task whose task principal asked (188); absent for a person's or an agent's create. */
            orchestratorRootJobId?: string | undefined;
            /** The task caller's own claim, held by the writing transaction; absent for everyone else. */
            callerClaim?: TaskClaim | undefined;
            /** A subtask (204): the thread whose volume the new root reads, read-only. Only `createSubtask` sets it. */
            sourceRootJobId?: string | undefined;
        }
    ): Promise<{ id: string; replayed?: boolean }>;

    /**
     * Queues a follow-up on a finished task: a new job that inherits the parent's repo, executor
     * and — the thread's PRIMARY — session ids, linked through `followUpTo`. Atomic and
     * conditional — the insert only lands when the parent is finished, no member of its thread is
     * unfinished, the parent is not done, and it is the caller's own task — so the refusals above
     * are decided in the same statement that would have created the row, never by a read that
     * could race a claim or a completion in between.
     *
     * The thread's labels, session and workflow name are ALL the parent's, taken from the row and
     * never from a body: an adjustment continues the run it adjusts, on the executor that ran it —
     * a conversation switching executors mid-thread is exactly the cross-CLI resume the driver
     * cannot do. Only the model may change: `model`, when given, replaces the parent's `agent_model` for this turn
     * and the turns after it. On a workflow thread the session copied is the primary (the first resume run's),
     * whatever node ran last, and the follow-up row itself is off-graph — no `workflow_node` —
     * so its completion re-fires the halted node's edges (docs/workflows.md).
     */
    createFollowUp(
        parentId: string,
        command: string,
        createdBy: string | null,
        idempotency?: IdempotencyInput,
        /** Connections to append to the thread's bindings; `ConnectionRefusedError` when any is not the author's to bind. */
        connectionIds?: readonly string[],
        /** The route's verdict that the caller is an org admin: it admits a thread whose owner is someone else. */
        admin?: boolean,
        /** Uploads to bind to the follow-up itself; `AttachmentRefusedError` when any is not the author's ready file. */
        attachmentIds?: readonly string[],
        /** The model this turn runs, overriding the parent's; absent or null copies the parent's. Never the agent. */
        model?: string | null,
        /** The task caller's own claim, held by the writing transaction; absent for everyone else. */
        callerClaim?: TaskClaim,
        /** Published artifact versions (202) granted to the thread by this follow-up; `ArtifactGrantRefusedError` when any is unreadable. */
        artifactIds?: readonly string[],
        /** The result schema the follow-up's request requires (205); absent or null requires none. */
        expectedResult?: ResultSchema | null
    ): Promise<{ id: string; replayed?: boolean } | FollowUpRefusal>;

    /**
     * The owner's answer to an open requirement: appends `connectionId` to the thread root's bindings
     * when `bindingRevision` is still current, and satisfies the requirement for its provider. `id` may
     * be any member of the thread; anyone but the execution user, or an unknown job, is `missing`.
     */
    bindConnection(
        id: string,
        input: { connectionId: string; bindingRevision: number },
        userId: string,
        /** The caller is an organization admin: may answer for a thread run as an agent's bot. */
        admin?: boolean
    ): Promise<BindConnectionResult>;

    /**
     * The owner declines `provider` for the thread: its open requirement closes as `dismissed` at the
     * current binding revision, the claim launches the task without it, and a later ask at that revision answers
     * `unavailable`. `missing` for an unknown job or anyone but the execution user; `none-open` when nothing is open.
     */
    dismissRequirement(
        id: string,
        provider: string,
        userId: string,
        admin?: boolean
    ): Promise<DismissRequirementResult>;

    /**
     * Queues a fresh attempt of the thread head's command: a new job in the SAME
     * thread — the thread's `root_job_id`, with the head's command, repo, executor and workflow
     * name copied at insert — that resumes NOTHING: no `parent_job_id`, no session. The claim
     * delivers it like any first fresh run (`resumeSessionId: null`, `followUp: false`), and
     * the worktree is the thread's own, keyed by the root. It re-runs the head's command as it
     * was, where a follow-up sends a new one.
     *
     * Atomic and conditional like the follow-up insert: the preconditions (terminal, not done,
     * the caller's own task) ride the named row's select with its `for update` lock, so the
     * refusals are decided in the same statement that would have created the row.
     */
    createRetry(
        id: string,
        createdBy: string | null,
        idempotency?: IdempotencyInput,
        /** The route's verdict that the caller is an org admin: it admits a thread whose owner is someone else. */
        admin?: boolean,
        callerClaim?: TaskClaim
    ): Promise<{ id: string; replayed?: boolean } | RetryRefusal>;

    /**
     * Edits a queued task's command in place: same id, same thread, where a stop
     * plus a re-create would have burned both. Queued rows only — the `job` row is an audit
     * record of what RAN, and a row that has run nothing has nothing audited to overwrite.
     * Author-scoped like the follow-up, null-safe both ways (`is not distinct from`): a null
     * caller may only edit an authorless row, the state every pre-accounts task is in.
     *
     * Workflow rows refuse (`workflow`): their command IS the interpolated entry prompt, and
     * the raw chat line that built it was never stored. Decided atomically against the claim:
     * the conditional UPDATE takes the row's lock, so a claim that commits while the edit
     * waits turns the edit's answer into `not_queued`, and an edit that commits first is what
     * the claim's `RETURNING command` hands the driver.
     */
    editCommand(id: string, command: string, caller: string | null): Promise<EditCommandResult>;

    /**
     * The user's verdict that the task is done. Terminal tasks only — a moving run is not the
     * user's to finish. Idempotent: marking a done task done again answers the same instant, and
     * the status rides along so the route can echo the task's state without a second read.
     *
     * Done is what frees the task worktree: when the whole thread is already terminal, the same
     * transaction queues a `task_reclaim` row for it — a failed or finished thread that nobody
     * closed keeps its tree, and the done on any one member (the UI marks the head) is what
     * makes it the thread's done. A thread still moving is not queued here; its last completing
     * attempt finds the done in place and reclaims at the verdict.
     *
     * `doneBy` is the authenticated caller's id, passed by the route like `createdBy` on create —
     * never read off a body. Stamped beside `doneAt` with the same coalesce: the second "done"
     * keeps the first writer's actor.
     */
    markDone(
        id: string,
        doneBy: string | null
    ): Promise<{ status: JobStatus; doneAt: string } | 'missing' | 'conflict'>;

    /**
     * The user's stop. A QUEUED row never started, so it is settled `stopped` right here: the
     * turn is over. A RUNNING row whose lease is still live is
     * stamped `cancel_requested_at` (idempotently) and left running: the driver reads the request
     * on the heartbeat it already sends, kills its runner and settles it with the existing
     * suspend route — the flag IS the stop travelling, and the settle clears it. A RUNNING row
     * whose lease has already expired settles `stopped` here instead: nobody holds
     * the lease, and a stamp would wait for a heartbeat nobody will send. A row that already
     * ended refutes with its status.
     *
     * `stoppedBy` is the authenticated caller's id, passed by the route. Stamped at request time
     * with the same first-writer coalesce as the flag it rides beside.
     */
    stop(id: string, stoppedBy: string | null, callerClaim?: TaskClaim): Promise<StopResult>;

    /**
     * The user's archive, which replaces the remove: the thread leaves the active list and its runs, logs, PR links
     * and attachments stay readable. Every live member is stopped first (the stop a Stop does), then the stamp lands
     * on the whole thread; the thread's open PR wait is cancelled. Idempotent.
     * An archived thread takes no follow-up or retry until `unarchiveThread`, and plan retention skips it.
     * `archivedBy` is the authenticated caller's id, passed by the route. The archive also records the person's act and the
     * stop fence, always, for the tasks below the thread (`task_archive`, 207).
     */
    archiveThread(id: string, archivedBy: string | null): Promise<ArchiveResult>;

    /**
     * Archive's inverse: the thread returns to the bucket it left, and the act is recorded for the tasks that were
     * archived with it. No run starts again. `not_archived` for a thread no one archived.
     */
    unarchiveThread(id: string, unarchivedBy: string | null): Promise<UnarchiveResult>;

    /**
     * Deletes the WHOLE thread — the root and every follow-up — in one
     * transaction and queues a task_reclaim row for the worktree, so the driver (which is the only
     * thing that can remove the tree and the only thing with a live lease to do work in) reclaims
     * it without the removed thread having any job left to hang the work on. Refuses while any
     * member of the thread is running, under the same per-thread lock the claim takes, so a claim
     * can never slip a running row between the refusal check and the delete.
     *
     * No route, CLI command or MCP tool reaches it (archive replaced the user's remove); retention's row step runs the same body.
     * `removedBy` is the caller's id. It rides the
     * task_reclaim row, because the thread rows are deleted in the same transaction — a
     * removed_by on job would be written and immediately deleted.
     */
    removeThread(id: string, removedBy: string | null): Promise<RemoveResult>;

    /**
     * The user's wait-cancel: ends the thread's open durable PR wait with reason
     * `cancelled by user`, so a thread parked past a missed webhook can be closed out by hand.
     * Takes no lease — a wait holds no runner. Cancel ends the WAIT, never a running turn (stop
     * is for turns); a continuation already woken and claimed is settled by the claim's
     * cancellation fence, exactly as a PR close would.
     *
     * `cancelledBy` is the authenticated caller's id, passed by the route — recorded on the wait
     * row (045) with the same first-writer coalesce as the 025 actors, and used for the
     * author-scoping check. `id` may be ANY member of the thread: the wait belongs to the root.
     */
    cancelWait(id: string, cancelledBy: string | null, admin?: boolean): Promise<CancelWaitResult>;

    /**
     * The user's poke: re-evaluates the thread's parked PR wait NOW — the wake
     * transaction the sweep runs, minus the pending gate, because the board has no other GitHub
     * input than webhooks and the motivating case is one that never arrived. The woken
     * continuation's own claim-time pre-helper re-fetches the PR state (a false wake costs a
     * helper container and a re-park, never an agent turn — the wait node's generous wake bound
     * absorbs those). `woken: false` on nothing parked, an already-woken round or an active
     * member; a poke folded nothing (delivery_count 0) is the audit signature of a user wake.
     *
     * `pokedBy` is the authenticated caller's id, used for the author-scoping check — the poke
     * queues a continuation that runs in the author's worktree under the author's executor.
     * `id` may be ANY member of the thread.
     */
    pokeWait(id: string, pokedBy: string | null, admin?: boolean): Promise<PokeWaitResult>;

    /**
     * The user's reopening of a done task: clears the done stamp on EVERY member of
     * the thread and withdraws a queued task_reclaim row, so a task closed by mistake can be
     * followed up again — `createFollowUp`'s thread-wide done predicate is what this reverses.
     * Decided under the same per-thread advisory lock the claim, remove and reclaim ack take, so
     * the checks, the withdraw and the clear see every earlier claim and ack of the thread commit;
     * the withdraw only takes rows no acquisition ever took, and re-verifies after the delete, so a
     * row claimed mid-transaction is refused rather than yanked from under its worker.
     *
     * Refuses once the worktree is gone (`reclaimed` — the `worktree_reclaimed_at` marker, 045:
     * stamped at the ack), and while a reclaim may be in flight (`reclaiming` — any acquisition
     * of the row, its lease live or expired: a reclaim group can outlive its driver, so only the
     * ack ends the refusal), because a follow-up resumes a session in the tree it ran in. Not
     * idempotent: reopening a task that is not done answers `not_done`, and so does the second
     * reopen.
     */
    reopen(id: string): Promise<ReopenResult>;

    /**
     * Ends a running job's attempt. Lease-guarded, like every other worker write. The parking IS
     * the user's stop landing — the row settles `stopped` (terminal, session kept for the follow-up
     * that continues the conversation).
     */
    suspend(id: string, leaseToken: string): Promise<SuspendResult>;

    /**
     * Records an attempt the infrastructure interrupted, lease-guarded, refunding the
     * attempt and appending the reason. `release` hands the claim back claimable at once (a drained
     * driver, an evicted runner) — queued, or stopped when a Stop got there first — with the
     * segment banked; without it the claim is an adopter's and keeps its lease, `claimSeq` naming
     * the earlier attempt it adopted; the adopting claim's launch becomes `adopted`, linked to that
     * claim. `refused` says the runner never started. `blocked` (a release only) says the claim waits on a leftover still terminating: it spends no budget, is accepted past a spent one, and defers the next claim `BLOCKED_RETRY_SECONDS`. `deferred` (a release only) says nobody answered for the commit a read-only run starts on: the next claim is deferred alike, but it spends the budget, over `NODE_LOSS_WINDOW_MS`; of a writable run it is an ordinary release. `requirement` (a release only) says the task waits on a connection it asked for: no budget, accepted past a spent one, no deferral (the open requirement holds the claim). `nodeLoss` (a release only) says the platform took the attempt away (a drained driver, an evicted runner): it spends no `INTERRUPTION_BUDGET`, is accepted past a spent one, and counts against `NODE_LOSS_BUDGET` per `NODE_LOSS_WINDOW_MS` instead. `orgSuspended` (a release only) says the attempt was handed back because its organization is suspended (the heartbeat's `release`): no budget, accepted past a spent one, no deferral (the claim holds a suspended org's rows). `providerKeyRejected` (a release only) says the run ended on the provider's auth refusal of its key: the connection its executor selects is marked key-rejected with the message (sanitized), the attempt spends no budget and the task waits queued until the key is replaced or checked; when the board cannot name that connection (or the key was replaced since the run began) it records as an ordinary release. `providerBudgetExhausted` (a release only) says the run ended on the provider's refusal for spend: the connection its executor selects is marked out of budget with the message (sanitized) under the same rules as `providerKeyRejected`, and a body sends at most one of the two. `daemonLoss` (a release only) is a dockerd lost under a failed gate: the third consecutive one on is recorded without `nodeLoss` and unrefunded, spending an attempt and `INTERRUPTION_BUDGET` (`REPEATED_DAEMON_LOSS_NOTE`). `exhausted` once `INTERRUPTION_BUDGET` (or, for a node loss, that bound) is spent: nothing
     * changed, and the caller reports or leaves the attempt as before.
     */
    interrupt(
        id: string,
        leaseToken: string,
        interruption: {
            reason: string;
            release: boolean;
            claimSeq?: number | null;
            refused?: boolean;
            blocked?: boolean;
            deferred?: boolean;
            requirement?: boolean;
            nodeLoss?: boolean;
            daemonLoss?: boolean;
            orgSuspended?: boolean;
            providerKeyRejected?: { message: string };
            providerBudgetExhausted?: { message: string };
        }
    ): Promise<SuspendResult | { result: 'exhausted' }>;
}

export type CreateTarget = Parameters<JobStore['create']>[2];

/** The replay columns of one root insert (`insertJobInTx`): the source, what the request changed, the resolved start. */
export interface ReplayInsert {
    of: string;
    overrides: ReplayOverrides;
    startRevision: string;
    startExact: boolean;
    /** The source root's frozen `gate_fix_rounds`, copied as stored, never re-read from the requester's profile. */
    gateFixRounds: number;
}

/** A created row's id; `replayed` when a repeated idempotent request found it already made. */
export type CreatedRef = { id: string; replayed?: boolean };

/**
 * Why a follow-up was refused.
 *
 * - `missing`      no such job in this organization.
 * - `not_finished` the parent, or any other member of its thread, is still queued or running —
 *                  the thread's turn is not over, as a retry's refusal says.
 * - `task_done`    the user has declared the task done; the conversation is closed.
 * - `task_archived` the task is archived; unarchive it first.
 * - `forbidden`    the parent was queued by a different account. The child would inherit the
 *                  parent's session, and a session resumes only in the checkout tree it ran in —
 *                  the author's; a member's command may only ever run in their own tree.
 */
export type FollowUpRefusal = 'missing' | 'not_finished' | 'task_done' | 'task_archived' | 'forbidden';

/**
 * Why a retry was refused. The follow-up set — a session is never a precondition of
 * either.
 *
 * - `missing`      no such job in this organization.
 * - `not_finished` the task is still queued or running — its run is not over.
 * - `task_done`    the user has declared the task done; the conversation is closed.
 * - `forbidden`    the task was queued by a different account. A retry runs in the thread's
 *                  worktree, which lives in the author's checkout tree — the author-scoped rule
 *                  follow-up takes.
 */
export type RetryRefusal = 'missing' | 'not_finished' | 'task_done' | 'task_archived' | 'forbidden';

/**
 * What a stop request did.
 *
 * - `stopped`   the row was settled `stopped` in place — it was queued (never started), or it
 *               was running under a lease that has already expired (nobody holds it, so there
 *               is nobody left to deliver to — issue #152); the turn
 *               is over.
 * - `requested` the row is running under a live lease; the worker has been told and will settle
 *               it. The timestamp is the FIRST request, kept on later stops so the answer is
 *               idempotent.
 * - `missing`   no such job in this organization.
 * - `conflict`  the row already ended — there is no turn left to stop.
 */
export type StopResult =
    | { result: 'stopped' }
    | { result: 'requested'; cancelRequestedAt: string }
    | 'missing'
    | { result: 'conflict'; status: JobStatus };

/**
 * What a queued-command edit did.
 *
 * - `ok`         the command was replaced. The new command rides the answer so the route can
 *                echo it without a second read.
 * - `missing`    no such job in this organization.
 * - `not_queued` the row has been claimed — or already ended — and the command is the run's
 *                input now. The status the store answered with rides along so the route can
 *                name it.
 * - `workflow`   the row's command was built by interpolating a workflow node's prompt — the
 *                raw chat line was never stored, so there is nothing to edit from.
 * - `forbidden`  the task was queued by a different account (author-scoped like the follow-up:
 *                the command runs in the author's checkout tree).
 */
export type EditCommandResult =
    | { result: 'ok'; command: string }
    | 'missing'
    | { result: 'not_queued'; status: JobStatus }
    | 'workflow'
    | 'forbidden';

/**
 * What a task removal did.
 *
 * - `ok`        the whole thread is gone and a worktree reclaim is queued. The root the driver
 *               must reclaim — the id, the repo label and the relative workspace path — rides the
 *               answer and the queue row, so the worker never has to touch the job table.
 * - `missing`   no such job in this organization.
 * - `conflict`  a member of the thread is still running. The user stops it first; the worktree a
 *               live runner is editing must not be torn out from under it.
 */
export type RemoveResult =
    | { result: 'ok'; rootJobId: string; repo: string | null; workspacePath: string | null }
    | 'missing'
    | 'conflict';

/**
 * What an archive did.
 *
 * - `ok`      the whole thread is archived (every live member was stopped first). It leaves the active
 *             list; its thread, runs, logs, PR links and attachments stay readable.
 * - `missing` no such job in this organization.
 */
export type ArchiveResult = { result: 'ok'; rootJobId: string } | 'missing';

/** What an unarchive did: `not_archived` is a thread no one archived (not idempotent, like reopen). */
export type UnarchiveResult = { result: 'ok' } | 'missing' | 'not_archived';

/**
 * What a user wait-cancel did.
 *
 * - `ok`        the thread's open wait was cancelled — reason `cancelled by user`, the acting
 *               caller stamped beside it; a parked round is permanently unwakeable and a woken
 *               continuation is settled by the claim's cancellation fence.
 * - `missing`   no such job in this organization.
 * - `no_wait`   the thread has no OPEN wait — it never parked, or the wait already ended. The
 *               route says 409: a cancel that changed nothing has no wait to name.
 * - `forbidden` the thread was queued by a different account (author-scoped like the follow-up:
 *               the woken continuation runs in the author's worktree).
 */
export type CancelWaitResult = { result: 'ok' } | 'missing' | 'no_wait' | 'forbidden';

/**
 * What a user poke did: the parked round's wake transaction, run now.
 *
 * - `ok`        the poke ran; `woken` says whether a round was actually woken — false is an
 *               honest answer for nothing parked, a round already woken, or an active member,
 *               and inserts nothing (a replay costs nothing and wakes nothing).
 * - `missing`   no such job in this organization.
 * - `no_wait`   the thread has no OPEN wait — nothing to evaluate, the route says 409.
 * - `forbidden` the thread was queued by a different account.
 */
export type PokeWaitResult = { result: 'ok'; woken: boolean } | 'missing' | 'no_wait' | 'forbidden';

/**
 * What a reopen did.
 *
 * - `ok`          the thread's done stamp is cleared and any queued worktree reclaim withdrawn —
 *                 the task can be followed up again.
 * - `missing`     no such job in this organization.
 * - `not_done`    no member of the thread carries the done stamp — nothing to reopen. Reopen is
 *                 deliberately NOT idempotent: the second call answers this, the state the first
 *                 left behind.
 * - `reclaimed`   the worktree was already removed (the reclaim row acked) — a follow-up would have
 *                 nothing to resume in.
 * - `reclaiming`  a driver holds a LIVE claim on the reclaim — the tree is being removed right
 *                 now. Retry once the claim settles: an ack stamps the marker (`reclaimed`), an
 *                 expired lease reverts the row to withdrawable (`ok`).
 */
export type ReopenResult = { result: 'ok' } | 'missing' | 'not_done' | 'reclaimed' | 'reclaiming';

/** What the stop cascade needs of the job store; kept apart from `JobActionStore`, which the thread-action slice implements. */
export interface StopBelowStore {
    /**
     * The stop of a run below a stopped task, applied by the stop cascade: `stop` without a fence of its own, which
     * leaves a run that already carries a stop request as it is. `stoppedBy` is the person of the fence.
     */
    stopBelow(id: string, stoppedBy: string | null): Promise<StopResult>;
}

/** What the archive cascade needs of the job store: one thread at a time, the decision made under its lock. */
export interface ArchiveBelowStore {
    /**
     * Brings the thread rooted at `rootJobId` in line with the acts of people above it (`task_archive`, 207): archives it
     * (stopping what still runs), brings it back, or leaves it as it is. The question is asked again under the thread's
     * lock. `gone`: the thread is being deleted. A read that could not be confirmed throws and changes nothing.
     */
    followArchive(rootJobId: string): Promise<'archive' | 'unarchive' | 'none' | 'gone'>;

    /** How many tasks an archive of `id` takes along and how many of them have an unfinished run; a failed read throws. */
    archivePreview(id: string): Promise<{ below: number; running: number } | 'missing'>;
}
