import type { Fragment, Sql, TransactionSql } from 'postgres';
import { CallerClaimError, derivedState } from '../db/jobs/caller-claim.js';
import { followUpInTx } from '../db/jobs/job-store-thread-actions.js';

/**
 * What a continuation of a parent thread came to: `created` (the follow-up's id), `busy` (a run of the thread is
 * unfinished, or the parent was asked to stop and has not ended: the caller tries again), `closed` (the thread is done
 * or archived: nothing starts, ever) or `covered` (a stop above covers the thread: nothing derived may start).
 */
export type Continuation =
    | { readonly kind: 'created'; readonly id: string }
    | { readonly kind: 'busy' }
    | { readonly kind: 'closed'; readonly reason: 'task_done' | 'task_archived' }
    | { readonly kind: 'covered' };

/**
 * Continues a coordinator's thread with one follow-up the board makes by itself (an orchestration wake, a resolved
 * wait): reads the thread's newest run and owner, asks `derivedState`, and calls `followUpInTx`. The caller holds the
 * thread's root lock (`lockThreadRootInTx`) and decides what to settle from the answer. Throws on anything it could not
 * confirm: a thread with no run, a continued run that is not there, a refusal that is no confirmed close. A thrown
 * error rolls the caller's transaction back, so nothing is left half done.
 *
 * `continuesRunId`: the run whose request and asker the new run continues. Without it, the newest run's. After a
 * person's follow-up made meanwhile, that is another request, and the one that waits would end as `none`.
 */
export async function continueParent(
    tx: TransactionSql,
    input: {
        orgId: string;
        parentRootId: string;
        command: string;
        githubApp: boolean;
        continuesRunId?: string | undefined;
    }
): Promise<Continuation> {
    const { orgId, parentRootId, command, githubApp, continuesRunId } = input;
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
    if (continuesRunId !== undefined) {
        const found = await tx`select 1 from job where org_id = ${orgId} and id = ${continuesRunId}`;
        if (found.length === 0) throw new Error('the run a continuation continues was not found: left pending');
    }
    // A coordinator a stop above covers starts nothing: the follow-up would derive from it. One that was only asked to
    // stop keeps waiting. The roots above are held first, so a stop not yet committed is a busy root and the caller
    // tries again on the next pass.
    const state = await derivedState(tx, orgId, parent.head_id);
    if (state === 'covered') return { kind: 'covered' };
    if (state === 'asked') return { kind: 'busy' };
    const created = await followUpInTx(tx, {
        orgId,
        parentId: parent.head_id,
        command,
        createdBy: parent.owner,
        githubApp,
        continuation: true,
        continuesRunId,
    });
    if (typeof created !== 'string') return { kind: 'created', id: created.id };
    if (created === 'not_finished') return { kind: 'busy' };
    // Only a confirmed closed thread ends anything. The parent was locked and read above, so `missing` is a broken
    // read and `forbidden` an unproven refusal: both roll back and leave the caller's rows pending for the next pass.
    if (created === 'task_done' || created === 'task_archived') return { kind: 'closed', reason: created };
    throw new Error(`the continuation answered ${created}, which is not a confirmed close: left pending`);
}

/**
 * True when a `task_stop` (200) of the thread's root, or of any root above it, has `stopped_at >= since`: a stop that
 * came after `since` ends what was started before it. The chain of `dropStoppedWakes`; `coveredRun` looks only
 * strictly above. An answer that is not a boolean throws: it is never "no stop". `since` as text keeps the
 * microseconds a database time has and a Date has not.
 */
export async function stoppedSince(
    tx: TransactionSql,
    { orgId, rootId, since }: { orgId: string; rootId: string; since: Date | string }
): Promise<boolean> {
    const rows = await tx<{ stopped: boolean }[]>`
        select ${stoppedSinceFragment(tx, orgId, tx`${rootId}::uuid`, tx`${since}::timestamptz`)} as stopped
    `;
    const stopped = rows[0]?.stopped;
    if (typeof stopped !== 'boolean') throw new CallerClaimError(true);
    return stopped;
}

/**
 * `stoppedSince` as a condition for a query: a stop (`task_stop`) of the root `root` or of one above it has `stopped_at >= since`.
 * `root` and `since` are SQL expressions, so the wait pass asks it of every pending wait in one statement.
 */
export function stoppedSinceFragment(
    q: Sql | TransactionSql,
    orgId: string,
    root: Fragment,
    since: Fragment
): Fragment {
    return q`exists (
        with recursive chain(id) as (
            select ${root}
            union
            select j.orchestrator_root_job_id
            from chain join job j on j.org_id = ${orgId} and j.id = chain.id
            where j.orchestrator_root_job_id is not null
        )
        select 1 from chain join task_stop s on s.org_id = ${orgId} and s.root_job_id = chain.id
        where s.stopped_at >= ${since}
    )`;
}
