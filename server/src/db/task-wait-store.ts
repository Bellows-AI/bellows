import { TASK_WAIT_ALL, type TaskWaitAnswer, type TaskWaitMode } from '@factory-ai/core/contract';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import { lockThreadInTx } from './connection-bindings.js';
import { holdCallerClaim, type TaskClaim } from './jobs/caller-claim.js';

/**
 * Durable waits (210, docs/orchestration.md): the registration of a wait by a running coordinator, and the reads and
 * writes the pass that resolves it shares. Only a `request_result` row is an answer; no row, a failed read and a malformed
 * row are all "not yet". Every change of a wait has `where state = 'pending'`.
 */

export type WaitRefusal = 'no-run' | 'unknown' | 'not-asked' | 'not-first' | 'subtask';

/** A registration the request itself got wrong; nothing was written. */
export class WaitRefusedError extends Error {
    constructor(
        readonly reason: WaitRefusal,
        message: string,
        /** The request of which an id is a later run (`not-first`). */
        readonly requestId?: string
    ) {
        super(message);
        this.name = 'WaitRefusedError';
    }
}

export interface RegisterWaitInput {
    orgId: string;
    /** The run that registers, on the claim it holds; the transaction holds it live (`CallerClaimError` when it is not). */
    claim: TaskClaim;
    requestIds: readonly string[];
    mode: TaskWaitMode;
    timeoutSeconds: number;
}

export type RegisteredWait =
    | { result: 'satisfied'; answers: TaskWaitAnswer[] }
    | { result: 'waiting'; waitId: string; deadlineAt: string; answers: TaskWaitAnswer[] };

const ANSWER_STATUSES: readonly string[] = ['succeeded', 'failed', 'dead', 'stopped'];
const ANSWER_STATES: readonly string[] = ['submitted', 'none'];

interface AnswerRow {
    request_id: string;
    task_id: string | null;
    job_found: boolean;
    status: string | null;
    state: string | null;
}

/**
 * The answers of requests, in the order given, from one statement. A request whose first run is not there is `removed`,
 * which the caller decides whether to count: a read that failed throws and never reaches that decision.
 */
export async function readAnswers(
    tx: TransactionSql,
    orgId: string,
    requestIds: readonly string[]
): Promise<TaskWaitAnswer[]> {
    const rows = await tx<AnswerRow[]>`
        select a.id as request_id, r.root_job_id as task_id, r.id is not null as job_found,
               case when ${stoppedWhileWaiting(tx, 'q.org_id', 'a.id')} then 'stopped' else q.status end as status,
               q.state
        from unnest(${requestIds as string[]}::uuid[]) with ordinality as a (id, n)
        left join job r on r.org_id = ${orgId} and r.id = a.id
        left join request_result q on q.org_id = ${orgId} and q.request_job_id = a.id
        order by a.n
    `;
    return rows.map((row) => {
        if (!row.job_found) {
            return { requestId: row.request_id, taskId: null, answered: true, status: null, state: 'removed' };
        }
        const answered =
            row.status !== null &&
            row.state !== null &&
            ANSWER_STATUSES.includes(row.status) &&
            ANSWER_STATES.includes(row.state);
        return {
            requestId: row.request_id,
            taskId: row.task_id,
            answered,
            status: answered ? (row.status as TaskWaitAnswer['status']) : null,
            state: answered ? (row.state as TaskWaitAnswer['state']) : null,
        };
    });
}

/** The condition of a wait on its answers: `all` needs every request answered, `any` at least one. */
export const isMet = (mode: TaskWaitMode, answers: readonly TaskWaitAnswer[]): boolean =>
    mode === TASK_WAIT_ALL ? answers.every((a) => a.answered) : answers.some((a) => a.answered);

/**
 * Marks the pending wakes (189) of a parent for runs of the given requests as delivered with `followUpId`: the run that
 * was told of them. A wake is used up only by a run that was told of it.
 */
export async function deliverWakesOf(
    tx: TransactionSql,
    {
        orgId,
        parentRootId,
        requestIds,
        followUpId,
    }: { orgId: string; parentRootId: string; requestIds: readonly string[]; followUpId: string }
): Promise<void> {
    if (requestIds.length === 0) return;
    await tx`
        update orchestration_wake w set state = 'delivered', follow_up_job_id = ${followUpId}, settled_at = now()
        from job c
        where w.org_id = ${orgId} and w.parent_root_job_id = ${parentRootId} and w.state = 'pending'
          and c.org_id = w.org_id and c.id = w.child_job_id
          and coalesce(c.request_job_id, c.id) = any(${requestIds as string[]}::uuid[])
    `;
}

/** Cancels the pending wait of `requestId`, if there is one. */
async function replacePending(tx: TransactionSql, orgId: string, requestId: string): Promise<void> {
    await tx`
        update task_wait set state = 'cancelled', cancel_reason = 'replaced', settled_at = now()
        where org_id = ${orgId} and request_job_id = ${requestId} and state = 'pending'
    `;
}

interface CheckedRow {
    id: string;
    request_job_id: string | null;
    request_parent_root_job_id: string | null;
    first_parent_root_job_id: string | null;
    subtask: boolean;
}

/** Each id must be the first run of a request the caller's thread asked. The first that is not names why. */
async function refuseUnaskable(
    tx: TransactionSql,
    orgId: string,
    callerRootId: string,
    requestIds: readonly string[]
): Promise<void> {
    const rows = await tx<CheckedRow[]>`
        select j.id, j.request_job_id, j.request_parent_root_job_id,
               f.request_parent_root_job_id as first_parent_root_job_id,
               r.source_root_job_id is not null as subtask
        from job j
        join job r on r.org_id = j.org_id and r.id = j.root_job_id
        left join job f on f.org_id = j.org_id and f.id = j.request_job_id
        where j.org_id = ${orgId} and j.id = any(${requestIds as string[]}::uuid[])
    `;
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of requestIds) {
        const row = byId.get(id);
        if (!row) throw new WaitRefusedError('unknown', `${id} is not a request of this organization`);
        // A later run is judged by the request it continues: another thread's request is nobody's to name.
        const askedBy = row.request_job_id === null ? row.request_parent_root_job_id : row.first_parent_root_job_id;
        if (askedBy !== callerRootId) throw new WaitRefusedError('not-asked', `${id} was not asked by this task`);
        if (row.request_job_id !== null) {
            throw new WaitRefusedError(
                'not-first',
                `${id} is a later run of the request ${row.request_job_id}: wait for ${row.request_job_id}`,
                row.request_job_id
            );
        }
        if (row.subtask) {
            throw new WaitRefusedError('subtask', `${id} is a subtask: it ends with this run, use wait_task`);
        }
    }
}

/**
 * Registers a wait in the caller's transaction. In this order: the caller's claim (the transaction's first statement,
 * which also holds every root above), the caller's own root `for no key update nowait` as `publishInTx` takes it, the thread
 * lock, the checks, then the writes. A root in use throws Postgres' `55P03`: the caller retries the whole transaction.
 *
 * The pending wait of the caller's own request is replaced, whichever way this call ends. When the condition is already
 * met, nothing is stored: the answers are returned, and the pending wakes of the answered requests are delivered with the
 * caller's own run, which was just told of them. Otherwise the wait is stored.
 */
export async function registerWaitInTx(tx: TransactionSql, input: RegisterWaitInput): Promise<RegisteredWait> {
    const { orgId, claim, requestIds } = input;
    await holdCallerClaim(tx, orgId, claim);
    const [caller] = await tx<{ root_job_id: string; request_id: string; is_replay: boolean }[]>`
        select root_job_id, coalesce(request_job_id, id) as request_id, is_replay
        from job where org_id = ${orgId} and id = ${claim.jobId}
    `;
    if (!caller) throw new WaitRefusedError('no-run', 'the run is gone');
    if (caller.is_replay) throw new WaitRefusedError('no-run', 'a replay waits for nothing');
    const locked = await tx`
        select id from job
        where org_id = ${orgId} and id = ${caller.root_job_id}
          and not exists (select 1 from thread_expiry e where e.org_id = job.org_id and e.root_job_id = job.id)
        for no key update nowait
    `;
    if (locked.length === 0) throw new WaitRefusedError('no-run', 'the thread is gone');
    await lockThreadInTx(tx, caller.root_job_id);
    await refuseUnaskable(tx, orgId, caller.root_job_id, requestIds);
    await replacePending(tx, orgId, caller.request_id);
    const answers = await readAnswers(tx, orgId, requestIds);
    if (isMet(input.mode, answers)) {
        await deliverWakesOf(tx, {
            orgId,
            parentRootId: caller.root_job_id,
            requestIds: answers.filter((a) => a.answered).map((a) => a.requestId),
            followUpId: claim.jobId,
        });
        return { result: 'satisfied', answers };
    }
    const [row] = await tx<{ id: string; deadline_at: Date }[]>`
        with t as (select clock_timestamp() as now)
        insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, created_at, deadline_at)
        select ${orgId}, ${caller.root_job_id}, ${claim.jobId}, ${caller.request_id}, ${requestIds as string[]}::uuid[],
               ${input.mode}, t.now, t.now + ${input.timeoutSeconds} * interval '1 second'
        from t
        returning id, deadline_at
    `;
    if (!row) throw new Error('the wait was not stored');
    return { result: 'waiting', waitId: row.id, deadlineAt: row.deadline_at.toISOString(), answers };
}

export type CancelReason = 'stopped' | 'closed' | 'replaced';

/**
 * Cancels every pending wait of a thread, in the caller's transaction: a stop or an archive of the thread ends what it
 * waited for. Answers how many it cancelled; the results of their requests are left to the pass over leftovers.
 */
export async function cancelWaitsInTx(
    tx: TransactionSql,
    { orgId, rootId, reason }: { orgId: string; rootId: string; reason: CancelReason }
): Promise<number> {
    const cancelled = await tx`
        update task_wait set state = 'cancelled', cancel_reason = ${reason}, settled_at = now()
        where org_id = ${orgId} and parent_root_job_id = ${rootId} and state = 'pending'
        returning id
    `;
    return cancelled.length;
}

/** Whether a thread has a pending wait: it is waiting, not finished. */
export async function hasPendingWait(tx: TransactionSql, orgId: string, rootId: string): Promise<boolean> {
    const [row] = await tx<{ waiting: boolean }[]>`
        select exists (
            select 1 from task_wait where org_id = ${orgId} and parent_root_job_id = ${rootId} and state = 'pending'
        ) as waiting
    `;
    if (typeof row?.waiting !== 'boolean') throw new Error('the pending wait read returned no answer');
    return row.waiting;
}

/**
 * True for a request (the column or expression `request`) one of whose waits was cancelled as `stopped`: the task was
 * stopped while it waited. No run changed its status, so the recorded status of its last run says what it did, and this
 * says what became of the request: whichever run wrote the answer. The one rule `read_result`, the thread read
 * (`get_task_result`, `wait_task`), the follow-up of a wait and the line of a wake ask.
 */
export function stoppedWhileWaiting(q: Sql | TransactionSql, org: string, request: string): Fragment {
    return q`exists (
        select 1 from task_wait sw
        where sw.org_id = ${q.unsafe(org)} and sw.request_job_id = ${q.unsafe(request)}
          and sw.state = 'cancelled' and sw.cancel_reason = 'stopped'
    )`;
}

/**
 * Drops the pending wakes (189) of the runs of a request, which told the task above that something ended that now goes
 * on: a run that only registered a wait, once the request has another run. `whileWaiting`: only while the request still
 * has a pending wait (a run that starts without ending the wait); otherwise always (the wait just resolved). The roots
 * above are held by the caller (`derivedState`, `holdCallerClaim`).
 */
export async function dropWakesOfRequest(
    tx: TransactionSql,
    { orgId, requestId, whileWaiting }: { orgId: string; requestId: string; whileWaiting: boolean }
): Promise<void> {
    await tx`
        update orchestration_wake w set state = 'dropped', settled_at = now()
        from job c
        where w.org_id = ${orgId} and w.state = 'pending'
          and c.org_id = w.org_id and c.id = w.child_job_id
          and coalesce(c.request_job_id, c.id) = ${requestId}
          and (not ${whileWaiting}::boolean or exists (
              select 1 from task_wait t where t.org_id = w.org_id and t.state = 'pending' and t.request_job_id = ${requestId}
          ))
    `;
}

/** `dropWakesOfRequest` for the request a newly started run belongs to, while that request still waits. */
export async function dropWakesOfRunsBefore(tx: TransactionSql, orgId: string, runId: string): Promise<void> {
    const [run] = await tx<{ request_id: string }[]>`
        select coalesce(request_job_id, id) as request_id from job where org_id = ${orgId} and id = ${runId}
    `;
    if (!run) throw new Error('the run that continues a request was not found');
    await dropWakesOfRequest(tx, { orgId, requestId: run.request_id, whileWaiting: true });
}
