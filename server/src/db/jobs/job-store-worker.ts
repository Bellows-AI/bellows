/**
 * What a leased worker reports after the claim: heartbeat, session/progress/gates reports, the gate
 * re-read, and `complete` — whose verdict transaction also records the
 * publication and walks the workflow to its next node (docs/workflows.md).
 */

import { waitAdvisoryXactLock } from '../pool.js';
import type { TransactionSql } from 'postgres';
import { beginRetrying, threadRests } from './caller-claim.js';
import { USER_SCOPE, WORKFLOW_MODE, type ExecutorScope, type JobMode } from '@factory-ai/core/contract';
import { lockRootRowsInTx, requirementWaitOf } from '../connection-bindings.js';
import { orgRelease } from '../org-status.js';
import { planLimits, type StopCause } from '../plan-limits.js';
import type { EvidencePolicy } from '../evidence-policy.js';
import { type RequireConnectionResult, requireConnectionRow } from './job-store-connections.js';
import { enforceCompletionPolicy } from './job-store-evidence.js';
import { type OutcomeTally, reportCommitted, withTally } from './job-store-outcome-tally.js';
import { ignoresPublication, subtaskHoldsVolume } from './job-store-read-only.js';
import { recordReportedSession, recordRunEnvironment, type SessionEvidence } from './job-store-provenance.js';
import { answeredQuestionsOf } from './job-store-questions.js';
import { fingerprintOf, missedSettle, recordReceipt, type SettleKey } from './job-store-receipts.js';
import { stagedFingerprint } from './job-store-staged.js';
import { exists, insertWorkflowSuccessor, runtimePatch, stopReviewsOf } from './job-store-rows.js';
import { issueVerdictReclaim, liveVerdictReclaim, reclaimSourceOfSubtask } from './job-store-reclaim-queue.js';
import type {
    FailureCause,
    FailureKind,
    GateReport,
    JobOutcome,
    LeaseResult,
    ModelUsage,
    RuntimeVitals,
    SettleRefusal,
    SourceChanged,
} from './job-store-job-types.js';
import type { JobStore } from './job-store-types.js';
import type { JobStoreContext, JobStorePrs } from './job-store-context.js';
import { type CompletedRun, nextTransition, primarySessionId } from '../workflows/workflow-engine.js';
import { enterRuntimeBoundary } from '../workflows/workflow-blocks/runtime.js';
import { entersBlockHelperNode, settleBlockWaits } from '../workflows/workflow-blocks/runtime-settle.js';
import { linkPublishedPrInTx } from '../agents/agent-thread-link.js';
import { applyMergeClosureIfMerged, mergeClosureMarkerSet, prLockKey, settleIfMergeClosed } from './job-store-merge.js';
import type { WorkflowDefinition, ParamValues } from '../workflows/workflow-schema.js';
import type { RecordedEvidence } from '../evidence-policy.js';
import { terminalFragment, doneFragment } from './job-store-sql-fragments.js';

/** The lease-fenced writes a running attempt reports: heartbeat, session, progress, gates, completion. */
export interface JobWorkerStore {
    heartbeat(
        id: string,
        leaseToken: string,
        leaseSeconds: number
    ): Promise<{
        result: LeaseResult;
        leaseExpiresAt: string | null;
        cancelRequested: boolean;
        /** Every `answered` question of this lease token — applied idempotently by the driver. */
        answeredQuestions: { questionId: string; answers: Record<string, string> }[];
        /**
         * An open runtime requirement on the thread was asked by THIS row: the run ends and is handed back.
         * Keyed by job, not claim: a takeover of the asker carries it too.
         */
        requirementWait: boolean;
        /**
         * Why the board asks the stop, when it asked it on its own: `wall-time` once the run banked its plan's wall
         * time. Null for a member's stop and on every beat that asks none.
         */
        stopCause: StopCause | null;
        /**
         * The board asks the attempt handed back as a resumable interruption: `org-suspended` while its org (cloud) is
         * suspended or refused (`org-status.ts`). Null on every other beat.
         */
        release: 'org-suspended' | null;
    }>;

    /**
     * The running attempt asks for a connection it needs, lease-fenced: `bound` (the thread has a usable
     * binding, or the lone candidate was just bound), `unavailable` (nobody can bind, or the owner dismissed it) or
     * `waiting` (an open requirement now holds the next claim; the caller ends the run). `lost` / `missing` as every
     * lease-fenced write.
     */
    requireConnection(
        id: string,
        leaseToken: string,
        provider: string,
        target?: string
    ): Promise<RequireConnectionResult>;

    /**
     * Records the agent session the running attempt is using, so a reader can open it. Lease-guarded
     * like every other worker write: a superseded worker must not relabel the run that replaced it.
     * Null clears it — a refused start whose minted session never ran.
     */
    session(id: string, leaseToken: string, sessionId: string | null, evidence?: SessionEvidence): Promise<LeaseResult>;

    /**
     * Streams a rolling tail of the running attempt's output, so the dashboard can show the work
     * while it happens instead of a silent spinner — with the attempt's last sampled vitals riding
     * beside it when the driver has one. Lease-guarded like every other worker write, and REPLACE,
     * never append: the driver owns the tail window, and an unbounded append would grow the row for
     * as long as a session runs. The final complete report overwrites whatever this last stored.
     * A null `runtime` leaves the stored vitals alone — a missed sample costs freshness, not the
     * last good answer.
     */
    progress(id: string, leaseToken: string, output: string, runtime?: RuntimeVitals | null): Promise<LeaseResult>;

    /**
     * Replaces the run's gate state — the checks `.bellows.yaml` declared, executed in the
     * declared environment image. Lease-guarded like every other worker write, and REPLACE, never
     * append: the issue's UI contract is current/last ran only, and this side cannot know where a
     * previous report ended anyway.
     */
    gates(id: string, leaseToken: string, results: GateReport[]): Promise<LeaseResult>;

    /**
     * Records the verdict and answers it with whether the thread is DONE — computed in the same
     * transaction: `threadDone` is true only when every job of the thread — the root and every
     * follow-up — has reached `succeeded`, `failed`, `dead` or `stopped`, AND one of them carries the
     * user's `done_at`. The tree is the user's to free, so a thread that merely finished keeps
     * its worktree (a failed task's tree is exactly what a follow-up continues from); the
     * completing attempt reclaims only when the user has closed the thread. This is the driver's
     * worktree-reclaim signal, and it rides the lease-guarded complete rather than a
     * thread read so a worker credential never pulls audit data of jobs it does not hold. The
     * verdict-moment answer also closes the read-after-verdict race: a follow-up inserted after
     * the verdict commits cannot change an answer that was already given.
     *
     * A threadDone verdict queues the worktree reclaim claimed by the completing worker and answers
     * its id (`reclaimId`; null when another worker holds a live claim on it, or a reopen won the
     * race): the driver acks it after the removal, and the `worktree_reclaimed_at` marker follows
     * that ack. The answer is a settle receipt: the identical complete replayed under
     * the same lease answers it again; any other request under a concluded lease answers `lost`.
     */
    complete(
        id: string,
        leaseToken: string,
        result: {
            status: JobOutcome;
            exitCode: number | null;
            output: string | null;
            /**
             * The context the run reached — token total and cost, scraped by the runner from the
             * session database at close. Null when the runner scraped none (claude-code,
             * kubernetes, a failed readout). Merged into the `runtime` vitals, creating them when
             * no sample ever landed, so the finished row carries the context stats even with no
             * CPU sample beside them.
             */
            contextTokens?: number | null;
            contextCostUsd?: number | null;
            /**
             * The run's per-model token usage and reported dollars, read by the runner from the executor's own
             * session record at close; stored in the `runtime` vitals beside the context stats. Null or absent
             * means NOT REPORTED — the vitals keep no `modelUsage` key — and never zero usage. The verdict
             * overwrites the key (no add), so a retried verdict or a recovered runner's second read cannot double-count.
             */
            modelUsage?: ModelUsage[] | null;
            /**
             * The agent turns the run's root conversation took, counted by the executor from its
             * own session records at close. Null means UNMEASURED — the read failed, the run was
             * killed before it, or the mode keeps no record — and never zero; a genuine zero is
             * reported as 0. The task statistics treat an unmeasured run as excluded, not empty.
             */
            agentTurns?: number | null;
            /** How long `environment.setup` ran before the agent; null when none ran. */
            setupMs?: number | null;
            /**
             * What the run did, in the agent's own last words — lifted by the same close-time
             * read that counts the turns. Null is UNMEASURED, never empty; a string is the
             * agent's final text, already truncated by the driver and re-bounded by the route.
             */
            summary?: string | null;
            /**
             * The structured terminal reason, validated at the route against the
             * seven known kinds. Null (or absent) is "not a failure" — the column keeps null, so
             * a success and a pre-column row read the same.
             */
            failureKind?: FailureKind | null;
            /** The cause under a `gate`/`publish`/`helper` kind; absent overwrites to null. */
            failureCause?: FailureCause | null;
            /**
             * A subtask's answer to "did the files change" (204). Stored only on a thread that has a source, where an absent
             * answer reads `unknown`; ignored on any other thread.
             */
            sourceChanged?: SourceChanged | null;
            /**
             * The attempt's evidence record: the tree it started from, the tree its gates assessed
             * and how they ended. Stored on the row under the lease guard; absent overwrites to
             * null, so a retry never inherits the killed attempt's evidence.
             */
            evidence?: RecordedEvidence | null;
            /**
             * The publication the run reports — the PR identity a successful publish landed.
             * Omitted (or null) when the run published nothing, so no `job_pr` row is invented.
             * When present it is recorded in the verdict's own transaction, and its `repo` is
             * cross-checked against the leased job's own repo label: a payload may not claim
             * another org's repository by spelling it in the report.
             */
            publication?: {
                repo: string;
                prNumber: number;
                prUrl: string;
                headBranch: string;
                baseBranch: string;
            } | null;
        }
    ): Promise<{ result: 'ok'; threadDone: boolean; reclaimId: string | null } | SettleRefusal>;
}

export type HeartbeatResult = Awaited<ReturnType<JobStore['heartbeat']>>;

export async function heartbeatJob(
    ctx: JobStoreContext,
    id: string,
    leaseToken: string,
    leaseSeconds: number
): Promise<HeartbeatResult> {
    const { sql, orgId, wallTick } = ctx;
    // The heartbeat already travels every few seconds, which makes it the stop channel: a
    // `cancel_requested_at` stamped by the user's /stop is read here and handed to the
    // worker as `cancelRequested` — no new route, no separate poll. The stamp is cleared
    // only by the parking or completion that IS the stop happening, so a beat answers
    // false the moment the request was honoured.
    //
    // The plan's wall time rides the same channel: a run (never a review) whose banked wall clock reached it is
    // stamped here, its cause `wall-time`, and the driver parks it as any stop on either executor — a run outcome
    // (`stopped`), never an interruption. A member's stop already stamped keeps no cause.
    const { wallSeconds } = await planLimits(sql, orgId, ctx.planDefaults);
    const over =
        wallSeconds === undefined
            ? sql`false`
            : sql`(review_of is null and ${wallTick} >= ${wallSeconds}::bigint * 1000)`;
    const rows = await sql<
        { lease_expires_at: Date; cancel_requested_at: Date | null; stop_cause: StopCause | null }[]
    >`
        update job
        set lease_expires_at = now() + make_interval(secs => ${leaseSeconds}::int),
            stop_cause = case when cancel_requested_at is null and ${over} then 'wall-time' else stop_cause end,
            cancel_requested_at = case when ${over} then coalesce(cancel_requested_at, now()) else cancel_requested_at end
        where org_id = ${orgId} and id = ${id}
          and status = 'running' and lease_token = ${leaseToken}
        returning lease_expires_at, cancel_requested_at, stop_cause
    `;
    const row = rows[0];
    if (row) {
        return {
            result: 'ok',
            leaseExpiresAt: row.lease_expires_at.toISOString(),
            cancelRequested: row.cancel_requested_at !== null,
            stopCause: row.cancel_requested_at === null ? null : row.stop_cause,
            // The answers ride the beat the driver already sends (050): every answered question
            // of THIS attempt, re-listed each beat — the driver applies them idempotently.
            answeredQuestions: await answeredQuestionsOf(ctx, id),
            requirementWait: await requirementWaitOf(sql, orgId, id),
            release: await orgRelease(sql, orgId, ctx.deploymentMode),
        };
    }
    return {
        result: (await exists(sql, orgId, id)) ? 'lost' : 'missing',
        leaseExpiresAt: null,
        cancelRequested: false,
        answeredQuestions: [],
        requirementWait: false,
        stopCause: null,
        release: null,
    };
}

export async function sessionReport(
    ctx: JobStoreContext,
    id: string,
    leaseToken: string,
    report: SessionEvidence & { sessionId: string | null }
): ReturnType<JobStore['session']> {
    const { sql, orgId } = ctx;
    const { sessionId } = report;
    // The opencode reporter re-posts its session every sample (routes/ingest.ts): a session the row
    // already carries is no pointer write, and the answer is the lease's whether or not anything
    // changed. The history row rides the same transaction, guarded by the same lease.
    return sql.begin(async (tx) => {
        const held = await tx<{ session_id: string | null }[]>`
            select session_id from job
            where org_id = ${orgId} and id = ${id}
              and status = 'running' and lease_token = ${leaseToken}
            for update
        `;
        if (!held[0]) return (await exists(tx, orgId, id)) ? 'lost' : 'missing';
        // An environment report with no session never clears the pointer: only an environment-less null does.
        if (held[0].session_id !== sessionId && !(sessionId === null && report.environment)) {
            await tx`update job set session_id = ${sessionId} where org_id = ${orgId} and id = ${id}`;
        }
        if (report.environment) await recordRunEnvironment(tx, orgId, id, report.environment);
        if (sessionId !== null) await recordReportedSession(tx, orgId, id, { ...report, sessionId });
        return 'ok';
    });
}

export async function progressReport(
    ctx: JobStoreContext,
    id: string,
    leaseToken: string,
    report: { output: string; runtime: RuntimeVitals | null }
): ReturnType<JobStore['progress']> {
    const { sql, orgId } = ctx;
    const { output, runtime } = report;
    // The tail the driver sent IS the output while the run is going — stored verbatim,
    // replaced on every report. No append, no merge: this side cannot know where the
    // previous tail ended, and the driver already keeps the window bounded. The vitals
    // ride the same statement, merged KEY-WISE: a report without services keeps the fleet
    // a previous one carried, a report whose numbers could not be read keeps the last
    // good numbers, and a null sample still leaves the whole column alone.
    const patch = runtime === null ? null : runtimePatch(runtime);
    const rows = await sql<{ id: string }[]>`
        update job set output = ${output},
                       runtime = ${patch === null ? sql`runtime` : sql`coalesce(runtime, '{}'::jsonb) || ${sql.json(patch as never)}`}
        where org_id = ${orgId} and id = ${id}
          and status = 'running' and lease_token = ${leaseToken}
        returning id
    `;
    if (rows[0]) return 'ok';
    return (await exists(sql, orgId, id)) ? 'lost' : 'missing';
}

export async function gatesReport(
    ctx: JobStoreContext,
    id: string,
    leaseToken: string,
    results: Parameters<JobStore['gates']>[2]
): ReturnType<JobStore['gates']> {
    const { sql, orgId } = ctx;
    // The worker's list IS the gate state while the run is going — replaced whole on every
    // report, the `progress` precedent. Lease-guarded like every other worker write: a
    // superseded worker must not relabel the run that replaced it.
    const rows = await sql<{ id: string }[]>`
        update job set gates = ${sql.json(results as never)}
        where org_id = ${orgId} and id = ${id}
          and status = 'running' and lease_token = ${leaseToken}
    returning id
    `;
    if (rows[0]) return 'ok';
    return (await exists(sql, orgId, id)) ? 'lost' : 'missing';
}

export type CompleteResult = Parameters<JobStore['complete']>[2];

/**
 * complete()'s publication half: recorded in the VERDICT's transaction — the identity commits
 * with the run's terminal state or not at all. The repo the payload claims is cross-checked
 * against the leased job's own label before anything is written: a report can only record the
 * repository the board gave the job, never one it was not authorized to.
 */
export interface CompleteVerdict {
    rootJobId: string;
    jobRepo: string | null;
    publication: {
        repo: string;
        prNumber: number;
        prUrl: string;
        headBranch: string;
        baseBranch: string;
    } | null;
}

type CompleteAnswer = { result: 'ok'; threadDone: boolean; reclaimId: string | null };

/** What a complete answers: the verdict's answer, or why it was refused. */
export type CompleteOutcome = Awaited<ReturnType<JobStore['complete']>>;

/**
 * A complete that missed its lease-guarded update: the receipt's answer, with a reclaim order the
 * board has since acked, let lapse or handed another acquisition answered as none — a
 * late retry must never remove a tree under somebody else's reclaim.
 */
async function replayComplete(
    tx: TransactionSql,
    key: SettleKey
): Promise<CompleteAnswer | { result: 'lost' } | { result: 'missing' }> {
    const answer = await missedSettle<CompleteAnswer>(tx, key);
    if (answer.result !== 'ok' || answer.reclaimId === null) return answer;
    return (await liveVerdictReclaim(tx, key.orgId, key.leaseToken, answer.reclaimId))
        ? answer
        : { ...answer, reclaimId: null };
}

export async function completeJob(
    ctx: JobStoreContext,
    id: string,
    leaseToken: string,
    result: CompleteResult
): ReturnType<JobStore['complete']> {
    // One transaction, because the terminality answer must describe the thread AS THE VERDICT lands: the walk runs on
    // the same connection, where the just-updated row's new status is visible and no later follow-up can be.
    return reportCommitted(ctx.metrics, () =>
        beginRetrying(ctx.sql, (tx) => withTally((t) => completeInTx(tx, ctx, { id, leaseToken, result }, t)))
    );
}

/** Whether the attempt staged a conclusion other than this request under its lease. */
async function stagedApart(tx: TransactionSql, key: SettleKey): Promise<boolean> {
    const staged = await stagedFingerprint(tx, key);
    return staged !== null && staged !== key.fingerprint;
}

/** The verdict's column values, each by the overwrite rule its comment names. */
function verdictPatchOf(tx: TransactionSql, result: CompleteResult) {
    const { contextTokens, contextCostUsd, modelUsage, agentTurns, setupMs = null, summary } = result;
    const { failureKind, failureCause } = result;
    // The context stats ride the verdict and merge into the runtime vitals — the row keeps
    // its last CPU sample AND gains the context the run reached. The stats are stored
    // under the keys the task view reads (`contextTokens`, `costUsd`; the wire field is
    // the driver's `contextCostUsd`, the stored key is the cost's own name). A run with no
    // sample at all gets a vitals object holding the stats alone, so "died at a full
    // window" is visible even where no container sample ever landed. Neither stat present
    // → the column is left exactly as the samples left it.
    const context =
        typeof contextTokens === 'number' || typeof contextCostUsd === 'number' || modelUsage?.length
            ? tx.json({
                  ...(typeof contextTokens === 'number' ? { contextTokens } : {}),
                  ...(typeof contextCostUsd === 'number' ? { costUsd: contextCostUsd } : {}),
                  ...(modelUsage?.length ? { modelUsage } : {}),
              } as never)
            : null;
    // The close-time turn count: a number lands, and an absent one overwrites to null —
    // the report is the attempt's whole verdict, and a retried report that lost its read
    // must not inherit the killed attempt's count.
    const agentTurnsPatch = typeof agentTurns === 'number' ? agentTurns : null;
    // The close-time summary, same overwrite rule: the verdict replaces whatever the
    // attempt left, it never merges with one.
    const summaryPatch = typeof summary === 'string' ? summary : null;
    // The structured terminal reason (044), same overwrite rule: the verdict is
    // the attempt's whole write, so an absent kind overwrites to null — a success and a
    // pre-column row read the same, "not a failure".
    const failureKindPatch = failureKind ?? null;
    // The cause under that kind (065), same overwrite rule.
    const failureCausePatch = failureCause ?? null;
    const evidencePatch = result.evidence ? tx.json(result.evidence as never) : null;
    const sourceChangedPatch = result.sourceChanged ?? 'unknown';
    const runtimeUpdate = context === null ? tx`runtime` : tx`coalesce(runtime, '{}'::jsonb) || ${context}`;
    return {
        setupMs,
        agentTurnsPatch,
        summaryPatch,
        failureKindPatch,
        failureCausePatch,
        evidencePatch,
        sourceChangedPatch,
        runtimeUpdate,
    };
}

/**
 * The verdict's transaction body, shared by the driver's complete and the board's commit of a
 * staged conclusion (`job-store-conclusions.ts`). `staged` is the commit's: the policy
 * the attempt staged under, which the completion check reads instead of the row's — a later claim
 * may have stamped another. Without it, a conclusion staged under the lease binds the attempt: a
 * different verdict is refused as the conflict it is.
 */
export async function completeInTx(
    tx: TransactionSql,
    ctx: JobStoreContext,
    attempt: { id: string; leaseToken: string; result: CompleteResult; staged?: { policy: EvidencePolicy | null } },
    tally: OutcomeTally
): Promise<CompleteOutcome> {
    const { orgId, wallTick } = ctx;
    const { id, leaseToken, result, staged } = attempt;
    const { status, exitCode, output } = result;
    // A verdict ends the attempt as an outcome; every other move off `running` belongs to another
    // operation (084). Thrown, not filtered, so it never reads as a stale settle's `lost`.
    if (status !== 'succeeded' && status !== 'failed') throw new Error(`job ${id}: ${status} is not a verdict`);
    const {
        setupMs,
        agentTurnsPatch,
        summaryPatch,
        failureKindPatch,
        failureCausePatch,
        evidencePatch,
        sourceChangedPatch,
        runtimeUpdate,
    } = verdictPatchOf(tx, result);
    // The settle receipt's fingerprint: the whole store input, so only the identical
    // verdict replays the answer this attempt's conclusion recorded.
    const key: SettleKey = { orgId, jobId: id, leaseToken, operation: 'complete', fingerprint: fingerprintOf(result) };
    // Without a staged policy this is the driver's complete: a conclusion it staged binds it.
    if (!staged && (await stagedApart(tx, key))) return { result: 'conflict' };
    const rows = await tx<
        {
            id: string;
            root_job_id: string;
            repo: string | null;
            claimed_by: string | null;
            stop_pending: boolean;
            workflow_node: string | null;
            policy: EvidencePolicy | null;
        }[]
    >`
        update job set
            status      = ${status},
            exit_code   = ${exitCode},
            output      = ${output},
            finished_at = now(),
            -- The lease token is RETAINED, deliberately — the only settle point that
            -- keeps it (dead and suspend clear theirs). The reporter's final --once
            -- tail sample lands after this verdict, and it authenticates with the
            -- attempt's job-id + lease-token pair; clearing the token here would
            -- 401 that sample into silence and lose the run's last branch state. The
            -- pair stays attempt-scoped anyway: a reclaim rotates the token on the
            -- row, so a superseded attempt's pair stops resolving the moment the
            -- job is handed out again.
            -- The verdict is the last settle point of the attempt: bank its segment,
            -- so the task's clock covers the run that just ended.
            wall_clock_ms = ${wallTick},
            -- A stop request that never landed is settled by the run ending: the task
            -- finished, there is nothing left to park.
            cancel_requested_at = null,
            agent_turns = ${agentTurnsPatch},
            -- Same overwrite rule (069): no setup on this verdict stores null.
            setup_ms = ${setupMs},
            summary = ${summaryPatch},
            failure_kind = ${failureKindPatch},
            failure_cause = ${failureCausePatch},
            -- The attempt's evidence record, same overwrite rule: a retry never inherits the
            -- killed attempt's tree or gate outcome.
            evidence = ${evidencePatch},
            -- A subtask's answer (204): unknown when it sent none, never a value on a thread without a source.
            source_changed = case when exists (
                    select 1 from job r where r.org_id = job.org_id and r.id = job.root_job_id
                      and r.source_root_job_id is not null
                ) then ${sourceChangedPatch} end,
            runtime     = ${runtimeUpdate}
        where org_id = ${orgId} and id = ${id}
          and status = 'running' and lease_token = ${leaseToken}
        -- The subselect reads the row as the statement began: the stamp this UPDATE cleared.
        returning id, root_job_id, repo, claimed_by, workflow_node, policy,
            (select cancel_requested_at is not null from job where org_id = ${orgId} and id = ${id}) as stop_pending
    `;
    // The identical verdict replayed after its answer was lost answers that answer again
    // — read here, after the update waited out a concurrent identical one. Any
    // other report from a worker whose lease was concluded or reclaimed is refused, not
    // merged: the job is someone else's now, and the two runs did different work.
    if (!rows[0]) return replayComplete(tx, key);
    return settleVerdict(tx, ctx, { row: rows[0], key, result, staged }, tally);
}

/** The verdict's settle row: the columns the walk after the update reads, off the row it landed on. */
interface VerdictRow {
    id: string;
    root_job_id: string;
    repo: string | null;
    claimed_by: string | null;
    stop_pending: boolean;
    workflow_node: string | null;
    policy: EvidencePolicy | null;
}

/**
 * Everything the verdict's transaction does once the row landed: the reviews it ends, the
 * publication, the completion policy, the workflow walk and the thread's done-ness — and the
 * receipt that answers its replay.
 */
async function settleVerdict(
    tx: TransactionSql,
    ctx: JobStoreContext,
    landed: {
        row: VerdictRow;
        key: SettleKey;
        result: CompleteResult;
        staged: { policy: EvidencePolicy | null } | undefined;
    },
    tally: OutcomeTally
): Promise<CompleteOutcome> {
    const { orgId, wallTick, prs } = ctx;
    const { row, key, result, staged } = landed;
    const { status, output, publication } = result;
    const failureKindPatch = result.failureKind ?? null;
    const completedId = row.id;
    const rootJobId = row.root_job_id;
    const jobRepo = row.repo;
    const stopPending = row.stop_pending;

    // The root row first, ahead of the PR lock and every advisory lock below: a webhook holds roots then the
    // PR lock, and this verdict may close a root through it. Exception (b): the caller's own running row landed, and
    // the rest is one thread, in order.
    await lockRootRowsInTx(tx, orgId, [rootJobId]);
    // The caller's verdict ends its separate reviews: one still queued or running
    // has nothing left to inform, so it is stopped rather than left to finish orphaned.
    await stopReviewsOf(tx, { orgId, wallTick, stoppedBy: null }, [completedId]);
    // A review is a thread nobody marks done, and it queues no reclaim of its own: its
    // files live inside its caller's tree and leave with the caller thread's reclaim.

    await maybeRecordPublicationAndClose(tx, ctx, { rootJobId, jobRepo, publication: publication ?? null });

    // The workflow transition, when this thread walks a graph — decided HERE, in the
    // verdict's transaction (docs/workflows.md). A workflow-less thread has no
    // snapshot on its root and skips it: its completes behave byte-identically to
    // before 027.
    const [root] = await tx<WorkflowTransitionRoot[]>`
        select mode, workflow_id, workflow_name, workflow_snapshot, workflow_params, command, created_by, repo
        from job
        where org_id = ${orgId} and id = ${rootJobId}
    `;
    // The policy gate on completion: a succeeded verdict that ENDS work must carry the
    // evidence the repository requires, however the agent ran. A refusal rewrites the verdict
    // to a failed `policy` one inside this transaction, so the thread never sees the success.
    const verdict = await enforceCompletionPolicy(
        tx,
        { orgId, rootJobId, id: completedId },
        {
            node: row.workflow_node,
            snapshot: root?.workflow_snapshot,
            policy: staged ? staged.policy : row.policy,
            evidence: result.evidence,
        },
        { status: status as JobOutcome, output, failureKind: failureKindPatch }
    );
    // The verdict as it landed: a success the policy refused counts as the failed `policy` one.
    tally.settled(verdict.status, verdict.failureKind ?? 'none');

    // A Stop the verdict outran is honored: the thread stays where the Stop left it.
    if (root && !stopPending) {
        await runWorkflowTransition(tx, {
            orgId,
            rootJobId,
            root,
            completedId,
            ...verdict,
            prs,
        });
    }

    // The thread's state, read off the root column the row already carries (022) —
    // every member answers to the same root_job_id. The just-updated row's verdict
    // status is visible here, and the aggregate answers in one row: terminal means
    // every member reached `succeeded`/`failed`/`dead`/`stopped`; done means ONE member carries
    // the user's `done_at` (the UI marks the thread's head, so the column can sit on
    // any member). Both must hold before the tree may go. A transition-inserted row
    // above is queued, not terminal — the aggregate then says the thread moves on,
    // which is exactly why this read runs after the insert decision.
    const [thread] = await tx<{ total: number; terminal: number; done: number }[]>`
        select count(*)::int as total,
               count(*) filter (where ${terminalFragment(tx)})::int as terminal,
               count(*) filter (where ${doneFragment(tx)})::int as done
        from job
        where org_id = ${orgId} and root_job_id = ${rootJobId}
    `;
    // Issue #390's late done-stamp: a merge-marked thread whose members all went terminal
    // WITHOUT any done landing (the closure skips running rows; the other settles close a
    // marked thread from their own arms). The shared conditional settle re-checks the marker
    // under the lock and stamps every terminal member (no actor), so the thread reads done
    // and the tree reclaims at this verdict. It no-ops on unmarked threads — one indexed
    // marker lookup is the whole cost of never deciding this on a stale pre-read.
    let threadDone = (thread?.total ?? 0) > 0 && thread!.total === thread!.terminal && thread!.done > 0;
    if (!threadDone) {
        threadDone = await settleIfMergeClosed(ctx, rootJobId, tx);
    }
    // A threadDone-true verdict IS the worktree-reclaim order, queued owned by this attempt's
    // lease token in the verdict's transaction: the driver removes the tree on this answer
    // and acks the row, and the ack — not this verdict — stamps `worktree_reclaimed_at`, so
    // reopen never reads "tree gone" for a tree still on the volume, and a driver that dies
    // mid-removal leaves the row to the queue once its lease expires.
    // A subtask that reads this thread's volume keeps it (204); the settle of its last run queues the reclaim.
    const reclaimId =
        threadDone && !(await subtaskHoldsVolume(tx, orgId, rootJobId))
            ? await issueVerdictReclaim(tx, ctx, rootJobId, { worker: row.claimed_by, leaseToken: key.leaseToken })
            : null;
    // A subtask that ended frees the volume it read, when the thread it read is done and nothing else holds it (204).
    await reclaimSourceOfSubtask(tx, orgId, rootJobId);
    const answer = { result: 'ok', threadDone, reclaimId } as const;
    await recordReceipt(tx, key, answer);
    return answer;
}

export async function maybeRecordPublication(
    tx: TransactionSql,
    prs: JobStorePrs | undefined,
    verdict: CompleteVerdict
): Promise<void> {
    const { rootJobId, jobRepo, publication } = verdict;
    if (publication && prs && publication.repo === jobRepo) {
        await prs.recordPublication({ root: rootJobId, ...publication }, tx);
    }
}

/**
 * The verdict's publication half plus issue #390's merge-before-publication application, under the
 * PR-scoped advisory lock both merge writers take first (`job-store-merge.ts`'s `prLockKey`): a
 * merge delivery racing this verdict serializes here, so whichever commits second sees the
 * other's rows — a delivery that committed first is applied inline (the closure this verdict's
 * association was waiting for), and a delivery that commits after this one finds the fresh
 * `job_pr` row and closes the thread itself. The lock is taken only when a publication will be
 * recorded; a verdict that publishes nothing never contends.
 */
async function maybeRecordPublicationAndClose(
    tx: TransactionSql,
    ctx: JobStoreContext,
    verdict: CompleteVerdict
): Promise<void> {
    const { rootJobId, jobRepo, publication } = verdict;
    if (!(publication && ctx.prs && publication.repo === jobRepo)) return;
    if (await ignoresPublication(tx, ctx.orgId, rootJobId)) return;
    await waitAdvisoryXactLock(tx, prLockKey(ctx.orgId, publication.repo, publication.prNumber));
    await maybeRecordPublication(tx, ctx.prs, verdict);
    await linkPublishedPrInTx(tx, ctx.orgId, { rootJobId, repo: publication.repo, prNumber: publication.prNumber });
    await applyMergeClosureIfMerged(tx, ctx, publication, rootJobId);
}

export interface WorkflowTransitionRoot {
    mode: JobMode;
    workflow_id: string | null;
    workflow_name: string | null;
    workflow_snapshot: WorkflowDefinition | null;
    workflow_params: ParamValues | null;
    command: string;
    created_by: string | null;
    repo: string | null;
}

/**
 * complete()'s workflow half, when this thread walks a graph — decided HERE, in the verdict's
 * transaction (docs/workflows.md): the driver reports one verdict and the board inserts the next
 * row, or rests the thread. A workflow-less thread has no snapshot on its root and skips all of
 * this: its completes behave byte-identically to before 027.
 */
export interface WorkflowTransitionInput {
    orgId: string;
    rootJobId: string;
    root: WorkflowTransitionRoot;
    completedId: string;
    status: JobOutcome;
    output: string | null;
    /** The verdict's failure kind — a `blocked` run rests the thread before any edge. */
    failureKind: FailureKind | null;
    prs: JobStorePrs | undefined;
}

/**
 * The completed row's stored state and the halted node the transition evaluates FROM — extracted
 * so the walk below reads as the decision it is. The completed row's `gates` and `output` here
 * are THIS run's (the verdict UPDATE landed them moments ago): what the edge rules evaluate
 * against (markers read the tail). The halted node is the
 * completed row's own node, or (an off-graph user follow-up completing) the thread's newest
 * carried node, mirroring workflow-engine.ts's own private `haltedNode` exactly (its own module
 * comment: "the current node is the completed row's own workflow_node — or, for an off-graph row,
 * the halted node"). Recomputed here rather than exported, since only this settle call and the
 * no-publication guard need it outside the engine itself.
 */
function transitionContextOf(
    threadRows: {
        id: string;
        workflow_node: string | null;
        gates: GateReport[] | null;
        repo: string | null;
        executor: string | null;
        executor_scope: string | null;
        agent_model: string | null;
    }[],
    verdict: Pick<WorkflowTransitionInput, 'completedId' | 'status' | 'output' | 'failureKind'>
): { completed: (typeof threadRows)[number] | undefined; completedRun: CompletedRun; halted: string | null } {
    const { completedId, status, output, failureKind } = verdict;
    const completed = threadRows.find((row) => row.id === completedId);
    const completedRun: CompletedRun = {
        id: completedId,
        node: completed?.workflow_node ?? null,
        status,
        output,
        gates: completed?.gates ?? null,
        failureKind,
    };
    const halted =
        completedRun.node ??
        threadRows
            .slice()
            .reverse()
            .find((row) => row.id !== completedId && row.workflow_node !== null)?.workflow_node ??
        null;
    return { completed, completedRun, halted };
}

/** The completed run's chosen model, for its successor; none when the run is not in the thread read. */
const chosenModelOf = (row: { agent_model: string | null } | undefined) => ({ agentModel: row?.agent_model ?? null });

export async function runWorkflowTransition(tx: TransactionSql, input: WorkflowTransitionInput): Promise<void> {
    const { orgId, rootJobId, root, completedId, prs } = input;
    // An objective-mode thread (051) has no graph: its verdict is the whole story. A red gate was
    // already repaired inside the run (finish passes), so nothing is queued after it.
    if (root.mode !== WORKFLOW_MODE || !root.workflow_snapshot) return;
    // The same per-root advisory lock the claim takes: a transition insert must not interleave
    // with a claim's select-lock-claim of this thread, or two rows of one thread could end up
    // claimed against the one-worktree guarantee.
    await waitAdvisoryXactLock(tx, rootJobId);

    // A merge-closed thread walks no further: no successor insert, no re-park into a
    // durable wait — the PR it would wait on can never reopen. Decided on a marker read UNDER the
    // lock, never on a pre-read: a merge delivery committing while this verdict waited on the
    // lock must rest this transition too, and a pre-lock read would have answered stale. The
    // wait cancellation the closure ran is what makes resting safe (settleBlockWaits would
    // no-op, and is skipped), and any continuation woken before the closure commits is settled
    // at claim by the existing cancellation fence. A MANUAL done keeps its documented
    // mid-flight behavior — successors still insert — because the marker, not done_at, is the
    // discriminator.
    if (await mergeClosureMarkerSet(tx, orgId, rootJobId)) return;
    // An archived thread walks no further either, nor a run a stop above covers (`threadRests`).
    if (await threadRests(tx, { orgId, rootJobId, completedId })) return;

    // The whole thread, oldest first — the audit trail the decision derives from: loop counts
    // are row counts per node (dead rows included), the halted node is the newest carried node,
    // the primary session is the first resume run's, and the placeholder tails are prior rows'
    // stored outputs.
    const threadRows = await tx<
        {
            id: string;
            workflow_node: string | null;
            status: string;
            output: string | null;
            gates: GateReport[] | null;
            session_id: string | null;
            repo: string | null;
            executor: string | null;
            executor_scope: string | null;
            agent_model: string | null;
        }[]
    >`
        select id, workflow_node, status, output, gates, session_id, repo, executor, executor_scope, agent_model
        from job
        where org_id = ${orgId} and root_job_id = ${rootJobId}
        order by created_at, id
    `;
    const engineRows = threadRows.map((row) => ({
        id: row.id,
        node: row.workflow_node,
        status: row.status,
        output: row.output,
        gates: row.gates,
        sessionId: row.session_id,
    }));
    const { completed, completedRun, halted } = transitionContextOf(threadRows, input);

    let transition = nextTransition({
        snapshot: root.workflow_snapshot,
        // The launch values frozen on the root (030): `{{param.*}}` resolves from them on every
        // row of the thread, and `{{command}}` from the root's own command — for a workflow
        // thread, the interpolated entry prompt.
        params: root.workflow_params ?? {},
        command: root.command,
        rows: engineRows,
        completed: completedRun,
    });

    // A transition entering a block's own helper-driven node from outside that block's scope (a
    // fresh entry, never its internal round-trip) with no recorded publication rests instead of
    // inserting: every declared helper plan is handed `{publication}` generically
    // (`resolveClaimHelperPlans`), and a null publication is nothing the helper can act on — the
    // same "never falls back to a runnable insert" doctrine `enterRuntimeBoundary` already applies
    // to a durable wait boundary, extended here to every block entry.
    if (entersBlockHelperNode(halted, transition) && (!prs || (await prs.publicationOf(rootJobId, tx)) === null)) {
        transition = { action: 'rest', reason: 'no_publication' };
    }

    if (halted !== null) {
        await settleBlockWaits(tx, prs, { rootJobId, snapshot: root.workflow_snapshot, from: halted, transition });
    }

    if (transition.action !== 'insert') {
        // `rest` lands nothing: an exhausted loop, an unmatched verdict or marker absence leaves
        // the thread where the run ended — visible and follow-up-able, never silently continued
        // (docs/workflows.md).
        return;
    }
    // A resume node carries the thread's PRIMARY session from insert (design.md Decision 3); a
    // fresh node carries none and mints its own at claim. The row is an ordinary queued job: the
    // driver claims it through the existing lease/fence machinery, `max_attempts` governing it
    // individually.
    const session = transition.session === 'resume' ? primarySessionId(root.workflow_snapshot, engineRows) : null;
    const successor = {
        orgId,
        command: transition.command,
        createdBy: root.created_by,
        repo: completed?.repo ?? root.repo,
        executor: completed?.executor ?? null,
        executorScope: (completed?.executor_scope ?? USER_SCOPE) as ExecutorScope,
        // The agent default frozen on the thread rides with the label, never re-resolved.
        ...chosenModelOf(completed),
        parentJobId: completedId,
        sessionId: session,
        rootJobId,
        workflowId: root.workflow_id,
        workflowName: root.workflow_name,
        workflowNode: transition.node.name,
    };
    if (transition.node.runtime !== undefined) {
        // A durable wait boundary: this park replaces the ordinary insert below
        // entirely — the caller (enterRuntimeBoundary) rests the thread instead when the runtime
        // is unrecognized, no PR store is configured, or the thread has not published yet, never
        // falling back to an immediately runnable row.
        await enterRuntimeBoundary(tx, prs, transition.node, successor);
        return;
    }
    await insertWorkflowSuccessor(tx, successor);
}

/** The worker-report slice of the store: lease heartbeat, the run's reports, and the verdict. */
export function workerMethods(ctx: JobStoreContext): JobWorkerStore {
    return {
        async heartbeat(id, leaseToken, leaseSeconds) {
            return heartbeatJob(ctx, id, leaseToken, leaseSeconds);
        },

        async requireConnection(id, leaseToken, provider, target) {
            return requireConnectionRow(ctx.sql, { orgId: ctx.orgId, id, leaseToken, provider, target });
        },

        async session(id, leaseToken, sessionId, evidence) {
            return sessionReport(ctx, id, leaseToken, { ...evidence, sessionId });
        },

        async progress(id, leaseToken, output, runtime: RuntimeVitals | null = null) {
            return progressReport(ctx, id, leaseToken, { output, runtime });
        },

        async gates(id, leaseToken, results) {
            return gatesReport(ctx, id, leaseToken, results);
        },

        async complete(id, leaseToken, result) {
            return completeJob(ctx, id, leaseToken, result);
        },
    };
}
