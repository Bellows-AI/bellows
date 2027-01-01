/**
 * The generic workflow-block runtime dispatcher: turns a block's declared wait
 * boundary — `WorkflowNode.runtime`, attached by `workflow-blocks/index.ts`'s compiler — into
 * durable park/wake behavior built on #202's PR-lifecycle primitives (`enterWait`/`claimReview`,
 * `pr-lifecycle-store.ts`). Dispatch is by allowlisted runtime id only, never by a user-provided
 * module or script name; this module knows no block's own review-repair or merge-conflict policy —
 * see docs/workflows.md, "Durable block waits".
 *
 * A wait consumes a row of `workflow_round` (038), never a `job` row: parking a thread here is
 * exactly what keeps a waiting thread from holding a runner/executor lease. The round is keyed by
 * `(org, root, workflow_node)` — the compiled node name is already unique within one thread's
 * expanded graph (`DUPLICATE_NODE`), so it doubles as the PR-lifecycle wait's own `reason` with no
 * extra namespacing required.
 */
import type { Sql, TransactionSql } from 'postgres';
import { USER_SCOPE, type ExecutorScope } from '@factory-ai/core/contract';
import { lockThreadRootInTx } from '../../connection-bindings.js';
import { derivedFromStopped, hasPendingWait, nullOnBusy } from '../../jobs/caller-claim.js';
import type { JobStorePrs } from '../../jobs/job-store-context.js';
import { insertAdminActionEvent } from '../../jobs/job-store-admin-event.js';
import { insertWorkflowSuccessor } from '../../jobs/job-store-rows.js';
import { runtimeIsValid } from './runtime-params.js';
import type { WorkflowNode } from '../workflow-schema.js';

/** The successor a completed transition would otherwise have inserted immediately (docs/workflows.md). */
export interface PendingSuccessor {
    orgId: string;
    rootJobId: string;
    /** The row whose completion produced this transition — the continuation's eventual parent. */
    parentJobId: string;
    repo: string | null;
    executor: string | null;
    executorScope: ExecutorScope;
    /** The model chosen for the thread: parked with the round, restored on the woken job. Absent is none. */
    agentModel?: string | null;
    sessionId: string | null;
    workflowNode: string;
    command: string;
}

/**
 * The transition's wait-boundary half (`job-store-worker.ts`'s `runWorkflowTransition`, inside the
 * verdict's transaction and the same per-root advisory lock that transaction already holds — no
 * additional locking is needed here, the park is already fully serialized against every other
 * transition, claim and sweep of this thread).
 *
 * A node with a `runtime` this build does not recognize, or with no PR store configured, or whose
 * thread has not published yet, RESTS the thread — never falls back to an ordinary insert, which
 * would silently skip the wait ("Marker absence is a first-class outcome", docs/workflows.md, holds
 * here too). The caller (`job-store-worker.ts`) only calls this when `node.runtime` is set; every
 * other node keeps inserting its successor directly.
 */
export async function enterRuntimeBoundary(
    tx: TransactionSql,
    prs: JobStorePrs | undefined,
    node: WorkflowNode,
    successor: PendingSuccessor
): Promise<void> {
    if (!prs || !runtimeIsValid(node)) return;

    const publication = await prs.publicationOf(successor.rootJobId, tx);
    if (!publication) return;

    await prs.enterWait(
        {
            root: successor.rootJobId,
            reason: successor.workflowNode,
            repo: publication.repo,
            prNumber: publication.prNumber,
        },
        tx
    );

    const [parked] = await tx<{ round: number }[]>`
        select round from workflow_round
        where org_id = ${successor.orgId} and root_job_id = ${successor.rootJobId}
          and workflow_node = ${successor.workflowNode} and woken_at is null
    `;
    if (parked) {
        // A second transition into this same wait node before the first ever woke (an unusual but
        // legal graph shape) refreshes the parked continuation in place — the newest transition's
        // command/session/repo/executor wins, and the round number (and the wait's own pending
        // count, untouched by enterWait on an already-active wait) both carry over unchanged.
        await tx`
            update workflow_round set
                repo = ${publication.repo}, pr_number = ${publication.prNumber},
                command = ${successor.command}, session_id = ${successor.sessionId},
                job_repo = ${successor.repo}, executor = ${successor.executor},
                executor_scope = ${successor.executorScope},
                agent_model = ${successor.agentModel ?? null},
                parent_job_id = ${successor.parentJobId}, parked_at = now()
            where org_id = ${successor.orgId} and root_job_id = ${successor.rootJobId}
              and workflow_node = ${successor.workflowNode} and round = ${parked.round}
        `;
        return;
    }
    const [previous] = await tx<{ max: number | null }[]>`
        select max(round) as max from workflow_round
        where org_id = ${successor.orgId} and root_job_id = ${successor.rootJobId}
          and workflow_node = ${successor.workflowNode}
    `;
    const round = (previous?.max ?? 0) + 1;
    await tx`
        insert into workflow_round (
            org_id, root_job_id, workflow_node, round, repo, pr_number,
            command, session_id, job_repo, executor, executor_scope, agent_model, parent_job_id
        ) values (
            ${successor.orgId}, ${successor.rootJobId}, ${successor.workflowNode}, ${round},
            ${publication.repo}, ${publication.prNumber},
            ${successor.command}, ${successor.sessionId}, ${successor.repo}, ${successor.executor},
            ${successor.executorScope}, ${successor.agentModel ?? null},
            ${successor.parentJobId}
        )
    `;
}

/** At most this many parked rounds are considered per sweep — a bounded batch, not a full scan. */
const WAKE_BATCH = 8;

interface RoundRow {
    workflow_node: string;
    command: string;
    session_id: string | null;
    job_repo: string | null;
    executor: string | null;
    executor_scope: string | null;
    agent_model: string | null;
    parent_job_id: string;
}

/** Who poked a wait who does not own the thread: the acting admin and the thread's `execution_user_id`. */
export interface WakeActor {
    userId: string;
    ownerId: string | null;
}

/** `wakeOneRound`'s answer for a thread that waits for tasks it started: nothing is woken, nothing folded is consumed. */
export const WAITING_FOR_TASKS = 'waiting_for_tasks';

/**
 * The wake transaction one parked round runs, shared by the claim preamble's sweep and issue
 * #328's user poke: takes the thread's per-root advisory lock — the same serialization point a
 * claim and a transition already use — so a wake can never race a transition re-parking the same
 * node, and two wakers can never double-wake one round: the second one's re-check under the lock
 * finds `woken_at` already set and answers null.
 *
 * `requirePending` distinguishes the two callers. The sweep runs it `true`: a round whose wait
 * has nothing folded is left parked (`claimReview` still reset its zero — harmless). The poke runs
 * it `false` — that is the poke's whole point, force-evaluating a PR whose webhook was missed —
 * and replaces the zero-pending bail with an open-wait re-check under the lock, since a wait
 * cancelled or completed between the poke's unlocked pre-reads and this lock must not wake.
 *
 * Answers the inserted continuation's id, `WAITING_FOR_TASKS` when the thread has a pending wait for tasks, or null
 * when the round was not woken (an active member re-checked under the lock, the round already gone/woken, the wait
 * terminal under the lock).
 */
export async function wakeOneRound(
    ctx: { sql: Sql; orgId: string; prs: JobStorePrs; actor?: WakeActor | undefined },
    rootJobId: string,
    workflowNode: string,
    requirePending: boolean
): Promise<string | typeof WAITING_FOR_TASKS | null> {
    const { sql, orgId, prs, actor } = ctx;
    return sql
        .begin(async (tx) => {
            // The root row, then the thread lock: a merge close holds the wait rows below after taking the root
            // row, so waiting on them while holding only the advisory lock is the inverted order. A removed root is not woken.
            if (!(await lockThreadRootInTx(tx, orgId, rootJobId))) return null;

            const held = await wakeHeld(tx, orgId, rootJobId);
            if (held !== undefined) return held;

            const [round] = await tx<RoundRow[]>`
            select workflow_node, command, session_id, job_repo, executor, executor_scope, agent_model,
                   parent_job_id
            from workflow_round
            where org_id = ${orgId} and root_job_id = ${rootJobId}
              and workflow_node = ${workflowNode} and woken_at is null
            for update
        `;
            if (!round) return null;

            if (await cancelIfStopped(tx, { orgId, rootJobId, prs })) return null;

            if (requirePending) {
                const claimed = await prs.claimReview(rootJobId, workflowNode, tx);
                if (claimed.pending === 0) return null;
                return insertWakeContinuation(tx, { orgId, rootJobId, workflowNode, actor }, round, claimed);
            }

            // The poke's gate instead: the wait must still be OPEN under this lock — a cancel or a
            // completion landing after the route's unlocked pre-read leaves a terminal wait, and
            // claimReview would answer its {pending: 0} shape for it exactly like an empty one.
            const [open] = await tx<{ one: number }[]>`
            select 1 as one from workflow_wait
            where org_id = ${orgId} and root_job_id = ${rootJobId} and reason = ${workflowNode}
              and completed_at is null and cancelled_at is null
        `;
            if (!open) return null;
            const claimed = await prs.claimReview(rootJobId, workflowNode, tx);
            return insertWakeContinuation(tx, { orgId, rootJobId, workflowNode, actor }, round, claimed);
        })
        .catch(nullOnBusy);
}

/**
 * The user's poke over a thread's parked rounds, each in its own wake transaction. `woken` says whether one was; when
 * none was only because the task waits for tasks it started, `waitingForTasks` says so, and the folded events stay.
 */
export async function pokeRounds(
    ctx: { sql: Sql; orgId: string; prs: JobStorePrs; actor?: WakeActor | undefined },
    rootJobId: string,
    nodes: readonly string[]
): Promise<{ result: 'ok'; woken: boolean; waitingForTasks?: true }> {
    const outcomes: (string | null)[] = [];
    for (const node of nodes) outcomes.push(await wakeOneRound(ctx, rootJobId, node, false));
    const woken = outcomes.some((jobId) => jobId !== null && jobId !== WAITING_FOR_TASKS);
    return !woken && outcomes.includes(WAITING_FOR_TASKS)
        ? { result: 'ok', woken, waitingForTasks: true }
        : { result: 'ok', woken };
}

/**
 * What keeps a round parked, read under the thread's lock, or undefined when nothing does. The caller's candidate list ran
 * unlocked, so a follow-up queued or the thread marked done between that read and this lock grant must not slip past:
 * null for an active member (best-effort, not a hard guarantee: neither writer takes this advisory lock, and
 * `sameThreadRunning` in job-store-claim.ts is what keeps two rows of one thread from running at once). A task that ended
 * its run to wait for tasks it started has not finished, and the review would run before they answer:
 * `WAITING_FOR_TASKS`, read before `claimReview` so nothing folded is consumed; the round stays parked and the next sweep
 * after the wait (and its continuation) wakes it with those events.
 */
async function wakeHeld(
    tx: TransactionSql,
    orgId: string,
    rootJobId: string
): Promise<typeof WAITING_FOR_TASKS | null | undefined> {
    const [active] = await tx<{ any: boolean }[]>`
        select exists (
            select 1 from job m
            where m.org_id = ${orgId} and m.root_job_id = ${rootJobId}
              and (m.status in ('queued', 'running') or m.done_at is not null)
        ) as any
    `;
    if (active?.any) return null;
    return (await hasPendingWait(tx, orgId, rootJobId)) ? WAITING_FOR_TASKS : undefined;
}

/**
 * A thread whose newest run a stop above covers (or that was asked to stop) wakes nothing: the continuation would
 * derive from it, so its wait is cancelled here, not left for the cascade, which may not have reached it. The roots
 * above are held first, so a stop not yet committed is a busy root: not woken now, asked again by the next sweep.
 * True when nothing may be inserted.
 */
async function cancelIfStopped(
    tx: TransactionSql,
    ctx: { orgId: string; rootJobId: string; prs: JobStorePrs }
): Promise<boolean> {
    const { orgId, rootJobId, prs } = ctx;
    const [newest] = await tx<{ id: string }[]>`
        select id from job
        where org_id = ${orgId} and root_job_id = ${rootJobId} and review_of is null
        order by created_at desc, id desc limit 1
    `;
    if (!newest) return true;
    if (!(await derivedFromStopped(tx, orgId, newest.id))) return false;
    await prs.cancelWaitsForRoot(rootJobId, 'task stopped', tx);
    return true;
}

/** The wake's insert half: the continuation job, then the round's audit stamps. */
async function insertWakeContinuation(
    tx: TransactionSql,
    ctx: { orgId: string; rootJobId: string; workflowNode: string; actor?: WakeActor | undefined },
    round: RoundRow,
    claimed: { pending: number; lastDeliveryId: string | null }
): Promise<string | null> {
    const [root] = await tx<{ workflow_id: string | null; workflow_name: string | null; created_by: string | null }[]>`
        select workflow_id, workflow_name, created_by from job
        where org_id = ${ctx.orgId} and id = ${ctx.rootJobId}
    `;
    // Unreachable in practice — removeThread deletes the rounds with the thread — but the sweep
    // has always skipped such a round rather than fail its whole batch, and stays that way.
    if (!root) return null;

    const jobId = await insertWorkflowSuccessor(tx, {
        orgId: ctx.orgId,
        command: round.command,
        // An admin's poke is the admin's turn; the claim still runs it as the thread's owner.
        createdBy: ctx.actor ? ctx.actor.userId : root.created_by,
        repo: round.job_repo,
        executor: round.executor,
        executorScope: (round.executor_scope ?? USER_SCOPE) as ExecutorScope,
        // The round's frozen copy.
        agentModel: round.agent_model,
        parentJobId: round.parent_job_id,
        sessionId: round.session_id,
        rootJobId: ctx.rootJobId,
        workflowId: root.workflow_id,
        workflowName: root.workflow_name,
        workflowNode: ctx.workflowNode,
    });

    await tx`
        update workflow_round set
            woken_at = now(), job_id = ${jobId},
            delivery_count = ${claimed.pending}, last_delivery_id = ${claimed.lastDeliveryId}
        where org_id = ${ctx.orgId} and root_job_id = ${ctx.rootJobId}
          and workflow_node = ${ctx.workflowNode} and woken_at is null
    `;
    if (ctx.actor) {
        await insertAdminActionEvent(tx, { orgId: ctx.orgId, jobId, action: 'wait-poke', actorId: ctx.actor.userId });
    }
    return jobId;
}

/**
 * The claim preamble's wake sweep (`job-store-claim.ts`'s `claimJob`, before it looks for queued
 * work): claims every parked wait with pending review activity and makes exactly one continuation
 * job claimable for it. Each candidate wakes in its OWN transaction via `wakeOneRound`, never
 * inside the claim transaction that triggered the sweep — a wake that already committed must
 * survive a later candidate's or the claim's own failure. The candidate list itself runs unlocked;
 * `wakeOneRound` re-checks everything that matters under the lock.
 *
 * A thread with any active member (queued, running, or already marked done) is skipped — waking it
 * would either duplicate a live run's worktree or wake a thread nobody can act on again.
 */
export async function sweepRuntimeWakes(ctx: { sql: Sql; orgId: string; prs: JobStorePrs | undefined }): Promise<void> {
    const { sql, orgId, prs } = ctx;
    if (!prs) return;

    const candidates = await sql<{ root_job_id: string; workflow_node: string }[]>`
        select r.root_job_id, r.workflow_node
        from workflow_round r
        join workflow_wait w
          on w.org_id = r.org_id and w.root_job_id = r.root_job_id and w.reason = r.workflow_node
        where r.org_id = ${orgId}
          and r.woken_at is null
          and w.completed_at is null and w.cancelled_at is null
          and w.pending > 0
          and not exists (
              select 1 from task_wait t
              where t.org_id = r.org_id and t.parent_root_job_id = r.root_job_id and t.state = 'pending'
          )
          and not exists (
              select 1 from job m
              where m.org_id = r.org_id and m.root_job_id = r.root_job_id
                and (m.status in ('queued', 'running') or m.done_at is not null)
          )
        order by w.last_event_at nulls last, r.parked_at
        limit ${WAKE_BATCH}
    `;

    for (const candidate of candidates) {
        await wakeOneRound({ sql, orgId, prs }, candidate.root_job_id, candidate.workflow_node, true);
    }
}

/**
 * The claim's cancellation fence (`job-store-claim.ts`'s `claimNextCandidate`, run under the
 * candidate's own claim — already inside that thread's per-root advisory lock): a continuation the
 * sweep just woke, whose wait was cancelled (PR close, task stop/remove) after the wake committed
 * but before this claim reached it, is settled `stopped` instead of handed to a worker. Every other
 * claim — a workflow-less job, a plain agent node, a continuation whose wait is still open — pays
 * one indexed lookup keyed off nothing but the just-claimed row id and returns false immediately.
 */
export async function isCancelledContinuation(
    tx: Sql | TransactionSql,
    orgId: string,
    jobId: string
): Promise<boolean> {
    const rows = await tx<{ job_id: string }[]>`
        select r.job_id from workflow_round r
        join workflow_wait w
          on w.org_id = r.org_id and w.root_job_id = r.root_job_id and w.reason = r.workflow_node
        where r.org_id = ${orgId} and r.job_id = ${jobId} and w.cancelled_at is not null
    `;
    return rows.length > 0;
}
