import type { Fragment, Sql, TransactionSql } from 'postgres';
import { waitAdvisoryXactLock } from '../pool.js';
import { CallerClaimError } from './caller-claim.js';

/**
 * The orchestration caps (ORCHESTRATION_MAX_DEPTH, ORCHESTRATION_MAX_CHILDREN, ORCHESTRATION_MAX_DESCENDANTS); config.ts
 * reads them. `maxDescendants` absent is `DEFAULT_MAX_DESCENDANTS`.
 */
export interface OrchestrationLimits {
    readonly maxDepth: number;
    readonly maxChildren: number;
    /** Most threads below one top task, at any depth. */
    readonly maxDescendants?: number | undefined;
}

export const DEFAULT_MAX_DESCENDANTS = 100;

export const ORCHESTRATION_DEFAULTS: OrchestrationLimits = {
    maxDepth: 1,
    maxChildren: 10,
    maxDescendants: DEFAULT_MAX_DESCENDANTS,
};

/** A create a task principal asked for broke a structural cap; the route answers 409 naming it. */
export class OrchestrationLimitError extends Error {
    constructor(
        readonly limit: 'depth' | 'children' | 'descendants',
        readonly max: number
    ) {
        super(limitMessage(limit, max));
        this.name = 'OrchestrationLimitError';
    }
}

function limitMessage(limit: 'depth' | 'children' | 'descendants', max: number): string {
    if (limit === 'depth') {
        return `orchestration depth limit reached: a task started by a task may start tasks only ${max} level(s) deep`;
    }
    if (limit === 'children') return `orchestration limit reached: one task may start at most ${max} tasks`;
    return `orchestration limit reached: the tasks below one task may be at most ${max} in all`;
}

/**
 * A create named a parent task whose thread the retention pass has stamped for expiry (`org-retention.ts`): it takes no
 * new child. The route answers it as a follow-up on an expiring task is answered, as a task that does not exist.
 */
export class ParentExpiringError extends Error {
    constructor() {
        super('the task that asked for this one is being deleted');
        this.name = 'ParentExpiringError';
    }
}

/** Longest chain of parent links `topRootOf` walks, as `holdRootsAbove` (caller-claim.ts) does. */
const ANCESTOR_LIMIT = 32;

/**
 * The topmost root above `rootId` (itself when nothing starts it). Every link is confirmed: a missing row, or a chain
 * past `ANCESTOR_LIMIT`, throws a retryable `CallerClaimError`; it is never "this is the top". A task caller holds
 * the roots above it `for share` (`holdCallerClaim`), so the answer cannot change under the create.
 */
async function topRootOf(tx: TransactionSql, orgId: string, rootId: string): Promise<string> {
    let top = rootId;
    for (let walked = 0; ; walked += 1) {
        if (walked === ANCESTOR_LIMIT) throw new CallerClaimError(true);
        const rows = await tx<{ link: string | null }[]>`
            select orchestrator_root_job_id as link from job where org_id = ${orgId} and id = ${top}
        `.catch((e: unknown) => {
            throw new CallerClaimError(true, e);
        });
        if (rows[0] === undefined) throw new CallerClaimError(true);
        const { link } = rows[0];
        if (link === null) return top;
        if (typeof link !== 'string') throw new CallerClaimError(true);
        top = link;
    }
}

/**
 * Refuses a child of `parentRootId` past a cap, in the create transaction and after the idempotent replay check.
 * Lock order: the tree's lock (its topmost root), then the parent's. The parent's serializes concurrent creates of one
 * parent so two cannot both pass the children count; the tree's does the same for the threads below the top, which
 * two parents of one tree share. A parent whose thread is stamped for expiry (`org-retention.ts`) refuses with
 * `ParentExpiringError`.
 */
export async function refuseOrchestrationLimits(
    tx: TransactionSql,
    orgId: string,
    parentRootId: string,
    limits: OrchestrationLimits
): Promise<void> {
    const top = await topRootOf(tx, orgId, parentRootId);
    await waitAdvisoryXactLock(tx, `orchestration:tree:${orgId}:${top}`);
    await waitAdvisoryXactLock(tx, `orchestration:children:${orgId}:${parentRootId}`);
    // A parent the retention pass stamped takes no new child. The root is locked first and the stamp read by a LATER
    // statement: a lock that waited on the stamping transaction keeps the snapshot its own statement started with.
    await tx`select 1 from job where org_id = ${orgId} and id = ${parentRootId} and root_job_id = id for share`;
    const [stamp] = await tx`select 1 from thread_expiry where org_id = ${orgId} and root_job_id = ${parentRootId}`;
    if (stamp) throw new ParentExpiringError();
    const [chain] = await tx<{ depth: number }[]>`
        with recursive chain (id, depth) as (
            select ${parentRootId}::uuid, 0
            union all
            select j.orchestrator_root_job_id, c.depth + 1
            from chain c join job j on j.org_id = ${orgId} and j.id = c.id
            -- The walk stops at the cap: reaching it is already a refusal, so a longer chain is never read.
            where j.orchestrator_root_job_id is not null and c.depth < ${limits.maxDepth}
        )
        select max(depth)::int as depth from chain
    `;
    if (chain!.depth + 1 > limits.maxDepth) throw new OrchestrationLimitError('depth', limits.maxDepth);
    const [count] = await tx<{ n: number }[]>`
        select count(*)::int as n from job
        where org_id = ${orgId} and orchestrator_root_job_id = ${parentRootId} and id = root_job_id
    `;
    if (count!.n >= limits.maxChildren) throw new OrchestrationLimitError('children', limits.maxChildren);
    const maxDescendants = limits.maxDescendants ?? DEFAULT_MAX_DESCENDANTS;
    const [below] = await tx<{ n: number }[]>`select count(*)::int as n from (${subtreeRoots(tx, orgId, top)}) t`;
    if (below!.n >= maxDescendants) throw new OrchestrationLimitError('descendants', maxDescendants);
}

/** `refuseOrchestrationLimits` for a create that may have no parent task: nothing to refuse without one; absent limits are the defaults. */
export async function refuseOrchestrationOf(
    tx: TransactionSql,
    orgId: string,
    parentRootId: string | undefined,
    limits: OrchestrationLimits | undefined
): Promise<void> {
    if (parentRootId === undefined) return;
    await refuseOrchestrationLimits(tx, orgId, parentRootId, limits ?? ORCHESTRATION_DEFAULTS);
}

/** How a task stands to a caller's thread: the thread itself, started by it at any depth, or neither. */
export type SubtreeRelation = 'own' | 'subtree' | 'other';

/**
 * How `jobId` stands to the thread `callerRootId`, by the parent link of its thread's root: any row of a
 * thread is judged as its root. Null when the organization has no such task; a read that fails throws.
 */
export async function subtreeRelation(
    sql: Sql | TransactionSql,
    orgId: string,
    callerRootId: string,
    jobId: string
): Promise<SubtreeRelation | null> {
    const [row] = await sql<{ own: boolean; below: boolean }[]>`
        with recursive chain (id) as (
            select root_job_id from job where org_id = ${orgId} and id = ${jobId}
            -- union, not union all: a link that led back would end the walk instead of repeating it.
            union
            select j.orchestrator_root_job_id
            from chain c join job j on j.org_id = ${orgId} and j.id = c.id
            where j.orchestrator_root_job_id is not null
        )
        select t.root_job_id = ${callerRootId} as own,
               exists (select 1 from chain where id = ${callerRootId}) as below
        from job t where t.org_id = ${orgId} and t.id = ${jobId}
    `;
    if (!row) return null;
    if (row.own) return 'own';
    return row.below ? 'subtree' : 'other';
}

/** The roots `subtreeRelation` answers `subtree` for, as a query (one `id` column) a listing filters by. */
export const subtreeRoots = (sql: Sql | TransactionSql, orgId: string, callerRootId: string): Fragment => sql`
    with recursive subtree (id) as (
        select id from job
        where org_id = ${orgId} and orchestrator_root_job_id = ${callerRootId} and id = root_job_id
        union
        select j.id from subtree s join job j on j.org_id = ${orgId} and j.orchestrator_root_job_id = s.id
        where j.id = j.root_job_id
    )
    select id from subtree
`;
