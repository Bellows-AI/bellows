import type { Sql, TransactionSql } from 'postgres';
import { lockThreadRootInTx } from '../db/connection-bindings.js';
import { isBusy } from '../db/jobs/caller-claim.js';
import { logger } from '../log.js';
import { requestIdFragment } from '../db/jobs/job-store-sql-fragments.js';
import { dropWakesOfRunsBefore, stoppedWhileWaiting } from '../db/task-wait-store.js';
import { continueParent } from './continue-parent.js';
import { wakeNotHeld } from './wake-hold.js';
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
               case when ${stoppedWhileWaiting(tx, 'w.org_id', 'wc.request_id')} then 'stopped' else w.status end as status,
               r.repo, p.pr_url as "prUrl",
               -- A run in the middle of a request a wait named, which has no answer yet (210): not announced as its answer.
               exists (
                   select 1 from job cj
                   join task_wait t on t.org_id = cj.org_id and t.parent_root_job_id = w.parent_root_job_id
                                   and t.state = 'resolved' and ${requestIdFragment(tx, 'cj')} = any(t.awaited)
                   where cj.org_id = w.org_id and cj.id = w.child_job_id
                     and not exists (
                         select 1 from request_result q
                         where q.org_id = cj.org_id and q.request_job_id = ${requestIdFragment(tx, 'cj')}
                     )
               ) as "requestOpen"
        from orchestration_wake w
        join job r on r.org_id = w.org_id and r.id = w.child_root_job_id
        join lateral (select coalesce(c.request_job_id, c.id) as request_id from job c where c.org_id = w.org_id and c.id = w.child_job_id) wc on true
        left join job_pr p on p.org_id = w.org_id and p.root_job_id = w.child_root_job_id
        where w.org_id = ${orgId} and w.parent_root_job_id = ${parentRootId} and w.state = 'pending'
          and ${wakeNotHeld(tx, 'w')}
        order by w.created_at, w.child_job_id
        for update of w skip locked
    `;
    if (wakes.length === 0) return stopped > 0 ? 'dropped' : 'waiting';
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
    const { command, count } = renderWakeCommand(wakes);
    const carried = wakes.slice(0, count);
    const continued = await continueParent(tx, { orgId, parentRootId, command, githubApp });
    switch (continued.kind) {
        case 'created':
            // The continued request may wait itself: its earlier runs told the task above of something that goes on.
            await dropWakesOfRunsBefore(tx, orgId, continued.id);
            await settle(carried, 'delivered', { followUp: continued.id });
            return 'delivered';
        case 'covered':
            await settle(wakes, 'dropped', { reason: 'task_stopped' });
            return 'dropped';
        case 'closed':
            await settle(wakes, 'dropped', { reason: continued.reason });
            return 'dropped';
        case 'busy':
            // A run of the thread is unfinished, or it was asked to stop and has not ended: its wakes wait for it.
            await tx`
                update orchestration_wake set tried_at = now()
                where org_id = ${orgId} and parent_root_job_id = ${parentRootId} and state = 'pending'
            `;
            return 'waiting';
    }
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
                select w.parent_root_job_id from orchestration_wake w
                where w.org_id = ${orgId} and w.state = 'pending' and ${wakeNotHeld(sql, 'w')}
                group by w.parent_root_job_id
                order by max(w.tried_at) nulls first, min(w.created_at), w.parent_root_job_id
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
