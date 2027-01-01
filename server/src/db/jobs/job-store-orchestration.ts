import { ORCHESTRATION_ANCESTOR_LIMIT } from '@factory-ai/core/contract';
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
    /** Most tokens the threads of one tree may have used before a task caller's new work is refused; absent: no limit. */
    readonly maxTreeTokens?: number | undefined;
}

/** The caps, and whether the depth is checked: a subtask counts as a child and as a descendant, and not toward the configured depth (R12); the chain bound applies to it all the same. */
export type OrchestrationCheck = OrchestrationLimits & { checkDepth?: boolean | undefined };

export const DEFAULT_MAX_DESCENDANTS = 100;

export const ORCHESTRATION_DEFAULTS: OrchestrationLimits = {
    maxDepth: 2,
    maxChildren: 10,
    maxDescendants: DEFAULT_MAX_DESCENDANTS,
};

/**
 * What a refused caller is told of the budget it hit: `used`, and for the descendants and the tokens the `branch`
 * (the thread directly below the caller that used most, or the caller itself). Both are the caller's OWN share, never
 * a task outside its subtree (R24): a nested caller learns that the tree's budget is used up and what its own subtree
 * used; the person asking the tree's top sees the whole.
 */
export interface LimitDetail {
    readonly used: number;
    /** A `depth` refusal because the board follows no more links above a task (`ORCHESTRATION_ANCESTOR_LIMIT`), not the configured depth. */
    readonly chain?: true | undefined;
    readonly branch?: BudgetBranch | undefined;
}

export interface BudgetBranch {
    readonly taskId: string;
    readonly used: number;
}

/** A create a task principal asked for broke a structural cap; the route answers 409 naming it. */
export class OrchestrationLimitError extends Error {
    readonly used: number | undefined;
    readonly branch: BudgetBranch | undefined;
    constructor(
        readonly limit: OrchestrationLimit,
        readonly max: number,
        detail?: LimitDetail
    ) {
        super(limitMessage(limit, max, detail?.used, detail?.chain === true));
        this.name = 'OrchestrationLimitError';
        this.used = detail?.used;
        this.branch = detail?.branch;
    }
}

export type OrchestrationLimit = 'depth' | 'children' | 'descendants' | 'tokens';

const GIVE_MORE_WORK = 'Give more work to a task you already started with follow_up_task, or do it yourself.';

function limitMessage(limit: OrchestrationLimit, max: number, used?: number, chain = false): string {
    if (limit === 'depth' && chain) {
        return `this task is too deep to start a task or a subtask: the board follows at most ${max} tasks above a task, so one started here could never be claimed. Do the check yourself instead.`;
    }
    if (limit === 'depth') {
        // The walk stops at the cap, so `used` is a lower bound: a chain deeper than the cap (after it was lowered) reads the same.
        const at = used === undefined ? '' : ` and this task is at level ${used} or deeper`;
        return `orchestration depth limit reached: tasks started by tasks may nest ${max} level(s) deep${at}. It can still start read-only subtasks (start_subtask); do the rest of the work itself.`;
    }
    if (limit === 'children') {
        return `orchestration limit reached: one task may start at most ${max} tasks. ${GIVE_MORE_WORK}`;
    }
    if (limit === 'descendants') {
        return `orchestration limit reached: the tasks below one task may be at most ${max} in all. ${GIVE_MORE_WORK}`;
    }
    return `orchestration budget used up: the tasks of one tree may use at most ${max} tokens; running tasks finish, no new work starts`;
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
 * A follow-up or a retry of a subtask named a source whose files are gone or on their way out: reclaimed, a reclaim
 * ordered, stamped for expiry, or the thread deleted. The run could never start, because the driver would wait for a
 * volume that does not come back; the routes answer 409 `SUBTASK_SOURCE_GONE`.
 */
export class SubtaskSourceGoneError extends Error {
    constructor() {
        super('the files this subtask read are gone, or are being removed: start a new subtask instead');
        this.name = 'SubtaskSourceGoneError';
    }
}

/**
 * The topmost root above `rootId` (itself when nothing starts it). Every link is confirmed: a missing row, or a chain
 * past `ORCHESTRATION_ANCESTOR_LIMIT` links, throws a retryable `CallerClaimError`; it is never "this is the top". A task caller holds
 * the roots above it `for share` (`holdCallerClaim`), so the answer cannot change under the create.
 */
async function topRootOf(tx: Sql | TransactionSql, orgId: string, rootId: string): Promise<string> {
    return (await chainOf(tx, orgId, rootId)).top;
}

/** `topRootOf`, and how many links lie above `rootId`: at most `ORCHESTRATION_ANCESTOR_LIMIT`, or it throws. */
async function chainOf(
    tx: Sql | TransactionSql,
    orgId: string,
    rootId: string
): Promise<{ top: string; links: number }> {
    let top = rootId;
    // `walked` is the links followed so far; the row at the top of ORCHESTRATION_ANCESTOR_LIMIT links is still read.
    for (let walked = 0; ; walked += 1) {
        if (walked > ORCHESTRATION_ANCESTOR_LIMIT) throw new CallerClaimError(true);
        const rows = await tx<{ link: string | null }[]>`
            select orchestrator_root_job_id as link from job where org_id = ${orgId} and id = ${top}
        `.catch((e: unknown) => {
            throw new CallerClaimError(true, e);
        });
        if (rows[0] === undefined) throw new CallerClaimError(true);
        const { link } = rows[0];
        if (link === null) return { top, links: walked };
        if (typeof link !== 'string') throw new CallerClaimError(true);
        top = link;
    }
}

/**
 * Refuses a child of `parentRootId` past either cap, in the create transaction and after the idempotent replay check.
 * The tree-wide descendants cap (`maxDescendants`) is checked beside them, under the tree's lock.
 * Lock order: the tree's lock (its topmost root), then the parent's. The parent's serializes concurrent creates of one
 * parent so two cannot both pass the children count; the tree's does the same for the threads below the top, which
 * two parents of one tree share. A parent whose thread is stamped for expiry (`org-retention.ts`) refuses with
 * `ParentExpiringError`.
 */
export async function refuseOrchestrationLimits(
    tx: TransactionSql,
    orgId: string,
    parentRootId: string,
    limits: OrchestrationCheck
): Promise<void> {
    const { top, links } = await chainOf(tx, orgId, parentRootId);
    await waitAdvisoryXactLock(tx, `orchestration:tree:${orgId}:${top}`);
    await waitAdvisoryXactLock(tx, `orchestration:children:${orgId}:${parentRootId}`);
    // A parent the retention pass stamped takes no new child. The root is locked first and the stamp read by a LATER
    // statement: a lock that waited on the stamping transaction keeps the snapshot its own statement started with.
    await tx`select 1 from job where org_id = ${orgId} and id = ${parentRootId} and root_job_id = id for share`;
    const [stamp] = await tx`select 1 from thread_expiry where org_id = ${orgId} and root_job_id = ${parentRootId}`;
    if (stamp) throw new ParentExpiringError();
    // A subtask is exempt from the configured depth, not from this: every walk above a task follows at most
    // ORCHESTRATION_ANCESTOR_LIMIT links (the strictest are `topRootOf`, `holdRootsAbove` and `archiveAsk`), so a new root
    // with more above it could never be claimed and would store no result.
    if (links + 1 > ORCHESTRATION_ANCESTOR_LIMIT) {
        throw new OrchestrationLimitError('depth', ORCHESTRATION_ANCESTOR_LIMIT, { used: links, chain: true });
    }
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
        if (chain!.depth + 1 > limits.maxDepth) {
            throw new OrchestrationLimitError('depth', limits.maxDepth, { used: chain!.depth });
        }
    }
    const [count] = await tx<{ n: number }[]>`
        select count(*)::int as n from job
        where org_id = ${orgId} and orchestrator_root_job_id = ${parentRootId} and id = root_job_id
    `;
    if (count!.n >= limits.maxChildren) {
        throw new OrchestrationLimitError('children', limits.maxChildren, { used: count!.n });
    }
    const maxDescendants = limits.maxDescendants ?? DEFAULT_MAX_DESCENDANTS;
    const [below] = await tx<{ n: number }[]>`select count(*)::int as n from (${subtreeRoots(tx, orgId, top)}) t`;
    if (below!.n >= maxDescendants) {
        throw new OrchestrationLimitError(
            'descendants',
            maxDescendants,
            await shareOf(tx, orgId, parentRootId, 'descendants')
        );
    }
}

/** What the thread and everything below it used of one unit, and the branch that used most. */
interface Share {
    readonly used: number;
    readonly branch: BudgetBranch;
}

/** What a budget counts: the tokens the threads reported, or the threads themselves. */
export type BudgetUnit = 'tokens' | 'descendants';

/**
 * What the thread `rootId` and everything below it used of `unit`, and the branch directly below it that used most:
 * the thread itself when it has no branch, or its own use is the larger. A failed read throws, never zero.
 */
export async function shareOf(
    tx: Sql | TransactionSql,
    orgId: string,
    rootId: string,
    unit: BudgetUnit
): Promise<Share> {
    const walk = tx`
        with recursive walk (branch, id) as (
            select id, id from job
            where org_id = ${orgId} and orchestrator_root_job_id = ${rootId} and id = root_job_id
            union
            select w.branch, j.id from walk w
            join job j on j.org_id = ${orgId} and j.orchestrator_root_job_id = w.id and j.id = j.root_job_id
        )
    `;
    const branches = await (unit === 'tokens'
        ? tx<{ task_id: string; used: string }[]>`
              ${walk}
              select w.branch as task_id, coalesce(sum(u.tokens), 0)::text as used
              from walk w left join task_token_usage u on u.org_id = ${orgId} and u.root_job_id = w.id
              group by w.branch`
        : tx<{ task_id: string; used: string }[]>`
              ${walk}
              select w.branch as task_id, count(*)::text as used from walk w group by w.branch`
    ).catch((e: unknown) => {
        throw new CallerClaimError(true, e);
    });
    let own = 0;
    if (unit === 'tokens') {
        const [row] = await tx<{ used: string }[]>`
            select coalesce(sum(tokens), 0)::text as used from task_token_usage
            where org_id = ${orgId} and root_job_id = ${rootId}
        `.catch((e: unknown) => {
            throw new CallerClaimError(true, e);
        });
        own = Number(row?.used);
        if (Number.isNaN(own)) throw new CallerClaimError(true);
    }
    const ranked = branches
        .map((b) => ({ taskId: b.task_id, used: Number(b.used) }))
        .sort((a, b) => b.used - a.used || (a.taskId < b.taskId ? -1 : 1));
    if (ranked.some((b) => Number.isNaN(b.used))) throw new CallerClaimError(true);
    const used = own + ranked.reduce((sum, b) => sum + b.used, 0);
    const best = ranked[0];
    return { used, branch: best !== undefined && best.used > own ? best : { taskId: rootId, used: own } };
}

/** `refuseOrchestrationLimits` for a create that may have no parent task: nothing to refuse without one; absent limits are the defaults. */
export async function refuseOrchestrationOf(
    tx: TransactionSql,
    orgId: string,
    parentRootId: string | undefined,
    limits: OrchestrationCheck | undefined
): Promise<void> {
    if (parentRootId === undefined) return;
    const caps = limits ?? ORCHESTRATION_DEFAULTS;
    await refuseOrchestrationLimits(tx, orgId, parentRootId, caps);
    await refuseOverTreeTokens(tx, orgId, parentRootId, caps.maxTreeTokens);
}

/**
 * Refuses new work of a task caller once the threads of the tree `rootJobId` (the caller's thread) belongs to have used `max` tokens
 * (`task_token_usage`, 206), naming `tokens`. No limit when `max` is absent. It takes no lock: two calls at the same
 * moment may both pass just below the limit, and running tasks go on spending anyway. A thread without a usage row has
 * used nothing; one that is not found, or a read that fails, throws and is never "within budget".
 */
export async function refuseOverTreeTokens(
    tx: TransactionSql,
    orgId: string,
    rootJobId: string,
    max: number | undefined
): Promise<void> {
    if (max === undefined) return;
    const top = await topRootOf(tx, orgId, rootJobId);
    const [row] = await tx<{ used: string }[]>`
        select coalesce(sum(u.tokens), 0)::text as used from task_token_usage u
        where u.org_id = ${orgId}
          and u.root_job_id in (select ${top}::uuid union select id from (${subtreeRoots(tx, orgId, top)}) t)
    `.catch((e: unknown) => {
        throw new CallerClaimError(true, e);
    });
    if (row === undefined || Number.isNaN(Number(row.used))) throw new CallerClaimError(true);
    if (Number(row.used) >= max) {
        throw new OrchestrationLimitError('tokens', max, await shareOf(tx, orgId, rootJobId, 'tokens'));
    }
}

/**
 * `refuseOverTreeTokens` for a follow-up or retry that may have no task caller (`callerRootId` null: a person, or a
 * board's own run, is never refused); absent limits are the defaults.
 */
export async function refuseOverBudget(
    tx: TransactionSql,
    orgId: string,
    callerRootId: string | null,
    limits: OrchestrationLimits | undefined
): Promise<void> {
    if (callerRootId === null) return;
    await refuseOverTreeTokens(tx, orgId, callerRootId, (limits ?? ORCHESTRATION_DEFAULTS).maxTreeTokens);
}

/** How a task stands to a caller's thread: the thread itself, started by it at any depth, or neither. */
export type SubtreeRelation = 'own' | 'subtree' | 'other';

/** `relation`, and whether the task's thread reads another thread's volume (a subtask, `source_root_job_id`). */
export interface TaskRelation {
    relation: SubtreeRelation;
    hasSource: boolean;
}

/**
 * How `jobId` stands to the thread `callerRootId`, by the parent link of its thread's root: any row of a
 * thread is judged as its root. Null when the organization has no such task; a read that fails throws, and so does an
 * answer that is not a boolean for `hasSource`, which is never read as "no source".
 */
export async function subtreeRelation(
    sql: Sql | TransactionSql,
    orgId: string,
    callerRootId: string,
    jobId: string
): Promise<TaskRelation | null> {
    const [row] = await sql<{ own: boolean; below: boolean; has_source: boolean }[]>`
        with recursive chain (id) as (
            select root_job_id from job where org_id = ${orgId} and id = ${jobId}
            -- union, not union all: a link that led back would end the walk instead of repeating it.
            union
            select j.orchestrator_root_job_id
            from chain c join job j on j.org_id = ${orgId} and j.id = c.id
            where j.orchestrator_root_job_id is not null
        )
        select t.root_job_id = ${callerRootId} as own,
               exists (select 1 from chain where id = ${callerRootId}) as below,
               (select r.source_root_job_id is not null from job r
                where r.org_id = ${orgId} and r.id = t.root_job_id) as has_source
        from job t where t.org_id = ${orgId} and t.id = ${jobId}
    `;
    if (!row) return null;
    if (typeof row.has_source !== 'boolean') throw new Error('the thread of a task has no readable source flag');
    const relation: SubtreeRelation = row.own ? 'own' : row.below ? 'subtree' : 'other';
    return { relation, hasSource: row.has_source };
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

/** What `GET /api/jobs/:id/tree-budget` answers: both limits against what the tree used, and the branch that used most. */
export interface TreeBudget {
    /** The task the figures are about: the tree's top for a person, the caller's own thread for a task caller. */
    readonly rootTaskId: string;
    readonly descendants: BudgetStanding<number>;
    /** `max` is null without a spend limit. */
    readonly tokens: BudgetStanding<number | null>;
}

export interface BudgetStanding<Max> extends Share {
    readonly max: Max;
}

/**
 * The budget of the tree `id` belongs to, computed when read, nothing stored; null when the organization has no such
 * task. A task caller (`callerRootId`) is answered for its own thread and what is below it, as a refusal is
 * (`LimitDetail`): the siblings' share stays unnamed. A failed read throws.
 */
export async function treeBudgetOf(
    sql: Sql | TransactionSql,
    orgId: string,
    {
        id,
        callerRootId,
        limits = ORCHESTRATION_DEFAULTS,
    }: {
        id: string;
        callerRootId: string | null;
        limits?: OrchestrationLimits | undefined;
    }
): Promise<TreeBudget | null> {
    const [row] = await sql<
        { root_job_id: string }[]
    >`select root_job_id from job where org_id = ${orgId} and id = ${id}`;
    if (row === undefined) return null;
    const rootTaskId = callerRootId ?? (await topRootOf(sql, orgId, row.root_job_id));
    const [descendants, tokens] = await Promise.all([
        shareOf(sql, orgId, rootTaskId, 'descendants'),
        shareOf(sql, orgId, rootTaskId, 'tokens'),
    ]);
    return {
        rootTaskId,
        descendants: {
            used: descendants.used,
            max: limits.maxDescendants ?? DEFAULT_MAX_DESCENDANTS,
            branch: descendants.branch,
        },
        tokens: { used: tokens.used, max: limits.maxTreeTokens ?? null, branch: tokens.branch },
    };
}

/**
 * The caps of a create under a parent task (none without one), and the subtask columns it writes (`subtaskColumns`).
 * Refuses in the create transaction; returns the thread the new root reads and the run that asked.
 */
export async function refuseCreateLimits(
    tx: TransactionSql,
    orgId: string,
    target: Parameters<typeof subtaskColumns>[0] & { orchestratorRootJobId?: string | undefined },
    orchestration: OrchestrationLimits | undefined
): Promise<{ source: string | null; askedBy: string | null }> {
    const { source, askedBy, limits } = subtaskColumns(target, orchestration);
    await refuseOrchestrationOf(tx, orgId, target.orchestratorRootJobId, limits);
    return { source, askedBy };
}

/**
 * The subtask columns of a create (204): the thread whose volume it reads, the run that asked for it, and the caps it
 * answers to: a subtask counts as a child and as a descendant of its tree, and not toward the depth.
 */
export function subtaskColumns(
    target: { sourceRootJobId?: string | undefined; callerClaim?: { jobId: string } | undefined },
    orchestration: OrchestrationLimits | undefined
) {
    const source = target.sourceRootJobId ?? null;
    const limits = { ...(orchestration ?? ORCHESTRATION_DEFAULTS), checkDepth: source === null };
    return { source, askedBy: target.callerClaim?.jobId ?? null, limits };
}
