import type { Fragment, Sql, TransactionSql } from 'postgres';
import type { JobStoreContext } from './job-store-context.js';
import type { JobStatus, JobWaitingFor } from './job-store-job-types.js';
import type { JobThreadFacts } from '../lease-types.js';
import { requestIdFragment, subtaskUnfinishedFragment, terminalFragment } from './job-store-sql-fragments.js';
import { hasPendingWait, stoppedWhileWaiting } from '../task-wait-store.js';
import { threadRests } from './caller-claim.js';

/**
 * Whether a verdict's workflow walk ends here: `threadRests`, or the thread has a pending wait for tasks it started. That
 * run ended to wait, not because the work is done: the next step comes from the continuation's verdict, an off-graph run as
 * after a person's follow-up. Thread-wide, read under the thread's lock; a read that fails throws and rolls the verdict back.
 */
export async function workflowHalts(
    tx: TransactionSql,
    run: { orgId: string; rootJobId: string; completedId: string }
): Promise<boolean> {
    return (await threadRests(tx, run)) || (await hasPendingWait(tx, run.orgId, run.rootJobId));
}

const LIVE_STATUSES: readonly JobStatus[] = ['queued', 'running'];

/**
 * True when the awaited request `awaited` (a column) of the wait aliased `wait` has its result, or its first run is gone:
 * a removed request counts as answered, as `readAnswers` counts it.
 */
export function awaitedAnsweredFragment(q: Sql | TransactionSql, wait: string, awaited: string): Fragment {
    return q`(exists (select 1 from request_result q where q.org_id = ${q.unsafe(wait)}.org_id and q.request_job_id = ${q.unsafe(awaited)})
        or not exists (select 1 from job r where r.org_id = ${q.unsafe(wait)}.org_id and r.id = ${q.unsafe(awaited)}))`;
}

/** The pending waits of a thread (210), oldest first, with how many of the requests each names have their results. */
export async function waitingForOf(ctx: JobStoreContext, rootJobId: string): Promise<JobWaitingFor[]> {
    const rows = await ctx.sql<
        {
            id: string;
            request_job_id: string;
            mode: 'all' | 'any';
            deadline_at: Date;
            expected: number;
            answered: number;
        }[]
    >`
        select t.id, t.request_job_id, t.mode, t.deadline_at, cardinality(t.awaited)::int as expected,
               (select count(*) from unnest(t.awaited) as a (id) where ${awaitedAnsweredFragment(ctx.sql, 't', 'a.id')})::int as answered
        from task_wait t
        where t.org_id = ${ctx.orgId} and t.parent_root_job_id = ${rootJobId} and t.state = 'pending'
        order by t.created_at, t.id
    `;
    return rows.map((row) => ({
        waitId: row.id,
        requestId: row.request_job_id,
        answered: row.answered,
        expected: row.expected,
        mode: row.mode,
        deadlineAt: row.deadline_at.toISOString(),
    }));
}

/** True while the thread whose root id the column `root` holds has a pending wait for others (210): it waits, it has not finished. */
export function threadWaitsFragment(q: Sql | TransactionSql, orgId: string, root: string): Fragment {
    return q`exists (
        select 1 from task_wait tw
        where tw.org_id = ${orgId} and tw.parent_root_job_id = ${q.unsafe(root)} and tw.state = 'pending'
    )`;
}

/** True while the request of the run aliased `run` waits for others (210): a run that only registered the wait is not settled. */
export function requestWaitsFragment(q: Sql | TransactionSql, orgId: string, run: string): Fragment {
    return q`exists (
        select 1 from task_wait tw
        where tw.org_id = ${orgId} and tw.state = 'pending' and tw.request_job_id = ${requestIdFragment(q, run)}
    )`;
}

/**
 * The thread facts of every ROOT id among `ids`, in the one round trip the lease lookup
 * already makes. The newest attempt is the thread's newest row at its current claim sequence; a stream
 * of it with chunks and no manifest, or a `partial` manifest, is an artifact still pending.
 */
export async function threadFactsOf(
    ctx: JobStoreContext,
    ids: readonly string[]
): Promise<Map<string, JobThreadFacts>> {
    const { sql, orgId } = ctx;
    const rows = await sql<
        {
            id: string;
            live: boolean;
            claimed_id: string | null;
            claimed_seq: string | null;
            last_status: JobStatus | null;
            last_finished_at: Date | null;
            pending: boolean | null;
            on_last: boolean | null;
            checkpoint_truncated: boolean | null;
            checkpoint_finalized_at: Date | null;
            last_manifest_at: Date | null;
        }[]
    >`
        select r.id, r.checkpoint_truncated, r.checkpoint_finalized_at,
               (exists (select 1 from job t where t.org_id = r.org_id and t.root_job_id = r.id
                        and t.status in ('queued', 'running')) or ${subtaskUnfinishedFragment(sql, 'r')} or ${threadWaitsFragment(sql, orgId, 'r.id')}) as live,
               claimed.id::text as claimed_id, claimed.claim_seq as claimed_seq, last.status as last_status, last.finished_at as last_finished_at,
               (select max(m.created_at) from artifact_manifest m
                where m.org_id = r.org_id and m.job_id = last.id::text and m.claim_seq = last.claim_seq) as last_manifest_at,
               (r.checkpoint_job_id = last.id::text and r.checkpoint_claim_seq = last.claim_seq) as on_last,
               (exists (select 1 from artifact_chunk c
                        where c.org_id = r.org_id and c.root_job_id = r.id::text
                          and c.job_id = last.id::text and c.claim_seq = last.claim_seq
                          and not exists (select 1 from artifact_manifest m
                                          where m.org_id = c.org_id and m.member_id = c.member_id
                                            and m.root_job_id = c.root_job_id and m.job_id = c.job_id
                                            and m.claim_seq = c.claim_seq and m.executor = c.executor
                                            and m.session_id = c.session_id and m.stream = c.stream))
                or exists (select 1 from artifact_manifest m
                           where m.org_id = r.org_id and m.root_job_id = r.id::text
                             and m.job_id = last.id::text and m.claim_seq = last.claim_seq
                             and m.state = 'partial')) as pending
        from job r
        left join lateral (
            select t.id, t.status, t.finished_at, t.claim_seq from job t
            where t.org_id = r.org_id and t.root_job_id = r.id
            order by t.created_at desc, t.id desc limit 1
        ) last on true
        left join lateral (
            select t.id, t.claim_seq from job t
            where t.org_id = r.org_id and t.root_job_id = r.id and t.claim_seq >= 1
            order by t.created_at desc, t.id desc limit 1
        ) claimed on true
        where r.org_id = ${orgId} and r.id = any(${[...ids]}::uuid[]) and r.root_job_id = r.id
    `;
    // The thread is idle from its newest finalize: the attempt, its checkpoint, or a manifest that landed late.
    const latestOf = (row: (typeof rows)[number]): Date =>
        new Date(
            Math.max(
                row.last_finished_at?.getTime() ?? 0,
                row.checkpoint_finalized_at?.getTime() ?? 0,
                row.last_manifest_at?.getTime() ?? 0
            )
        );
    return new Map(
        rows.map((row) => {
            const finalized = row.last_status !== null && !LIVE_STATUSES.includes(row.last_status);
            const pointed = row.checkpoint_finalized_at !== null;
            let checkpoint: JobThreadFacts['checkpoint'] = 'none';
            if (pointed && row.on_last === true) checkpoint = row.checkpoint_truncated ? 'truncated' : 'complete';
            return [
                row.id,
                {
                    live: row.live,
                    lastFinalizedAt: finalized && row.last_finished_at ? latestOf(row).toISOString() : null,
                    artifactsComplete: row.pending === false,
                    checkpoint,
                    checkpointFinalizedAt: row.checkpoint_finalized_at?.toISOString() ?? null,
                    lastJobId: row.claimed_id,
                    lastClaimSeq: row.claimed_seq === null ? null : Number(row.claimed_seq),
                },
            ];
        })
    );
}

/**
 * The status a detail read answers for a run (`job` is the table alias): the newest run of the thread of a request that was
 * stopped while it waited reads `stopped`, though no run changed its status (210). The same rule as `read_result`.
 */
export function readStatusFragment(q: Sql | TransactionSql): Fragment {
    return q`case when ${terminalFragment(q, 'job.status')} and job.status <> 'stopped'
                       and not exists (
                           select 1 from job n
                           where n.org_id = job.org_id and n.root_job_id = job.root_job_id and n.review_of is null
                             and (n.created_at, n.id) > (job.created_at, job.id))
                       and ${stoppedWhileWaiting(q, 'job.org_id', 'coalesce(job.request_job_id, job.id)')}
                  then 'stopped' else job.status end`;
}
