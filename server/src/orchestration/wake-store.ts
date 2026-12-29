import type { Sql, TransactionSql } from 'postgres';
import { lockThreadRootInTx } from '../db/connection-bindings.js';
import { followUpInTx } from '../db/jobs/job-store-thread-actions.js';
import { renderWakeCommand, type SettledChild } from './wake-command.js';

/** The org's orchestration wakes (189): a parent's pending wakes become one follow-up once its thread is idle. */
export interface OrchestrationWakeStore {
    deliver(maxParents: number): Promise<{ delivered: number; waiting: number; dropped: number }>;
}

type WakeRow = SettledChild & { childJobId: string; claimSeq: string };

async function deliverParent(
    tx: TransactionSql,
    { orgId, parentRootId, githubApp }: { orgId: string; parentRootId: string; githubApp: boolean }
): Promise<'delivered' | 'waiting' | 'dropped'> {
    // Lock order root → thread → wakes, the order a thread removal takes (root, then the cascade to its wakes), so the
    // newest run read below cannot move under us. False: the root is gone, and its wakes went with it (FK cascade).
    if (!(await lockThreadRootInTx(tx, orgId, parentRootId))) return 'waiting';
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
    if (wakes.length === 0) return 'waiting';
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
            for (const { parent_root_job_id: parentRootId } of parents) {
                const outcome = await sql.begin((tx) => deliverParent(tx, { orgId, parentRootId, githubApp }));
                tally[outcome] += 1;
            }
            return tally;
        },
    };
}
