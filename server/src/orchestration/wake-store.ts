import type { Sql, TransactionSql } from 'postgres';
import { lockThreadRootInTx } from '../db/connection-bindings.js';
import { derivedState, isBusy } from '../db/jobs/caller-claim.js';
import { logger } from '../log.js';
import { followUpInTx } from '../db/jobs/job-store-thread-actions.js';
import { renderWakeCommand, type SettledChild } from './wake-command.js';

/** The org's orchestration wakes (189): a parent's pending wakes become one follow-up once its thread is idle. */
export interface OrchestrationWakeStore {
    deliver(maxParents: number): Promise<{ delivered: number; waiting: number; dropped: number }>;
}

type WakeRow = SettledChild & { childJobId: string; claimSeq: string };

/**
 * Drops, as `task_stopped`, each pending wake whose child run was created at or before a stop of the parent's thread or
 * of a thread above it (`task_stop`, 200): the children a stop ended must not restart the coordinator the person
 * stopped, a child that finished before the stop included. A child started afterwards still wakes it. Under the
 * parent's root lock, before any follow-up is made. Answers how many it dropped.
 */
async function dropStoppedWakes(
    tx: TransactionSql,
    { orgId, parentRootId }: { orgId: string; parentRootId: string }
): Promise<number> {
    const dropped = await tx`
        with recursive chain(id) as (
            select ${parentRootId}::uuid
            union
            select j.orchestrator_root_job_id
            from chain join job j on j.org_id = ${orgId} and j.id = chain.id
            where j.orchestrator_root_job_id is not null
        )
        update orchestration_wake w set state = 'dropped', reason = 'task_stopped', settled_at = now()
        from job c
        where w.org_id = ${orgId} and w.parent_root_job_id = ${parentRootId} and w.state = 'pending'
          and c.org_id = w.org_id and c.id = w.child_job_id
          and exists (
              select 1 from chain join task_stop s on s.org_id = w.org_id and s.root_job_id = chain.id
              where s.stopped_at >= c.created_at
          )
        returning w.child_job_id
    `;
    return dropped.length;
}

async function deliverParent(
    tx: TransactionSql,
    { orgId, parentRootId, githubApp }: { orgId: string; parentRootId: string; githubApp: boolean }
): Promise<'delivered' | 'waiting' | 'dropped'> {
    // Lock order root → thread → wakes, the order a thread removal takes (root, then the cascade to its wakes), so the
    // newest run read below cannot move under us. False: the root is gone, and its wakes went with it (FK cascade).
    if (!(await lockThreadRootInTx(tx, orgId, parentRootId))) return 'waiting';
    const stopped = await dropStoppedWakes(tx, { orgId, parentRootId });
    const wakes = await tx<WakeRow[]>`
        select w.child_job_id as "childJobId", w.claim_seq::text as "claimSeq", w.child_root_job_id as "rootJobId",
               w.status, r.repo, p.pr_url as "prUrl"
        from orchestration_wake w
        join job r on r.org_id = w.org_id and r.id = w.child_root_job_id
        left join job_pr p on p.org_id = w.org_id and p.root_job_id = w.child_root_job_id
        where w.org_id = ${orgId} and w.parent_root_job_id = ${parentRootId} and w.state = 'pending'
        order by w.created_at, w.child_job_id
        for update of w skip locked
    `;
    if (wakes.length === 0) return stopped > 0 ? 'dropped' : 'waiting';
    const [parent] = await tx<{ head_id: string; owner: string | null }[]>`
        select h.id as head_id, root.execution_user_id as owner
        from job root
        join lateral (
            select id from job
            where org_id = root.org_id and root_job_id = root.id and review_of is null
            order by created_at desc, id desc
            limit 1
        ) h on true
        where root.org_id = ${orgId} and root.id = ${parentRootId}
    `;
    // The root is locked and exists, so a thread with no run is a broken read, never a verdict: roll back, retry later.
    if (!parent) throw new Error('the parent thread answered no run: left pending');
    const settle = async (
        rows: readonly WakeRow[],
        state: 'delivered' | 'dropped',
        extra: { followUp?: string; reason?: string }
    ) => {
        for (const w of rows) {
            await tx`
                update orchestration_wake set state = ${state}, follow_up_job_id = ${extra.followUp ?? null},
                       reason = ${extra.reason ?? null}, settled_at = now()
                where org_id = ${orgId} and child_job_id = ${w.childJobId} and claim_seq = ${w.claimSeq}::bigint
            `;
        }
    };
    // A coordinator a stop above covers starts nothing: the follow-up would derive from it. One that was only asked to
    // stop keeps its wakes (those of children the stop does not cover, `dropStoppedWakes`): they wait for it to end.
    // The roots above are held first, so a stop not yet committed is a busy root and the wakes wait for the next pass.
    const state = await derivedState(tx, orgId, parent.head_id);
    if (state === 'covered') {
        await settle(wakes, 'dropped', { reason: 'task_stopped' });
        return 'dropped';
    }
    if (state === 'asked') {
        await tx`
            update orchestration_wake set tried_at = now()
            where org_id = ${orgId} and parent_root_job_id = ${parentRootId} and state = 'pending'
        `;
        return 'waiting';
    }
    const { command, count } = renderWakeCommand(wakes);
    const carried = wakes.slice(0, count);
    const created = await followUpInTx(tx, {
        orgId,
        parentId: parent.head_id,
        command,
        createdBy: parent.owner,
        githubApp,
        continuation: true,
    });
    if (typeof created !== 'string') {
        await settle(carried, 'delivered', { followUp: created.id });
        return 'delivered';
    }
    if (created === 'not_finished') {
        await tx`
            update orchestration_wake set tried_at = now()
            where org_id = ${orgId} and parent_root_job_id = ${parentRootId} and state = 'pending'
        `;
        return 'waiting';
    }
    // Only a confirmed closed thread drops its wakes. The parent was locked and read above, so `missing` is a broken
    // read and `forbidden` an unproven refusal: both roll back and leave the wakes pending for the next pass.
    if (created === 'task_done' || created === 'task_archived') {
        await settle(wakes, 'dropped', { reason: created });
        return 'dropped';
    }
    throw new Error(`the wake follow-up answered ${created}, which is not a confirmed close: left pending`);
}

/** Marks a parent's pending wakes tried, in a statement of its own, a failed try included; a failure of this alone is only logged. */
async function markTried(sql: Sql, orgId: string, parentRootId: string): Promise<void> {
    try {
        await sql`
            update orchestration_wake set tried_at = now()
            where org_id = ${orgId} and parent_root_job_id = ${parentRootId} and state = 'pending'
        `;
    } catch (e) {
        logger('orchestration').error({ orgId, parentRootId, err: e }, 'a wake could not be marked tried');
    }
}

export function createOrchestrationWakeStore({
    sql,
    orgId,
    ready,
    githubApp,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    githubApp: boolean;
}): OrchestrationWakeStore {
    return {
        async deliver(maxParents) {
            await ready;
            const parents = await sql<{ parent_root_job_id: string }[]>`
                select parent_root_job_id from orchestration_wake
                where org_id = ${orgId} and state = 'pending'
                group by parent_root_job_id
                order by max(tried_at) nulls first, min(created_at), parent_root_job_id
                limit ${maxParents}
            `;
            const tally = { delivered: 0, waiting: 0, dropped: 0 };
            let failure: { error: unknown } | undefined;
            for (const { parent_root_job_id: parentRootId } of parents) {
                // A root above is busy (a stop in flight), or this parent's delivery failed: nothing was written and the next
                // pass asks again. The failure is held until every parent was tried, so none is held back by it.
                const outcome = await sql
                    .begin((tx) => deliverParent(tx, { orgId, parentRootId, githubApp }))
                    .catch((e: unknown) => {
                        if (!isBusy(e)) failure ??= { error: e };
                        return null;
                    });
                // A parent that could not be worked (a busy root, a root that is gone or being deleted) is marked tried
                // like one that is not idle: it goes behind the others and never holds the first places of every pass.
                if (outcome === null || outcome === 'waiting') await markTried(sql, orgId, parentRootId);
                tally[outcome ?? 'waiting'] += 1;
            }
            // Every parent was tried first; a delivery that failed is reported to the loop, which logs it and goes on.
            if (failure) throw failure.error;
            return tally;
        },
    };
}
