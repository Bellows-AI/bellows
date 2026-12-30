/**
 * The worker's claim: picking the next candidate under the lease rules, resolving what the claim
 * carries (executor config and env, gates, the publish flag), and the terminal reclaim's own
 * claim/ack pair. See docs/jobs.md for the lease protocol and docs/workflows.md for the publish flag.
 */

import { type AgentAccess, OBJECTIVE_MODE, type JobMode } from '@factory-ai/core/contract';
import { type ClaimConnections, claimConnectionsInTx, heldByProvider, rowHeld } from './job-store-connections.js';
import type { Fragment, TransactionSql } from 'postgres';
import type { BellowsConfig } from '../../workspace/bellows.js';
import type { ServiceSpec } from '../../workspace/bellows-services.js';
import type { EvidencePolicy, ReviewEvidence } from '../evidence-policy.js';
import { LEASE_EXPIRED_REASON } from './job-store-run-control.js';
import { interruptionsSpent, retirementCause, type SpentRule, spentRule } from './job-store-interruption-budget.js';
import { resolveClaimSkills } from './job-store-claim-skills.js';
import {
    admitInTx,
    askerWork,
    awaitingTakeover,
    behindAsker,
    type ClaimOptions,
    fullScope,
    offeredWork,
    orgAdmission,
    repoRoom,
    takeAskerSlot,
} from './job-store-admission.js';
import { type ResolvedClaimExecutor, recordClaimedExecutor } from './job-store-claim-executor.js';
import { announceReadOnlyClaim, claimedExecutorOf, offeredAccess } from './job-store-read-only.js';
import { readReviewEvidence } from './job-store-evidence.js';
import { stopReviewsOf, threadBaseBranchFragment, workspacePathFor } from './job-store-rows.js';
import { commitStagedConclusions } from './job-store-conclusions.js';
import { stagedUnderLease } from './job-store-staged.js';
import { secondsSince } from '../../timing.js';
import { inBoardSpan } from '../../board-span.js';
import { startAcquire } from './job-store-claim-probe.js';
import { settleIfMergeClosed } from './job-store-merge.js';
import { recordExecution } from './job-store-provenance.js';
import type { Claim, ClaimHelperPlan } from './job-store-claim-types.js';
import type { CreateJobStoreDeps, JobStoreContext, JobStorePrs } from './job-store-context.js';
import type { JobStore } from './job-store-types.js';
import type { ReviewerSpec } from './job-store-reviews.js';
import { type ClaimCandidateRow, rootRowClaimFields, withClaimAttachments } from './job-store-claim-row.js';
import type { ClaimWorkflowRow } from './job-store-claim-row.js';
import { settleFencedRun } from './job-store-claim-fence.js';
import { lockCandidate } from './job-store-claim-lock.js';
import { claimCommandAndReports } from '../follow-up-recap.js';
import { claimPromptInput, resolveMasterPrompt, resolveTurnContext } from '../master-prompt.js';
import { activeOrgOf } from '../org-status.js';
import { isCancelledContinuation, sweepRuntimeWakes } from '../workflows/workflow-blocks/runtime.js';
import {
    type WorkflowDefinition,
    isAgentlessNode,
    isPublishNode,
    nodeOf,
    nodeSkipsGates,
} from '../workflows/workflow-schema.js';
import { logger } from '../../log.js';

/** The worker claim of the next queued job. */
export interface JobClaimStore {
    /** The oldest claimable job, or null when there is none. Never blocks on a live lease. */
    claim(worker: string, leaseSeconds: number, options?: ClaimOptions): Promise<Claim | null>;
}

/** An expired running row of the org that `rule` selects: what a claim sweep settles. */
const dueRows = (ctx: JobStoreContext, tx: TransactionSql, rule: Fragment): Fragment =>
    tx`(org_id = ${ctx.orgId} and status = 'running' and lease_expires_at <= now() and ${rule})`;

/**
 * The rows `due` selects, locked first: a stage holding one is skipped, never waited
 * on, so the sweep's own statement — a fresh read under the locks — sees every conclusion staged
 * before it, and a single UPDATE's re-check never decides on a snapshot older than the stage.
 */
async function lockedCandidates(tx: TransactionSql, due: Fragment): Promise<string[]> {
    const rows = await tx<{ id: string }[]>`select id from job where ${due} for update skip locked`;
    return rows.map((row) => row.id);
}

/** A row the retirement ended dead: its thread, and the rule it ran out of (null: neither rule named). */
type RetiredRow = { root_job_id: string; rule: SpentRule | null };

/**
 * Retire what has burned its attempts, before looking for work. Without this a command that kills
 * its worker is reclaimed every time its lease expires, forever. An expired lease is first an
 * interruption the claim records, so only a row whose interruption budget is spent
 * too retires; its session stays, for the follow-up that continues it. The dead attempt's segment banks
 * here: the row ran for real before its worker went quiet, and the retirement must not erase it. A
 * stamped row never reaches this sweep — the settle in `claimJob` has already landed it `stopped`,
 * which is the verdict a stop is: dead is for attempts that failed on their own.
 */
async function retireExhaustedAttempts(ctx: JobStoreContext, tx: TransactionSql): Promise<RetiredRow[]> {
    const { orgId, wallTick } = ctx;
    const due = dueRows(ctx, tx, claimRules(ctx).exhausted);
    const ids = await lockedCandidates(tx, due);
    if (ids.length === 0) return [];
    const retired = await tx<(RetiredRow & { id: string })[]>`
        update job set status = 'dead', finished_at = now(), lease_token = null,
                       wall_clock_ms = ${wallTick}
        where id = any(${ids}::uuid[]) and ${due}
          and not ${stagedUnderLease(tx, 'job')}
        returning id, root_job_id, ${spentRule(tx)} as rule
    `;
    // Which rule ended each row: a poison job and a platform thrashing one read the same on the row.
    for (const r of retired) logger('jobs').warn({ jobId: r.id, rule: r.rule ?? 'interruption bound' }, 'retired dead');
    // A retired caller's separate reviews have no one left to read them.
    await stopReviewsOf(
        tx,
        { orgId, wallTick, stoppedBy: null },
        retired.map((r) => r.id)
    );
    // The caller counts each retirement and settles each merge-marked thread after this commit.
    return retired;
}

/**
 * How long a claim reserves its candidate while it prepares it: above the plan read's
 * worst case — two GitHub requests of up to 20 s each, each behind an installation-token mint of up
 * to 5 s (`server/src/github/app-client.ts`, `app-token.ts`). Only an optimization: the acquisition
 * re-checks everything, so a preparation that outlives it is dropped, never trusted.
 */
export const CLAIM_PREPARE_SECONDS = 60;

/** The candidate a claim reserved, as the preparation outside every lock needs it. */
interface ReservedCandidate {
    id: string;
    root_job_id: string;
    claim_seq: string;
    /** The thread root's `execution_user_id`: the identity every row of the thread runs as. */
    run_as: string | null;
    repo: string | null;
    workflow_node: string | null;
    base_branch: string | null;
    /** The deferral the reservation overwrote, restored when a budget refuses the candidate. */
    prior_deferral: Date | null;
    access: AgentAccess;
}

/** The answer an acquisition that lost its candidate gives: move to the next one. */
const NEXT_CANDIDATE = Symbol('next candidate');

/** The answer an acquisition a full budget refused gives: the candidate keeps its place, skipped this poll. */
const REFUSED = Symbol('refused by a budget');

/**
 * The claimability rules, rendered for the reservation and the acquisition alike.
 *
 * `sameThreadRunning` is the thread exclusion: `id` and `root` are the candidate row's id and
 * root_job_id, correlated expressions in the reservation, bound parameters in the acquisition. A row
 * whose thread already has another row running waits. The per-task worktree is keyed by
 * the thread root, so two claimed rows of one thread would run two runners and two sync jobs into the
 * same tree. The blocker is status = 'running' and nothing else: an expired lease is still a run the
 * board believes in until the claim reclaims it (the same-row reclaim, o.id <> <candidate>, is the
 * heartbeat-409 path and stays). Every member of the thread carries the same root_job_id (022), so
 * the exclusion is one indexed lookup, not a walk — and it is symmetric and terminal rows block nothing.
 *
 * `recovering` is a `running` row whose lease expired: an attempt the infrastructure lost — its
 * driver went silent. While the budgets last, the claim that takes it over records that loss as the
 * superseded attempt's interruption and spends no attempt, so an expiry at the last allowed attempt
 * stays recoverable; once they are spent it records the loss as unrefunded and spends one. An expiry
 * counts toward the node-loss bound, never the poison budget (`job-store-interruption-budget.ts`). Unqualified on purpose: the reservation's only table
 * is the candidate, and the acquisition's SET reads the pre-update row.
 *
 * `exhausted` — attempts and interruption budget both spent — is what the dead retirement retires
 * and what the claim reports as `lastAttempt`: one definition, so the two never drift apart.
 *
 * `baseBranch` is the branch the thread's root was created with: every retry and follow-up
 * bases on the same branch with no column to copy. None means the remote default.
 *
 * `ownSession` is whether the row's session was minted by one of its own attempts,
 * read in the acquisition's RETURNING off the post-update row. Every inherited session is copied
 * from an earlier row of the thread — a follow-up's from its parent or the workflow's primary
 * session (`followUpInTx`), a resume node's from the primary session (`insertWorkflowSuccessor`,
 * a block-wait wake's round) — so a minted one is on no row created at or before this one: one
 * indexed lookup by root, like the exclusion.
 */
function claimRules({ sql, orgId }: JobStoreContext) {
    const spent = interruptionsSpent(sql);
    return {
        sameThreadRunning: (id: string | Fragment, root: string | Fragment) => sql`
            not exists (
                select 1 from job o
                where o.org_id = ${orgId}
                  and o.root_job_id = ${root}
                  and o.id <> ${id}
                  and o.status = 'running'
            )
        `,
        recovering: sql`(status = 'running' and not ${spent})`,
        exhausted: sql`(attempts >= max_attempts and ${spent})`,
        baseBranch: threadBaseBranchFragment(sql),
        ownSession: sql`(session_id is not null and not exists (
                            select 1 from job o
                            where o.org_id = job.org_id and o.root_job_id = job.root_job_id and o.id <> job.id
                              and o.created_at <= job.created_at and o.session_id = job.session_id))`,
    };
}

/**
 * Reserves the next candidate, in one autocommit statement so no lock outlives it: the oldest
 * claimable row nobody reserved. A row whose earlier preparation failed or was abandoned — its
 * `claim_deferred_until` still set — queues as of that window's end: behind every row queued before
 * then, which lets healthy work past a poison candidate however long the driver sleeps between
 * polls (`DRIVER_POLL_MS`), and ahead of every row queued after, so one failure never demotes it
 * for good.
 *
 * A row awaiting its takeover — a lost attempt, or one a draining driver handed over while its runner
 * group waits for a new holder — comes first: its takeover window is bounded.
 * Under the admission budgets new work is offered only while the global and org budgets have room
 * and only from a repo with room; a takeover of a running row needs no slot and is always offered.
 * `refused` are this poll's candidates a budget already refused.
 */
async function reserveCandidate(
    ctx: JobStoreContext,
    refused: readonly string[],
    { refusal, takeoverOnly, readOnlyRuns, subtasks, askers }: ClaimGate
): Promise<ReservedCandidate | null> {
    const { sql, orgId, admission, deploymentMode } = ctx;
    const { sameThreadRunning, recovering, baseBranch } = claimRules(ctx);
    // A full driver's poll reads no budget: a subtask on its asker's slot is counted by none.
    const full = askers === null ? await fullScope(sql, admission, orgId) : null;
    if (full === 'global') refusal.global = true;
    // A takeover-only claim has no room for new work whatever the budgets say: only rows already holding a slot.
    const room = full === null && !takeoverOnly;
    const [reserved] = await sql<ReservedCandidate[]>`
        with picked as (
            select j.id, j.claim_deferred_until as prior_deferral from job j
            where j.org_id = ${orgId}
              and j.status in ('queued','running')
              -- A review is leased to its caller's claim in the request's own transaction (issue
              -- #774); the open queue never offers one.
              and j.review_of is null
              and j.lease_expires_at <= now()
              and (j.attempts < j.max_attempts or ${recovering})
              and (j.claim_deferred_until is null or j.claim_deferred_until <= now())
              and ${sameThreadRunning(sql`j.id`, sql`j.root_job_id`)}
              and not ${stagedUnderLease(sql, 'j')}
              and j.id <> all(${refused}::uuid[])
              -- A queued root whose thread waits on an integration is not offered: it has not
              -- started, so no attempt is spent on it. A running row (a takeover) is never blocked.
              and not (j.status = 'queued' and exists (
                  select 1 from job_integration_requirement q
                  where q.org_id = j.org_id and q.root_job_id = j.root_job_id and q.satisfied_at is null
              )) and not ${heldByProvider(ctx, sql, 'j')} -- a provider that cannot run holds a queued task: unreserved, attempts unchanged
              -- Only an active org's rows (cloud; a missing org row is not active), a takeover included: a suspended
              -- org's attempts are handed back resumably (the heartbeat's release) and wait for its reactivation.
              and ${activeOrgOf(sql, deploymentMode, 'j')}
              and ${offeredAccess(sql, 'j', { readOnlyRuns, subtasks })}
              and ${offeredWork(sql, askers, sql`(${room}::boolean and ${repoRoom(sql, admission)})`)}
            order by ${awaitingTakeover(sql, 'j')} desc, ${behindAsker(sql, 'j')}, coalesce(j.claim_deferred_until, j.created_at), j.created_at, j.id
            limit 1
            -- Below the limit in the plan, so a row another claimer is reserving is skipped
            -- rather than counted and then discarded.
            for update skip locked
        )
        update job set claim_deferred_until = now() + make_interval(secs => ${CLAIM_PREPARE_SECONDS}::int)
        from picked
        where job.org_id = ${orgId} and job.id = picked.id
        returning job.id, job.root_job_id, job.claim_seq, job.repo, job.workflow_node,
                  (select r.execution_user_id from job r where r.org_id = job.org_id and r.id = job.root_job_id) as run_as,
                  (select r.access from job r where r.org_id = job.org_id and r.id = job.root_job_id) as access,
                  ${baseBranch} as base_branch, picked.prior_deferral
    `;
    return reserved ?? null;
}

/**
 * The claim's slow half, outside every transaction: the plan read through the GitHub API. A
 * cancelled continuation never reads the plan, which the acquisition settles — so an outage of the plan source never holds up the
 * cancellation fence. A read that throws propagates, and the reservation stays as the candidate's
 * backoff.
 */
async function prepareCandidate(ctx: JobStoreContext, reserved: ReservedCandidate): Promise<ResolvedClaimGates> {
    const { sql, orgId, planReader } = ctx;
    // A read-only run has no gates, services, policy or reviewers: nothing of the plan reaches it.
    const skip =
        reserved.access !== 'write' ||
        (reserved.workflow_node !== null && (await isCancelledContinuation(sql, orgId, reserved.id)));
    return resolveClaimGates(skip ? undefined : planReader, { orgId, rootJobId: reserved.root_job_id }, reserved);
}

/** What this claim may take, and where it reports a global refusal. */
type ClaimGate = Required<Omit<ClaimOptions, 'askers'>> & { askers: readonly string[] | null };

/**
 * New work takes a slot in every budget; a takeover keeps the slots its row holds, and its `asker_slot`. A queued
 * subtask first tries its asker's slot (212): taken, it counts in no budget. Otherwise a queued row is an ordinary run,
 * REFUSED when the claim is takeover-only (the row changed under its reservation), when a full driver's poll takes no
 * ordinary work, or when a budget is full.
 */
async function slotsFor(
    tx: TransactionSql,
    ctx: JobStoreContext,
    reserved: ReservedCandidate,
    step: { status: string; gate: ClaimGate; probe: ReturnType<typeof startAcquire> }
): Promise<{ slots: Fragment; askerSlot: Fragment } | typeof REFUSED> {
    // Wrapped: a bare fragment is a thenable, and returning it from an async function would run it as a query.
    const { sql, orgId, admission } = ctx;
    const { status, gate, probe } = step;
    if (status !== 'queued') {
        return {
            slots: sql`admission_slot_global, admission_slot_org, admission_slot_repo`,
            askerSlot: sql`asker_slot`,
        };
    }
    // A refusal gives the reservation's deferral back under this row lock, so the next poll can claim the row at once.
    const restoreDeferral = () =>
        tx`update job set claim_deferred_until = ${reserved.prior_deferral}
           where org_id = ${orgId} and id = ${reserved.id}`;
    if (await takeAskerSlot(tx, orgId, reserved.id)) {
        return { slots: sql`null::int, null::int, null::int`, askerSlot: sql`true` };
    }
    if (gate.takeoverOnly || gate.askers !== null) {
        await restoreDeferral();
        return REFUSED;
    }
    const admitted = await admitInTx(tx, admission, orgId, reserved.repo);
    if (!('full' in admitted)) {
        return {
            slots: sql`${admitted.global}::int, ${admitted.org}::int, ${admitted.repo}::int`,
            askerSlot: sql`false`,
        };
    }
    if (admitted.full === 'global') gate.refusal.global = true;
    await restoreDeferral();
    probe.refused(admitted.full);
    return REFUSED;
}

/**
 * The claim's short half: one transaction that takes the candidate's row lock, then TRIES its thread
 * root's advisory lock — and claims the row only if nothing moved since the reservation: the whole
 * claimability predicate re-asserted under the locks, and `claim_seq` unchanged, so a claim that
 * committed while this one prepared (its reservation lapsed, say) is never overwritten with a stale
 * plan read. The lease starts at this acquisition (`clock_timestamp()`), after any row lock wait,
 * never at a transaction's start.
 *
 * The root lock is the serialization point, and the claim never WAITS for it while it holds a row:
 * a thread-wide writer (retry, follow-up, remove, merge close, done) holds the root row, then takes it
 * and waits on a member row, so a claim that held that row and queued for the lock would be one half of a
 * deadlock. A non-root candidate also tries the root row (`skip locked`) first, for the same reason. A busy lock answers REFUSED with the reservation's deferral restored: this poll skips the
 * thread, the next one retries with its place kept, and other threads are claimed meanwhile. Claims
 * of one thread still fully serialize: the re-check sees every earlier claim committed, because the
 * lock is held to the end of this transaction.
 *
 * Deliberately not `for update` on the root ROW: that row is the one a running thread heartbeats and
 * completes against, and a claim parked on it would stall those writes for as long as its env
 * resolution takes. An advisory xact lock queues claims against each other and nothing else, and is
 * keyed per root so different threads never block each other.
 *
 * The rest of the claim — env and executor resolution, the workflow snapshot, the evidence stamp —
 * resolves on this transaction, so a throw rolls the half-claim back: the row is never `running`
 * with a lease nobody holds. The reservation outlives the rollback as the candidate's backoff.
 */
async function acquireCandidate(
    ctx: JobStoreContext,
    lease: { worker: string; leaseSeconds: number } & ClaimGate,
    reserved: ReservedCandidate,
    gates: ResolvedClaimGates
): Promise<Claim | typeof NEXT_CANDIDATE | typeof REFUSED> {
    const { sql, orgId } = ctx;
    const { sameThreadRunning, recovering, exhausted, baseBranch, ownSession } = claimRules(ctx);
    const expiry = sql.json({ reason: LEASE_EXPIRED_REASON, at: new Date().toISOString(), leaseExpired: true });
    const rootJobId = reserved.root_job_id;
    const probe = startAcquire(ctx.metrics);
    const acquireInTx = async (tx: TransactionSql) => {
        const locked = await inBoardSpan('claim.lock_wait', () => lockCandidate(tx, orgId, reserved));
        if (locked === 'gone') return NEXT_CANDIDATE;
        if (locked === 'busy') return REFUSED;
        probe.locked();
        // A row held back — its org suspended or refused meanwhile (a takeover too), or a queued row's required
        // integration with no live binding — is not a claim: checked under the locks and before any admission slot is
        // taken, restoring the reservation's deferral.
        if (await rowHeld(tx, ctx, { id: reserved.id, status: locked.status, rootJobId })) {
            await tx`update job set claim_deferred_until = ${reserved.prior_deferral}
                     where org_id = ${orgId} and id = ${reserved.id}`;
            return NEXT_CANDIDATE;
        }
        const admission = await slotsFor(tx, ctx, reserved, { status: locked.status, gate: lease, probe });
        if (admission === REFUSED) return REFUSED;
        const { slots, askerSlot } = admission;

        await announceReadOnlyClaim(tx, reserved, lease.subtasks);
        const rows = await tx<
            (ClaimCandidateRow & {
                executor_scope: string | null;
                queue_age: number;
                takeover_refunded: boolean | null;
            })[]
        >`
            update job set
                status           = 'running',
                claimed_by       = ${lease.worker},
                lease_token      = gen_random_uuid(),
                -- The lease this claim supersedes, one claim back (the SET reads the pre-update row): a runner
                -- still holding it is told to retry with the current pair, never refused for good. A claim of a
                -- queued row supersedes no running attempt.
                prior_lease_token = case when status = 'running' then lease_token else null end,
                -- Every lease the task gave up (160): this claim's superseded one joins the list, so any pair the
                -- task held stays a retry until it ends. A queued row's lease was appended by its hand-back.
                superseded_lease_tokens = case when lease_token is null then superseded_lease_tokens
                                               else superseded_lease_tokens || lease_token end,
                -- The telemetry export credential (144): never rotated, so an adopted runner keeps exporting
                -- under it; minted here only for a row from before the column that holds none.
                ingest_token     = coalesce(ingest_token, gen_random_uuid()),
                -- A lost attempt is recorded, refunded while the budgets last and marked unrefunded once they
                -- are spent: the interruption names the claim it supersedes, so an adoption of that claim's
                -- runner is the same disruption.
                attempts         = attempts + case when ${recovering} then 0 else 1 end,
                interruptions    = case when status = 'running'
                    then interruptions || jsonb_build_array(
                        ${expiry}::jsonb || jsonb_build_object('claimSeq', claim_seq, 'refunded', ${recovering})
                    )
                    else interruptions
                end,
                -- Never refunded (057): what orders this claim after every earlier one.
                claim_seq        = claim_seq + 1,
                -- Unconditional, not coalesce(started_at, now()): this must describe the
                -- attempt that is about to run, or every duration is measured from attempt 1.
                started_at       = now(),
                -- The attempt this claim supersedes banked its segment in the same
                -- statement (the SET reads the pre-update row): a run that crashed after
                -- forty minutes and was retried keeps its forty minutes. A row that never
                -- started (the first claim of a queued one) banks nothing — its clock
                -- stays null, because null means "never ran" and zero would claim a
                -- measurement that was never made.
                wall_clock_ms    = case when started_at is null then wall_clock_ms else ${ctx.wallTick} end,
                -- The session a lost attempt reported is the one its takeover resumes (issue
                -- #822), and a handed-over (queued) row resumes its own. A reclaim that spends an
                -- attempt starts a new conversation: the session may be what kills the run.
                session_id       = case when status = 'running' and not ${recovering} then null else session_id end,
                -- The previous attempt's vitals are not this attempt's, and a new container
                -- starts unsampled: the started_at reset, one row down.
                runtime          = null,
                -- Likewise the gate report: an attempt that never reports gates must not leave
                -- the previous attempt's red report for the workflow engine to read.
                gates            = null,
                claim_deferred_until = null,
                (admission_slot_global, admission_slot_org, admission_slot_repo) = row(${slots}),
                -- The asker's slot (212): taken above for a queued subtask, kept by a takeover.
                asker_slot       = ${askerSlot},
                lease_expires_at = clock_timestamp() + make_interval(secs => ${lease.leaseSeconds}::int)
            where org_id = ${orgId} and id = ${reserved.id}
              and claim_seq = ${reserved.claim_seq}
              and status in ('queued','running')
              and review_of is null
              and lease_expires_at <= now()
              and (attempts < max_attempts or ${recovering})
              and ${sameThreadRunning(reserved.id, rootJobId)}
              and not ${stagedUnderLease(tx, 'job')}
              and ${offeredAccess(tx, 'job', lease)}
            -- parent_job_id and command_delivered_at are not written above, so RETURNING reads
            -- their pre-update values: delivered-so-far is exactly "this row was suspended at
            -- least once with its command in the transcript". A fresh or crashed follow-up has
            -- never been parked, so its command still has to go out; a suspended one settles
            -- stopped, and is never claimed again.
            returning id, command, attempts, max_attempts, claim_seq, lease_token, ingest_token, lease_expires_at,
                      (select r.execution_user_id from job r where r.org_id = job.org_id and r.id = job.root_job_id) as run_as,
                      session_id, repo, parent_job_id, executor, executor_scope, agent_model, workflow_node, workflow_name, mode,
                      -- The post-update row: whether this attempt's loss would retire the job.
                      ${exhausted} as last_attempt,
                      extract(epoch from clock_timestamp() - ${locked.queued_since}::timestamptz)::float8 as queue_age,
                      -- Continues the superseded attempt in its session: the newest interruption names
                      -- the pre-update claim_seq — a takeover's, recorded above, or a handover's.
                      (session_id is not null
                       and coalesce((interruptions -> -1 ->> 'claimSeq')::bigint = claim_seq - 1, false))
                          as resumes_interrupted,
                      ${ownSession} as own_session,
                      (parent_job_id is not null and command_delivered_at is null) as follow_up,
                      (select r.command from job r
                       where r.org_id = job.org_id and r.id = job.root_job_id) as root_command,
                      (select r.skills from job r
                       where r.org_id = job.org_id and r.id = job.root_job_id) as skills,
                      skill_pin, skill_hidden,
                      (select coalesce(array_agg(distinct b.provider), '{}'::text[])
                       from job_connection_binding b
                       join connector_connection c on c.org_id = b.org_id and c.id = b.connection_id
                       where b.org_id = job.org_id and b.root_job_id = job.root_job_id and c.status = 'active')
                          as live_providers,
                      ${baseBranch} as base_branch,
                      (select r.gate_fix_rounds from job r where r.org_id = job.org_id and r.id = job.root_job_id) as finish_rounds,
                      (select r.replay_start_revision from job r where r.org_id = job.org_id and r.id = job.root_job_id) as replay_start_revision,
                      (select r.start_revision from job r where r.org_id = job.org_id and r.id = job.root_job_id) as start_revision,
                      (select r.access from job r where r.org_id = job.org_id and r.id = job.root_job_id) as access,
                      -- Whether another task asked for the run's request (205): the turn context says how to hand an answer over.
                      (select q.request_parent_root_job_id is not null from job q where q.org_id = job.org_id and q.id = coalesce(job.request_job_id, job.id)) as asked_by_task,
                      case when asker_slot then asked_by_job_id end as asker_slot_of,
                      (select r.source_root_job_id from job r where r.org_id = job.org_id and r.id = job.root_job_id) as source_root_job_id,
                      (select r.source_identity from job r where r.org_id = job.org_id and r.id = job.root_job_id) as source_identity,
                      (select s.repo from job s where s.org_id = job.org_id and s.id =
                          (select r.source_root_job_id from job r where r.org_id = job.org_id and r.id = job.root_job_id)) as source_repo,
                      exists (select 1 from job s where s.org_id = job.org_id and s.id =
                          (select r.source_root_job_id from job r where r.org_id = job.org_id and r.id = job.root_job_id)) as source_found,
                      (interruptions -> -1 ->> 'refunded')::boolean as takeover_refunded, ${locked.status === 'running'} as takeover
        `;
        const row = rows[0];
        // Moved while this claim prepared — claimed, stopped, its lease renewed, its thread busy: the
        // next candidate, and the reservation's deferral goes back, so a holder that renewed and then
        // crashes is recoverable at once.
        if (!row) {
            await tx`update job set claim_deferred_until = ${reserved.prior_deferral}
                     where org_id = ${orgId} and id = ${reserved.id}`;
            return NEXT_CANDIDATE;
        }
        probe.aged(locked.status === 'queued' ? 'new' : 'takeover', row.queue_age, row.takeover_refunded);
        if (await settleFencedRun(ctx, tx, row, rootJobId)) return NEXT_CANDIDATE;
        await recordExecution(tx, orgId, row.id);
        const connections = await claimConnectionsInTx(tx, { orgId, rootJobId }, row, locked.status === 'running');
        return withClaimAttachments(tx, orgId, await assembleClaim(ctx, tx, row, { rootJobId, gates, connections }));
    };
    const result = await inBoardSpan('claim.acquire', () => sql.begin(acquireInTx));
    // Only a transaction that resolved reports: a throw above rolled back and observed nothing.
    probe.done(result !== NEXT_CANDIDATE && result !== REFUSED);
    return result;
}

/**
 * `claim()`'s reserve-prepare-acquire loop, one candidate at a time. Returns the assembled claim,
 * or null when nothing is claimable. A candidate that moved between its reservation and its
 * acquisition falls through to the next round, exactly as a single statement skipped a row that was
 * not claimable; a preparation that throws ends the poll with the candidate deferred. A candidate a
 * budget refused is skipped for the rest of the poll, its place in the queue kept.
 */
async function claimNextCandidate(
    ctx: JobStoreContext,
    worker: string,
    leaseSeconds: number,
    options: ClaimGate
): ReturnType<JobStore['claim']> {
    const refused: string[] = [];
    // The org budget is the plan's running limit where that is lower, read once for the poll.
    // A full driver's poll reads no plan: no budget binds a subtask on its asker's slot.
    const budgeted =
        options.askers === null
            ? { ...ctx, admission: await orgAdmission(ctx.sql, ctx.admission, ctx.orgId, ctx.planDefaults) }
            : ctx;
    for (;;) {
        const reserved = await reserveCandidate(budgeted, refused, options);
        if (!reserved) return null;
        const gates = await prepareCandidate(budgeted, reserved);
        const claim = await acquireCandidate(budgeted, { worker, leaseSeconds, ...options }, reserved, gates);
        if (claim === REFUSED) refused.push(reserved.id);
        else if (claim !== NEXT_CANDIDATE) return claim;
    }
}

/**
 * Resolves what the claimed row carries and builds the claim. Resolved here rather than in the
 * route, because the org is bound here and the author and repo label are in hand — and ON THE
 * TRANSACTION, so a claim holds one connection. A resolver failure propagates: the claim route's
 * guard answers 503, the driver retries the claim, and a job is never handed out with half an
 * environment. A Remote Control claim never sees claimEnv at all
 * (driver/src/claim.ts) — like every other claim env value, a claude-code row's config does not
 * reach a Remote Control runner, which gets only the baked settings.json and the mounted auth volume.
 * The plan was read before the locks (`prepareCandidate`); the workspace path is the acquired row's.
 */
async function assembleClaim(
    ctx: JobStoreContext,
    tx: TransactionSql,
    row: ClaimCandidateRow & {
        repo: string | null;
        base_branch: string | null;
        executor: string | null;
        executor_scope: string | null;
        workflow_node: string | null;
        workflow_name: string | null;
        mode: JobMode;
    },
    prepared: { rootJobId: string; gates: ResolvedClaimGates; connections: ClaimConnections }
): Promise<Omit<Claim, 'attachments' | 'gatewayToken'>> {
    const { orgId, githubApp, prs } = ctx;
    const { rootJobId, connections } = prepared;
    const executor = await recordClaimedExecutor(tx, orgId, row, await claimedExecutorOf(tx, ctx, row));
    const gates = { ...prepared.gates, claimPath: workspacePathFor(orgId, row.run_as) };
    const workflow = await resolveClaimWorkflow(tx, { orgId, rootJobId, prs }, row, gates);
    const evidence = await resolveClaimEvidence(tx, { orgId, rootJobId }, row, gates);
    const { command, lastGateReports } = await claimCommandAndReports(tx, orgId, rootJobId, row);
    // The thread root's selection checked against what this claim's env authorizes: names
    // only, so selecting a skill never adds to the env and the sentence never carries a value.
    const managed = [
        ...(row.access === 'write' ? row.live_providers : []),
        ...connections.dismissed,
        ...(githubApp ? ['github'] : []),
    ];
    const skillRefusal = resolveClaimSkills(row.skills, executor.claimEnv, {
        managed,
        repo: row.repo,
        pin: row.skill_pin,
    });
    const claim = buildClaimResult({ ...row, command }, rootJobId, {
        ...executor,
        ...gates,
        ...workflow,
        ...evidence,
        skillRefusal,
    });
    const outcomes = connections.outcomes.length > 0 ? { connectionOutcomes: connections.outcomes } : {};
    return { ...claim, lastGateReports, ...outcomes };
}

/** The settle passes a claim runs before it looks for a candidate, each committed on its own. */
async function sweepBeforeClaim(ctx: JobStoreContext): Promise<void> {
    const { sql, orgId, wallTick, prs } = ctx;
    // Outside every transaction below: the conversion takes pool connections of its own.
    await ctx.executorConfig?.ready?.();

    // An expired attempt that staged its conclusion is committed before anything else reads the
    // board: no stop settle, retirement, takeover or remote read may come first, and a
    // staged row is invisible to each of them until it is committed — a row that expires after this
    // pass waits for the next poll.
    await commitStagedConclusions(ctx);
    // The wake sweep, before looking for queued work: a parked block-wait round with
    // folded deliveries becomes exactly one queued continuation here, so claimNextCandidate below
    // can find it like any other row. Each candidate wakes in its own transaction, under that
    // thread's per-root advisory lock — never inside a claim transaction, whose failure must not
    // roll back a wake that already committed for an unrelated thread.
    await sweepRuntimeWakes({ sql, orgId, prs });
    /*
     * Settle the stops nobody could deliver, before looking for work.
     * A `running` row stamped `cancel_requested_at` whose lease has expired is a stop
     * whose worker died before its heartbeat could carry the kill order: re-claiming
     * it would burn an attempt and spawn a container for a command the member just
     * cancelled — and wipe the session the follow-up continues. The claim is the poll
     * that runs forever, so it is the settle point: the row lands `stopped` here,
     * finished_at stamped, the stamp and the lease cleared, the session kept for the
     * follow-up composer the member sees next. The attempt is handed back exactly as
     * the delivered stop's suspend hands one back — a stop is a park, not a failed
     * try — and the last segment banks with the same overcount the dead retirement
     * accepts, because the board cannot know when the run actually stopped.
     *
     * Committed on its own, deliberately OUTSIDE the claim (review of PR #153), its rows locked
     * before the statement decides on them (`lockedCandidates`):
     * the claim's preparation — the plan read, the env resolution — awaits calls that
     * throw, and a settle that rode with them would be lost to every failed poll: the
     * stamped zombie would stay `running` and the follow-up the member queued would keep
     * answering not_finished — the exact stuck state this settle exists to end.
     */
    const stampedStops = await sql.begin(async (tx) => {
        const due = dueRows(ctx, tx, tx`cancel_requested_at is not null`);
        const ids = await lockedCandidates(tx, due);
        if (ids.length === 0) return [] as { root_job_id: string }[];
        return tx<{ root_job_id: string }[]>`
            update job set
                status             = 'stopped',
                finished_at        = now(),
                wall_clock_ms      = ${wallTick},
                attempts           = greatest(attempts - 1, 0),
                lease_token        = null,
                lease_expires_at   = now(),
                cancel_requested_at = null
            where id = any(${ids}::uuid[]) and ${due}
              and not ${stagedUnderLease(tx, 'job')}
            returning root_job_id
        `;
    });
    for (const root of [...new Set(stampedStops.map((r) => r.root_job_id))].sort()) {
        // A merge-marked thread whose last moving member was this undelivered stop closes here
        // — the shared conditional settle the other settle points run. This
        // statement is autocommit by design (above), so the settle opens its own transaction.
        await settleIfMergeClosed(ctx, root);
    }
    // The dead retirement commits on its own for the same reason: a preparation that
    // keeps failing must not keep an exhausted row `running` across every poll.
    const retired = await sql.begin((tx) => retireExhaustedAttempts(ctx, tx));
    for (const r of retired) ctx.metrics?.settled('dead', retirementCause(r.rule));
    // A merge-marked thread whose last moving member just retired is closed by it, per root in its own
    // transaction after the commit: the sweep holds retired rows of SEVERAL threads, and locking another root's row
    // while holding them would invert against an ascending multi-root holder (the merge webhook, a disconnect). A
    // crash between the commit and a settle leaves the marked, all-terminal thread without its done stamp or
    // reclaim, the same exposure the stamped stops above already accept: the task is not lost, only its tree is left
    // unreclaimed.
    for (const root of [...new Set(retired.map((r) => r.root_job_id))].sort()) await settleIfMergeClosed(ctx, root);
}

export async function claimJob(
    ctx: JobStoreContext,
    worker: string,
    leaseSeconds: number,
    options: ClaimOptions = {}
): ReturnType<JobStore['claim']> {
    const askers = options.askers ?? null;
    // A full driver's poll is one statement while its askers have no subtask waiting or expired; the sweep runs only for an
    // expired one, which only the sweep commits or retires (a verdict that never arrived must not hold the asker's slot).
    const work = askers === null ? null : await askerWork(ctx.sql, ctx.orgId, askers);
    if (work !== null && !work.expired && !work.queued) return null;
    if (work === null || work.expired) {
        const sweepStart = performance.now();
        await inBoardSpan('claim.sweep', () => sweepBeforeClaim(ctx));
        ctx.metrics?.sweep(secondsSince(sweepStart));
    }

    /*
     * Reserve, prepare, acquire. The plan read — the claim's one remote call, tens of
     * seconds at worst — runs between two short steps and holds no lock: a stop, a heartbeat, a
     * remove or a verdict on the candidate's thread never waits on GitHub. The reservation keeps
     * other claimers off the candidate meanwhile and, left in place by a failed preparation, is
     * the candidate's backoff; the acquisition decides under the row and root locks, against the
     * `claim_seq` the reservation read, so two racing claims of one thread cannot both walk out —
     * the exclusion reads OTHER rows without locking them, and only the root lock makes it see a
     * same-thread claim that committed while this one prepared.
     */
    return claimNextCandidate(ctx, worker, leaseSeconds, {
        refusal: options.refusal ?? { global: false },
        takeoverOnly: options.takeoverOnly ?? false,
        readOnlyRuns: options.readOnlyRuns ?? false,
        subtasks: options.subtasks ?? false,
        askers,
    });
}

export interface ResolvedClaimGates {
    claimGates: BellowsConfig | null;
    claimServices: readonly ServiceSpec[];
    /** The commit the plan was read at; null when nothing was read. */
    planRevision: string | null;
    /** Why the plan cannot launch (`Claim.planRefusal`); null for a schedulable plan. */
    planRefusal: string | null;
    claimPath: string | null;
    /** The repository's evidence policy (base clone only); null when none is declared. */
    claimPolicy: EvidencePolicy | null;
    /** The repository's reviewer profiles (base clone only); empty when none is declared. */
    claimReviewers: readonly ReviewerSpec[];
}

/** What a claim carries of the evidence policy: the requirement and the thread's review evidence. */
export interface ResolvedClaimEvidence {
    policy?: EvidencePolicy;
    review?: ReviewEvidence;
}

/**
 * claim()'s plan resolution, off the transaction's tables: the repository's `.bellows.yaml` at the
 * tip of the thread's base branch (the remote default when none), read through the GitHub
 * API and validated as one execution plan. A refusal — a typo, a port collision, an unreadable
 * branch — travels to the driver as `planRefusal`, so the task fails `config` before anything
 * launches, rather than as a 503 that would retry the claim forever; a GitHub outage rejects and
 * is retried. The plan rides only when the job has a repo label to read it from.
 */
export async function resolveClaimGates(
    planReader: CreateJobStoreDeps['plan'],
    ctx: { orgId: string; rootJobId: string },
    row: { run_as: string | null; repo: string | null; base_branch: string | null }
): Promise<ResolvedClaimGates> {
    const claimPath = workspacePathFor(ctx.orgId, row.run_as);
    if (!planReader || !row.repo) {
        return {
            claimGates: null,
            claimServices: [],
            planRevision: null,
            planRefusal: null,
            claimPath,
            claimPolicy: null,
            claimReviewers: [],
        };
    }
    const read = await planReader.readFor(row.repo, row.base_branch);
    return {
        claimGates: read.error ? null : read.config,
        claimServices: read.error ? [] : read.services,
        planRevision: read.revision,
        planRefusal: read.error,
        claimPath,
        claimPolicy: read.policy ?? null,
        claimReviewers: read.reviewers ?? [],
    };
}

/**
 * claim()'s evidence half. The policy is stamped on THIS row — re-stamped on every claim, so a
 * retry or a reclaim is judged against the requirement as it stands now — and the thread's review
 * evidence is derived from its rows only when a review is required (one read, otherwise none).
 * The completion check (`completeJob`) reads the stamped policy, never the repository again.
 */
async function resolveClaimEvidence(
    tx: TransactionSql,
    ctx: { orgId: string; rootJobId: string },
    row: { id: string; mode: JobMode },
    declared: Pick<ResolvedClaimGates, 'claimPolicy' | 'claimReviewers'>
): Promise<ResolvedClaimEvidence> {
    const { orgId, rootJobId } = ctx;
    const { claimPolicy: policy, claimReviewers: reviewers } = declared;
    const stamp = policy === null ? null : tx.json(policy as never);
    // The reviewer profiles are stamped the same way: a review request is validated against the
    // profiles as of THIS claim, never against the repository at request time.
    const profiles = reviewers.length === 0 ? null : tx.json(reviewers as never);
    await tx`update job set policy = ${stamp}, reviewers = ${profiles} where org_id = ${orgId} and id = ${row.id}`;
    if (policy === null) return {};
    if (!policy.review) return { policy };
    // An objective thread has no graph; its reviewers are the named profiles its callers invoke.
    const snapshot = row.mode === OBJECTIVE_MODE ? null : await readSnapshot(tx, orgId, rootJobId);
    return { policy, review: await readReviewEvidence(tx, { orgId, rootJobId }, snapshot) };
}

export interface ResolvedClaimPublish {
    publish: boolean | undefined;
    /** `false` only for an agent-less workflow node; absent otherwise. */
    agent?: false;
    claimGates: BellowsConfig | null;
    claimServices: readonly ServiceSpec[];
    planRevision: string | null;
    planRefusal: string | null;
}

type ClaimGatesRead = Pick<ResolvedClaimGates, 'claimGates' | 'claimServices' | 'planRevision' | 'planRefusal'>;

/**
 * claim()'s ONE read of the root row's frozen workflow snapshot — the graph every per-node
 * decision below is computed off. Shared by `resolveClaimPublish` and `resolveClaimHelperPlans`
 * so a claim of a workflow node pays this query once, not once per resolver: both run inside the
 * same claim transaction, which already holds the thread's advisory lock for its duration.
 */
async function readSnapshot(tx: TransactionSql, orgId: string, rootJobId: string): Promise<WorkflowDefinition | null> {
    const [root] = await tx<{ workflow_snapshot: WorkflowDefinition | null }[]>`
        select workflow_snapshot from job
        where org_id = ${orgId} and id = ${rootJobId}
    `;
    return root?.workflow_snapshot ?? null;
}

/**
 * claim()'s workflow read: the graph's per-node decisions, computed off the ROOT row's snapshot.
 * `publish` is the board's answer to "may this run push" — true only out of a publish node, false
 * on every other workflow node, and ABSENT (undefined) on a workflow-less row, which the driver
 * reads as "publish": the exact behavior before 027. A node may also opt its run out of the gates
 * — a fresh-eyes review need not pay suite minutes, and must not fail the thread on a gate it did
 * not touch — in which case neither gates nor a gate error ride the claim.
 */
export function resolveClaimPublish(
    snapshot: WorkflowDefinition | null,
    workflowNode: string | null,
    gates: ClaimGatesRead
): ResolvedClaimPublish {
    if (workflowNode === null) return { publish: undefined, ...gates };
    if (snapshot === null) {
        // A node without a snapshot cannot happen on a live thread (the transition insert always
        // copies the id and the root carries the snapshot); answering "do not publish" is the
        // safe arm of the branch.
        return { publish: false, ...gates };
    }
    const publish = isPublishNode(snapshot, workflowNode);
    const agent = isAgentlessNode(snapshot, workflowNode) ? { agent: false as const } : {};
    if (nodeSkipsGates(snapshot, workflowNode)) {
        return { publish, ...agent, claimGates: null, claimServices: [], planRevision: null, planRefusal: null };
    }
    return { publish, ...agent, ...gates };
}

/**
 * claim()'s block-helper read: the snapshot node's own declared `helperPlans` (issue #207's
 * transport, #122's first producer), each resolved into a runtime plan by injecting ONE generic
 * value every helperId alike may use — the thread's recorded PR publication, when it has one.
 * This resolver knows no helperId's own meaning, exactly as `resolveClaimPublish` knows no
 * block's: a block's `expand()` is the only place that decides what a helper does with its input.
 * Absent (undefined) on a workflow-less claim and on any workflow node that declares no
 * `helperPlans` — the ordinary case for every plain `agent` node today, unchanged from before
 * this field existed.
 */
export async function resolveClaimHelperPlans(
    tx: TransactionSql,
    ctx: {
        rootJobId: string;
        workflowNode: string | null;
        snapshot: WorkflowDefinition | null;
        prs: JobStorePrs | undefined;
    }
): Promise<ClaimHelperPlan[] | undefined> {
    const { rootJobId, workflowNode, snapshot, prs } = ctx;
    if (workflowNode === null || snapshot === null) return undefined;
    const declared = nodeOf(snapshot, workflowNode)?.helperPlans;
    if (!declared || declared.length === 0) return undefined;
    const publication = prs ? await prs.publicationOf(rootJobId, tx) : null;
    return declared.map((plan) => ({
        helperId: plan.helperId,
        phase: plan.phase,
        githubWriting: plan.githubWriting,
        input: { publication },
    }));
}

/**
 * claim()'s one bundle of every workflow-shaped decision: the snapshot read, the publish flag, the
 * declared helper plans, and the master prompt they all feed — pulled out of
 * `claimNextCandidate` purely to keep that function's own complexity readable, no behavior change.
 * Reads the snapshot for a workflow-mode member follow-up too (workflow_node null, workflow_name not): the
 * master prompt's graph-wide capabilities (publish path, review/merge-conflict blocks) still apply
 * to that turn, even though it carries no node of its own — `resolveClaimPublish` and
 * `resolveClaimHelperPlans` both branch on workflowNode first, so this widening changes neither of
 * their answers.
 */
async function resolveClaimWorkflow(
    tx: TransactionSql,
    ctx: { orgId: string; rootJobId: string; prs: JobStorePrs | undefined },
    row: ClaimWorkflowRow,
    gates: ClaimGatesRead
): Promise<
    ResolvedClaimPublish & {
        helperPlans: ClaimHelperPlan[] | undefined;
        masterPrompt: string | null;
        turnContext: string | null;
    }
> {
    const { orgId, rootJobId, prs } = ctx;
    // The stored mode decides (051): an objective row never reads a snapshot, so it resolves no
    // publish, no helper plans and an objective master prompt.
    const snapshot = row.mode === OBJECTIVE_MODE ? null : await readSnapshot(tx, orgId, rootJobId);
    const resolved = resolveClaimPublish(snapshot, row.workflow_node, gates);
    // A replay never publishes and runs no helper steps: the gates and the agent turn stay.
    // Nor does a read-only run, whose gates are already absent (`prepareCandidate`).
    const sealed = row.replay_start_revision !== null || row.access !== 'write';
    const published = sealed ? { ...resolved, publish: false } : resolved;
    const planInput = { rootJobId, workflowNode: row.workflow_node, snapshot, prs };
    const helperPlans = sealed ? undefined : await resolveClaimHelperPlans(tx, planInput);
    const promptInput = claimPromptInput(row, snapshot, helperPlans);
    return {
        ...published,
        helperPlans,
        masterPrompt: resolveMasterPrompt(promptInput),
        turnContext: resolveTurnContext(promptInput),
    };
}

/** claim()'s answer, assembled from the claimed row plus its resolved env/gates/workflow halves. */
export function buildClaimResult(
    row: ClaimCandidateRow,
    rootJobId: string,
    resolved: ResolvedClaimExecutor &
        ResolvedClaimGates &
        ResolvedClaimPublish &
        ResolvedClaimEvidence & {
            helperPlans: ClaimHelperPlan[] | undefined;
            masterPrompt: string | null;
            turnContext: string | null;
            skillRefusal: string | null;
        }
): Omit<Claim, 'attachments' | 'lastGateReports' | 'gatewayToken'> {
    const {
        claimEnv,
        executorType,
        executorRefusal,
        skillRefusal,
        claimPath,
        claimGates,
        claimServices,
        planRevision,
        planRefusal,
        publish,
        agent,
        helperPlans,
        masterPrompt,
        turnContext,
        policy,
        review,
        claimReviewers,
    } = resolved;
    return {
        id: row.id,
        command: row.command,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        lastAttempt: row.last_attempt,
        claimSeq: Number(row.claim_seq),
        leaseToken: row.lease_token,
        ingestToken: row.ingest_token,
        leaseExpiresAt: row.lease_expires_at.toISOString(),
        executorType,
        executorRefusal,
        providerKeyFromConnection: resolved.keySource !== null,
        runnerClass: resolved.runnerClass,
        skillRefusal,
        skillPin: row.skill_pin,
        skillHidden: row.skill_hidden,
        planRefusal,
        userId: row.run_as,
        masterPrompt,
        turnContext,
        // Built here rather than in the route, because this is where the org is bound. Null for
        // an unattributed job — no member, so no workspace — and null when this deployment has no
        // workspace root, where no directory exists to point at.
        workspacePath: claimPath,
        rootJobId,
        rootCommand: row.root_command,
        // A follow-up's copied session, or the one an interrupted attempt of this row reported: a
        // resume. Null after a reclaim that spent an attempt.
        resumeSessionId: row.session_id,
        followUp: row.follow_up,
        ownSession: row.own_session,
        continuesInterrupted: row.resumes_interrupted,
        ...(claimEnv ? { env: claimEnv } : {}),
        ...(row.repo !== null ? { repo: row.repo } : {}),
        ...(row.base_branch ? { baseBranch: row.base_branch } : {}),
        ...rootRowClaimFields(row),
        ...(claimGates ? { gates: claimGates } : {}),
        ...(claimServices.length > 0 ? { services: claimServices } : {}),
        ...(planRevision ? { planRevision } : {}),
        ...(policy ? { policy } : {}),
        ...(review ? { review } : {}),
        ...(claimReviewers.length > 0 ? { reviewerProfiles: claimReviewers.map((profile) => profile.name) } : {}),
        ...(publish !== undefined ? { publish } : {}),
        ...(agent === false ? { agent } : {}),
        ...(helperPlans !== undefined ? { helperPlans } : {}),
    };
}

/** The claim slice of the store: the worker's claim, stamped with the organization's key when it has one. */
export function claimMethods(ctx: JobStoreContext): JobClaimStore {
    return {
        async claim(worker, leaseSeconds, options) {
            const claimed = await claimJob(ctx, worker, leaseSeconds, options);
            // The organization's key, bound where the org is: the same on every claim of the org (`auth/org-key.ts`).
            return claimed && ctx.orgKey ? { ...claimed, orgKey: ctx.orgKey } : claimed;
        },
    };
}
