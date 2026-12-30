import type { Fragment, Sql, TransactionSql } from 'postgres';
import { waitAdvisoryXactLock } from '../pool.js';

/** The orchestration caps (ORCHESTRATION_MAX_DEPTH, ORCHESTRATION_MAX_CHILDREN); config.ts reads them. */
export interface OrchestrationLimits {
    readonly maxDepth: number;
    readonly maxChildren: number;
}

/** The caps, and whether the depth is checked: a subtask counts as a child and not toward the depth (R12). */
export type OrchestrationCheck = OrchestrationLimits & { checkDepth?: boolean };

export const ORCHESTRATION_DEFAULTS: OrchestrationLimits = { maxDepth: 1, maxChildren: 10 };

/** A create a task principal asked for broke a structural cap; the route answers 409 naming it. */
export class OrchestrationLimitError extends Error {
    constructor(
        readonly limit: 'depth' | 'children',
        readonly max: number
    ) {
        super(
            limit === 'depth'
                ? `orchestration depth limit reached: a task started by a task may start tasks only ${max} level(s) deep`
                : `orchestration limit reached: one task may start at most ${max} tasks`
        );
        this.name = 'OrchestrationLimitError';
    }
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

/**
 * Refuses a child of `parentRootId` past either cap, in the create transaction and after the idempotent replay check.
 * The advisory lock serializes concurrent creates of one parent, so two cannot both pass the count. A parent whose
 * thread is stamped for expiry (`org-retention.ts`) refuses with `ParentExpiringError`.
 */
export async function refuseOrchestrationLimits(
    tx: TransactionSql,
    orgId: string,
    parentRootId: string,
    limits: OrchestrationCheck
): Promise<void> {
    await waitAdvisoryXactLock(tx, `orchestration:children:${orgId}:${parentRootId}`);
    // A parent the retention pass stamped takes no new child. The root is locked first and the stamp read by a LATER
    // statement: a lock that waited on the stamping transaction keeps the snapshot its own statement started with.
    await tx`select 1 from job where org_id = ${orgId} and id = ${parentRootId} and root_job_id = id for share`;
    const [stamp] = await tx`select 1 from thread_expiry where org_id = ${orgId} and root_job_id = ${parentRootId}`;
    if (stamp) throw new ParentExpiringError();
    // A subtask counts as a child and not toward the depth (R12): a task a coordinator started may have its change reviewed.
    if (limits.checkDepth !== false) {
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
    }
    const [count] = await tx<{ n: number }[]>`
        select count(*)::int as n from job
        where org_id = ${orgId} and orchestrator_root_job_id = ${parentRootId} and id = root_job_id
    `;
    if (count!.n >= limits.maxChildren) throw new OrchestrationLimitError('children', limits.maxChildren);
}

/** `refuseOrchestrationLimits` for a create that may have no parent task: nothing to refuse without one; absent limits are the defaults. */
export async function refuseOrchestrationOf(
    tx: TransactionSql,
    orgId: string,
    parentRootId: string | undefined,
    limits: OrchestrationCheck | undefined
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

/**
 * The subtask columns of a create (204): the thread whose volume it reads, the run that asked for it, and the caps it
 * answers to: a subtask counts as a child and not toward the depth.
 */
export function subtaskColumns(
    target: { sourceRootJobId?: string | undefined; callerClaim?: { jobId: string } | undefined },
    orchestration: OrchestrationLimits | undefined
) {
    const source = target.sourceRootJobId ?? null;
    const limits = { ...(orchestration ?? ORCHESTRATION_DEFAULTS), checkDepth: source === null };
    return { source, askedBy: target.callerClaim?.jobId ?? null, limits };
}
