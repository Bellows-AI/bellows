import { type TaskWaitAnswer, type TaskWaitMode } from '@factory-ai/core/contract';
import type { Sql, TransactionSql } from 'postgres';
import { lockThreadRootInTx } from '../db/connection-bindings.js';
import { isBusy } from '../db/jobs/caller-claim.js';
import { deliverWakesOf, isMet, readAnswers } from '../db/task-wait-store.js';
import { logger } from '../log.js';
import { continueParent, stoppedSince } from './continue-parent.js';
import { renderWaitCommand, type WaitHow } from './wait-command.js';

/**
 * The pass that resolves durable waits (210, docs/orchestration.md): every pending wait is compared with the recorded
 * results (`request_result`), never with a notification, and ends in one continuation of its coordinator, or is cancelled.
 * Safe on every replica: each wait is one transaction that locks the parent's root and then the wait row, and re-reads
 * everything under the lock, so two replicas make one follow-up. Like the cascades it keeps to a time budget, takes the
 * least recently tried first and marks a wait tried first, in a statement of its own, so waits that always fail never hold
 * the first places of every pass.
 */
export interface TaskWaitStore {
    /** One pass: tries at most `max` pending waits. One that fails is logged, holds back no other, and is reported at the end. */
    resolve(max: number): Promise<WaitTally>;
}

export interface WaitTally {
    resolved: number;
    cancelled: number;
    /** Left pending: the condition is not met, or the parent still runs, or a root above was busy. */
    waiting: number;
}

/** Waits tried per pass; the rest waits for the next one. */
export const WAITS_PER_PASS = 25;
/** The time one pass spends on waits; what is left keeps its place for the next pass. */
export const WAIT_PASS_BUDGET_MS = 10_000;

type Cancel = 'stopped' | 'closed';
type Outcome = 'resolved' | { cancelled: Cancel } | 'waiting';

interface WaitRow {
    id: string;
    parent_job_id: string;
    request_job_id: string;
    awaited: string[];
    mode: TaskWaitMode;
    due: boolean;
}

/** `where state = 'pending'`: every change of a wait asks it, so a wait is ended once. */
async function cancel(tx: TransactionSql, orgId: string, id: string, reason: Cancel): Promise<void> {
    await tx`
        update task_wait set state = 'cancelled', cancel_reason = ${reason}, settled_at = now()
        where org_id = ${orgId} and id = ${id} and state = 'pending'
    `;
}

/** Whether the thread was marked done or archived. A read that is not a boolean throws: it is never "open". */
async function isClosed(tx: TransactionSql, orgId: string, rootId: string): Promise<boolean> {
    const [row] = await tx<{ closed: boolean }[]>`
        select exists (
            select 1 from job m
            where m.org_id = ${orgId} and m.root_job_id = ${rootId} and (m.done_at is not null or m.archived_at is not null)
        ) as closed
    `;
    if (typeof row?.closed !== 'boolean') throw new Error('the thread closed read returned no answer');
    return row.closed;
}

async function resolveOne(
    tx: TransactionSql,
    {
        orgId,
        waitId,
        parentRootId,
        githubApp,
    }: { orgId: string; waitId: string; parentRootId: string; githubApp: boolean }
): Promise<Outcome | 'gone'> {
    // The root first, as `deliverParent` takes it: a wait and a delivery never decide at the same time.
    if (!(await lockThreadRootInTx(tx, orgId, parentRootId))) return 'gone';
    const [wait] = await tx<(WaitRow & { created_at: string })[]>`
        select id, parent_job_id, request_job_id, awaited, mode, created_at::text as created_at, clock_timestamp() >= deadline_at as due
        from task_wait where org_id = ${orgId} and id = ${waitId} and state = 'pending'
        for update
    `;
    if (!wait) return 'gone';
    // A stop that an older replica took without cancelling the wait is caught here.
    if (await stoppedSince(tx, { orgId, rootId: parentRootId, since: wait.created_at })) {
        await cancel(tx, orgId, wait.id, 'stopped');
        return { cancelled: 'stopped' };
    }
    // Before any answer is read: a finished thread would be kept from expiry for up to seven days.
    if (await isClosed(tx, orgId, parentRootId)) {
        await cancel(tx, orgId, wait.id, 'closed');
        return { cancelled: 'closed' };
    }
    const answers = await readAnswers(tx, orgId, wait.awaited);
    const how: WaitHow | null = isMet(wait.mode, answers) ? 'complete' : wait.due ? 'timeout' : null;
    if (how === null) return 'waiting';
    const continued = await continueParent(tx, {
        orgId,
        parentRootId,
        command: renderWaitCommand(how, wait.mode, answers),
        githubApp,
        continuesRunId: wait.parent_job_id,
    });
    switch (continued.kind) {
        case 'busy':
            return 'waiting';
        case 'covered':
            await cancel(tx, orgId, wait.id, 'stopped');
            return { cancelled: 'stopped' };
        case 'closed':
            await cancel(tx, orgId, wait.id, 'closed');
            return { cancelled: 'closed' };
        case 'created':
            await settleResolved(tx, { orgId, parentRootId, wait, how, answers, followUpId: continued.id });
            return 'resolved';
    }
}

/** The wait is resolved with its continuation, and the wakes it makes redundant are settled in the same transaction. */
async function settleResolved(
    tx: TransactionSql,
    input: {
        orgId: string;
        parentRootId: string;
        wait: WaitRow;
        how: WaitHow;
        answers: readonly TaskWaitAnswer[];
        followUpId: string;
    }
): Promise<void> {
    const { orgId, parentRootId, wait, how, answers, followUpId } = input;
    const resolved = await tx`
        update task_wait set state = 'resolved', how = ${how}, settled_at = now(), continuation_job_id = ${followUpId}
        where org_id = ${orgId} and id = ${wait.id} and state = 'pending'
        returning id
    `;
    // The wait is locked and was pending: another outcome is a broken read. Roll back, the next pass asks again.
    if (resolved.length !== 1) throw new Error('the wait was not pending under its lock: left pending');
    await deliverWakesOf(tx, {
        orgId,
        parentRootId,
        requestIds: answers.filter((a) => a.answered).map((a) => a.requestId),
        followUpId,
    });
    // The runs of the waiting request told the task above that something ended, which now goes on.
    await tx`
        update orchestration_wake w set state = 'dropped', settled_at = now()
        from job c
        where w.org_id = ${orgId} and w.state = 'pending'
          and c.org_id = w.org_id and c.id = w.child_job_id
          and coalesce(c.request_job_id, c.id) = ${wait.request_job_id}
    `;
}

export function createTaskWaitStore({
    sql,
    orgId,
    ready,
    githubApp,
    passBudgetMs = WAIT_PASS_BUDGET_MS,
    now = Date.now,
}: {
    sql: Sql;
    orgId: string;
    ready?: Promise<unknown> | undefined;
    githubApp: boolean;
    /** The time one `resolve` works before it leaves the rest for the next pass. */
    passBudgetMs?: number;
    /** The clock the budget reads. */
    now?: () => number;
}): TaskWaitStore {
    const log = logger('orchestration');
    /** One wait: marked tried first, in a statement of its own, then resolved in a transaction of its own. */
    async function tryOne(id: string, parentRootId: string, tally: WaitTally): Promise<void> {
        // Whatever comes of the resolve: one that throws rolls its transaction back, and waits that always fail would
        // keep the first places of every pass.
        await sql`
            update task_wait set tried_at = clock_timestamp()
            where org_id = ${orgId} and id = ${id} and state = 'pending'
        `;
        const outcome = await sql.begin((tx) => resolveOne(tx, { orgId, waitId: id, parentRootId, githubApp }));
        if (outcome === 'resolved') tally.resolved += 1;
        else if (outcome === 'waiting') tally.waiting += 1;
        else if (outcome !== 'gone') tally.cancelled += 1;
    }

    return {
        async resolve(max) {
            await ready;
            // The least recently tried first. Only a list: everything is read again under the lock.
            const picked = await sql<{ id: string; parent_root_job_id: string }[]>`
                select id, parent_root_job_id from task_wait
                where org_id = ${orgId} and state = 'pending'
                order by tried_at nulls first, created_at, id
                limit ${max}
            `;
            const tally: WaitTally = { resolved: 0, cancelled: 0, waiting: 0 };
            const deadline = now() + passBudgetMs;
            let failure: { error: unknown } | undefined;
            for (const { id, parent_root_job_id: parentRootId } of picked) {
                // The budget is spent: what is left keeps its place at the front of the next pass.
                if (now() >= deadline) break;
                try {
                    await tryOne(id, parentRootId, tally);
                } catch (e) {
                    // A root above is busy (a stop in flight): nothing was written and the next pass asks again.
                    if (isBusy(e)) {
                        tally.waiting += 1;
                        continue;
                    }
                    log.error({ orgId, waitId: id, err: e }, 'a wait could not be resolved');
                    failure ??= { error: e };
                }
            }
            if (failure) throw failure.error;
            return tally;
        },
    };
}
