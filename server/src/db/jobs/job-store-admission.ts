/**
 * Shared admission budgets: how many rows may run at once across every org, per org and
 * per repo, enforced by the claim for every board replica and driver alike. Occupancy is the running
 * non-review rows themselves (081), so a row that ends — verdict, stop, retirement, handover, remove —
 * frees its slots by leaving the unique indexes' predicate, and no counter can leak when its owner
 * crashes. See docs/jobs.md.
 */

import type { JobStoreContext } from './job-store-context.js';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import { type PlanLimits, planLimits } from '../plan-limits.js';
import type { OutcomeObserver } from './job-store-outcome-tally.js';

/** The org's queue demand the shared admission budgets read. */
export interface JobAdmissionStore {
    /** This org's demand on the cluster, which orders the cross-org claim scan. */
    demand(): Promise<OrgDemand>;
}

/** Each limit a positive integer; an absent one is unlimited. */
export interface AdmissionBudgets {
    readonly global?: number;
    readonly org?: number;
    readonly repo?: number;
}

export type AdmissionScope = 'global' | 'org' | 'repo';

/**
 * The budgets that bind a claim of `orgId`: the deployment's, the org budget lowered to the org's plan running
 * limit (`planLimits`). A plan read that fails throws, so this org's claim fails this poll and the scan moves on to
 * the next org (`scanUnderBudget`); it never admits unlimited.
 */
export async function orgAdmission(
    sql: Sql,
    admission: AdmissionBudgets,
    orgId: string,
    planDefaults: PlanLimits
): Promise<AdmissionBudgets> {
    const { running } = await planLimits(sql, orgId, planDefaults);
    if (running === undefined) return admission;
    return { ...admission, org: Math.min(admission.org ?? running, running) };
}

/** The slot a queued row is admitted into, per scope; null where the scope is unbudgeted. */
export type AdmissionSlots = Readonly<Record<AdmissionScope, number | null>>;

/** The budget a refused candidate found full. */
export interface AdmissionRefusal {
    readonly full: AdmissionScope;
}

/** The advisory key a claimer try-locks while it takes slot `slot` of one budget. */
export const admissionLockKey = (scope: AdmissionScope, key: string, slot: number): string =>
    `admission:${scope}:${key}:${slot}`;

const COLUMNS = {
    global: 'admission_slot_global',
    org: 'admission_slot_org',
    repo: 'admission_slot_repo',
} as const satisfies Record<AdmissionScope, string>;

interface Budget {
    scope: AdmissionScope;
    limit: number;
    /** The scope's rows, unqualified: the claim's statements read `job` alone. */
    where: Fragment;
    key: string;
}

/** A running row that is no review (081). The slot NUMBERS are read over these rows too (`admitInBudget`). */
const runningRows = (sql: Sql | TransactionSql): Fragment => sql`(status = 'running' and review_of is null)`;

/**
 * What a budget counts: a running row that is no review, and no subtask on its asker's slot (212). The same
 * condition is spelled in `repoRoom` and in the definer functions of 212_asker_slot.sql.
 */
const occupying = (sql: Sql | TransactionSql): Fragment => sql`(${runningRows(sql)} and not asker_slot)`;

/**
 * Whether the queued row of alias `table` may use the slot of the run that asked for it (212): its thread's root has a
 * source (it is a subtask), the asker is `running`, and no other running row uses that asker's slot. One fragment for the
 * reservation and, asked again under the advisory lock, the acquisition. An asker that is queued again, or ended, is not
 * running: its subtask is an ordinary run.
 */
export const mayUseAskerSlot = (sql: Sql | TransactionSql, table: string): Fragment => sql`(
    ${sql(table)}.asked_by_job_id is not null
    and exists (
        select 1 from job slot_root
        where slot_root.org_id = ${sql(table)}.org_id and slot_root.id = ${sql(table)}.root_job_id
          and slot_root.source_root_job_id is not null
    )
    and exists (
        select 1 from job slot_asker
        where slot_asker.org_id = ${sql(table)}.org_id and slot_asker.id = ${sql(table)}.asked_by_job_id
          and slot_asker.status = 'running'
    )
    and not exists (
        select 1 from job slot_user
        where slot_user.org_id = ${sql(table)}.org_id and slot_user.asked_by_job_id = ${sql(table)}.asked_by_job_id
          and slot_user.status = 'running' and slot_user.asker_slot and slot_user.id <> ${sql(table)}.id
    )
)`;

/** The advisory key a claimer try-locks while it takes the slot of asker `askerId`. */
export const askerSlotLockKey = (orgId: string, askerId: string): string => `admission:asker:${orgId}:${askerId}`;

/**
 * Takes the asker's slot for queued row `rowId`, inside the claim's transaction: the lock is only tried, so no claimer
 * waits, and the rule is asked again after it. False is "no slot": the row is an ordinary run. A read that is not a
 * boolean throws, and the claim rolls back.
 */
export async function takeAskerSlot(tx: TransactionSql, orgId: string, rowId: string): Promise<boolean> {
    const [row] = await tx<{ asker: string | null }[]>`
        select asked_by_job_id as asker from job where org_id = ${orgId} and id = ${rowId}
    `;
    if (row === undefined) throw new Error("the row that asks for its asker's slot could not be read");
    if (row.asker === null) return false;
    const [lock] = await tx<{ locked: boolean }[]>`
        select pg_try_advisory_xact_lock(hashtextextended(${askerSlotLockKey(orgId, row.asker)}, 0)) as locked
    `;
    if (!lock?.locked) return false;
    const [may] = await tx<{ may: boolean }[]>`
        select ${mayUseAskerSlot(tx, 'job')} as may from job where org_id = ${orgId} and id = ${rowId}
    `;
    if (typeof may?.may !== 'boolean') throw new Error("whether the row may use its asker's slot could not be read");
    return may.may;
}

/**
 * The rows a reservation may offer, for candidate alias `j`. Ordinary (`askers` null): a running row (a takeover), a
 * queued one that may use its asker's slot whatever the limits say, or `ordinary` (new work with room). For a full
 * driver's poll (`askers`): only a subtask of those askers that may use the slot (queued, or running with an expired
 * lease, one that ran without the mark included), or one running on it; never an ordinary run.
 */
export function offeredWork(sql: Sql, askers: readonly string[] | null, ordinary: Fragment): Fragment {
    if (askers === null) return sql`(j.status = 'running' or ${mayUseAskerSlot(sql, 'j')} or ${ordinary})`;
    return sql`(j.asked_by_job_id = any(${askers}::uuid[])
        and (j.status in ('queued', 'running') and (j.asker_slot or ${mayUseAskerSlot(sql, 'j')})))`;
}

/**
 * A subtask of the asker waits behind the asker's own takeover: an expired asker is offered first, whatever their
 * deferrals say, so its live runner waits only the takeover bound and the subtask never takes a slot for nobody.
 * Sorts 1 for a subtask whose asker also awaits a takeover.
 */
export const behindAsker = (sql: Sql, table: string): Fragment => sql`(case
    when ${sql(table)}.asked_by_job_id is not null and ${awaitingTakeover(sql, table)} and exists (
        select 1 from job asker
        where asker.org_id = ${sql(table)}.org_id and asker.id = ${sql(table)}.asked_by_job_id
          and ${awaitingTakeover(sql, 'asker')}
    ) then 1 else 0 end)`;

/**
 * What a full driver's poll asks of one organization in one statement: whether a running subtask of `askers`, marked or not, has
 * an expired lease (the sweep settles it first) and whether one is queued. Neither: nothing to claim, nothing else read.
 */
export async function askerWork(
    sql: Sql,
    orgId: string,
    askers: readonly string[]
): Promise<{ expired: boolean; queued: boolean }> {
    const [row] = await sql<{ expired: boolean; queued: boolean }[]>`
        select
            exists (select 1 from job j where j.org_id = ${orgId} and j.asked_by_job_id = any(${askers}::uuid[])
                    and j.status = 'running' and j.review_of is null and j.lease_expires_at <= now()
                    and exists (select 1 from job r where r.org_id = j.org_id and r.id = j.root_job_id
                                and r.source_root_job_id is not null)) as expired,
            exists (select 1 from job j where j.org_id = ${orgId} and j.asked_by_job_id = any(${askers}::uuid[])
                    and j.status = 'queued' and j.review_of is null) as queued
    `;
    if (typeof row?.expired !== 'boolean' || typeof row.queued !== 'boolean') {
        throw new Error('the subtasks of the askers could not be read');
    }
    return row;
}

/** The budgets that bind a row of `orgId` and `repo`; a repo-less row has no repo budget. */
function budgetsFor(
    sql: Sql | TransactionSql,
    budgets: AdmissionBudgets,
    orgId: string,
    repo: string | null
): Budget[] {
    const out: Budget[] = [];
    if (budgets.global !== undefined) out.push({ scope: 'global', limit: budgets.global, where: sql`true`, key: '' });
    if (budgets.org !== undefined) {
        out.push({ scope: 'org', limit: budgets.org, where: sql`org_id = ${orgId}`, key: orgId });
    }
    if (budgets.repo !== undefined && repo !== null) {
        out.push({
            scope: 'repo',
            limit: budgets.repo,
            where: sql`org_id = ${orgId} and repo = ${repo}`,
            key: `${orgId}:${repo}`,
        });
    }
    return out;
}

/**
 * The first budget (global, then org) with no room for new work of `orgId`, or null when there is room, read
 * without a lock. Advisory: it only spares the claim a reservation it would refuse; `admitInTx` decides.
 */
export async function fullScope(sql: Sql, budgets: AdmissionBudgets, orgId: string): Promise<AdmissionScope | null> {
    for (const budget of budgetsFor(sql, budgets, orgId, null)) {
        // The global count spans every org, which the org's policy hides: a definer function counts it.
        const [row] = await (budget.scope === 'global'
            ? sql<{ n: number }[]>`select bellows_global_running() as n`
            : sql<{ n: number }[]>`select count(*)::int as n from job where ${occupying(sql)} and ${budget.where}`);
        if (row!.n >= budget.limit) return budget.scope;
    }
    return null;
}

/** The reservation's repo filter for candidate alias `j`, advisory like `roomForNew`. */
export function repoRoom(sql: Sql, budgets: AdmissionBudgets): Fragment {
    if (budgets.repo === undefined) return sql`true`;
    return sql`(j.repo is null or (
        select count(*) from job o
        where o.org_id = j.org_id and o.repo = j.repo and o.status = 'running' and o.review_of is null and not o.asker_slot
    ) < ${budgets.repo})`;
}

/**
 * Admits a queued row of `orgId`/`repo` into every budget that binds it, inside the claim's
 * acquisition transaction, or names the budget that is full.
 *
 * Per budget: full when its occupying rows already reach the limit. Otherwise every occupying row
 * holds a distinct slot in 1..limit once the rows that hold none — claimed before the budget existed,
 * or above a lowered limit — are moved into free slots first, so the unique slots bound the count
 * for every concurrent claimer. A slot is taken with a try-lock and re-read after it, so a claimer
 * that committed it meanwhile is seen and one that holds it is skipped: no claimer waits on another.
 * A row that cannot be moved (its row lock is held, or it just ended) refuses this claim
 * conservatively; the next poll reads fresh.
 *
 * The global budget's rows belong to every org, which the claiming org's policy hides: the same algorithm runs in
 * `bellows_global_admission_slot` (151_row_level_security.sql) as the cross-org role, in this transaction and under
 * the same advisory keys, and answers the slot alone.
 */
export async function admitInTx(
    tx: TransactionSql,
    budgets: AdmissionBudgets,
    orgId: string,
    repo: string | null
): Promise<AdmissionSlots | AdmissionRefusal> {
    const slots: Record<AdmissionScope, number | null> = { global: null, org: null, repo: null };
    for (const budget of budgetsFor(tx, budgets, orgId, repo)) {
        const slot = budget.scope === 'global' ? await admitGlobal(tx, budget.limit) : await admitInBudget(tx, budget);
        if (slot === null) return { full: budget.scope };
        slots[budget.scope] = slot;
    }
    return slots;
}

async function admitGlobal(tx: TransactionSql, limit: number): Promise<number | null> {
    const [row] = await tx<{ slot: number | null }[]>`select bellows_global_admission_slot(${limit}) as slot`;
    return row?.slot ?? null;
}

async function admitInBudget(tx: TransactionSql, budget: Budget): Promise<number | null> {
    const { limit, where, scope, key } = budget;
    const column = tx(COLUMNS[scope]);
    // The numbers taken include a subtask on its asker's slot: an older replica may have given one a number, and the
    // numbers are unique (081). Only the other rows count and are moved.
    const present = await tx<{ id: string; slot: number | null; asker_slot: boolean }[]>`
        select id, ${column} as slot, asker_slot from job where ${runningRows(tx)} and ${where}
    `;
    const rows = present.filter((row) => !row.asker_slot);
    if (rows.length >= limit) return null;
    const tried = new Set(present.flatMap((row) => (row.slot !== null && row.slot <= limit ? [row.slot] : [])));
    const take = async (): Promise<number | null> => {
        for (let slot = 1; slot <= limit; slot++) {
            if (tried.has(slot)) continue;
            tried.add(slot);
            const [lock] = await tx<{ locked: boolean }[]>`
                select pg_try_advisory_xact_lock(hashtextextended(${admissionLockKey(scope, key, slot)}, 0)) as locked
            `;
            if (!lock!.locked) continue;
            const [held] =
                await tx`select 1 from job where ${runningRows(tx)} and ${where} and ${column} = ${slot} limit 1`;
            if (!held) return slot;
        }
        return null;
    };
    for (const row of rows) {
        if (row.slot !== null && row.slot <= limit) continue;
        const slot = await take();
        if (slot === null) return null;
        const moved = await tx`
            update job set ${column} = ${slot}
            where id = (
                select id from job
                where id = ${row.id} and ${occupying(tx)} and (${column} is null or ${column} > ${limit})
                for update skip locked
            )
            returning id
        `;
        if (moved.length === 0) return null;
    }
    return take();
}

/**
 * What one org's board asks of the cluster right now, read from its rows so every board replica
 * orders the cross-org claim scan the same way (`fairBoardScan`): whether a lost
 * attempt waits for its takeover, how many rows run against what cap, when it was last served, and when its
 * oldest waiting row queued.
 */
export interface OrgDemand {
    readonly takeover: boolean;
    readonly running: number;
    /** The org's running cap (`orgAdmission`'s org budget); absent is unlimited, weighted as a cap of 1. */
    readonly cap?: number;
    /** When the org's newest claim started (`started_at`); null, or absent, when it was never served. */
    readonly lastServed?: Date | null;
    readonly oldestWaiting: Date | null;
}

/**
 * A row a lost or handed-over attempt left for its takeover, claimable now: running with its lease
 * expired, or released by a draining driver (queued, its newest interruption naming its own claim),
 * and not deferred by a failed preparation. The org that has one is scanned first and the row comes
 * first in its org's queue; `table` qualifies the columns for an aliased read.
 */
export function awaitingTakeover(sql: Sql | TransactionSql, table: string | null = null): Fragment {
    const col = (name: string) => sql(table === null ? name : `${table}.${name}`);
    return sql`(${col('review_of')} is null
        and (${col('claim_deferred_until')} is null or ${col('claim_deferred_until')} <= now())
        and ((${col('status')} = 'running' and ${col('lease_expires_at')} <= now())
             or (${col('status')} = 'queued'
                 and coalesce((${col('interruptions')} -> -1 ->> 'claimSeq')::bigint = ${col('claim_seq')}, false))))`;
}

export async function orgDemand(sql: Sql, orgId: string, cap: number | undefined): Promise<OrgDemand> {
    const [row] = await sql<{ takeover: boolean | null; running: number; oldest_waiting: Date | null }[]>`
        select bool_or(${awaitingTakeover(sql)}) as takeover,
               (count(*) filter (where ${occupying(sql)}))::int as running,
               min(coalesce(claim_deferred_until, created_at))
                   filter (where status = 'queued' and review_of is null) as oldest_waiting
        from job
        where org_id = ${orgId} and status in ('queued', 'running')
    `;
    // Its own read, through `job_org_last_claim`: the newest claim may be on a row that has long finished.
    const [served] = await sql<{ last_served: Date | null }[]>`
        select max(started_at) as last_served from job where org_id = ${orgId} and review_of is null
    `;
    return {
        takeover: row?.takeover ?? false,
        running: row?.running ?? 0,
        ...(cap === undefined ? {} : { cap }),
        lastServed: served?.last_served ?? null,
        oldestWaiting: row?.oldest_waiting ?? null,
    };
}

/** How much runs now, cluster-wide: the global count and the busiest org and repo (never which). */
export interface AdmissionOccupancy {
    readonly global: number;
    readonly orgMax: number;
    readonly repoMax: number;
}

/** A scrape never waits on a lock for longer than this; the read then fails and its samples are omitted. */
export const OCCUPANCY_TIMEOUT_MS = 2000;

/**
 * `signal` is the caller's deadline over the WHOLE read: `sql.begin` waits for a pool connection
 * without limit, so a read that was let go while it waited does nothing when its turn comes.
 */
export async function admissionOccupancy(
    sql: Sql,
    { signal, timeoutMs = OCCUPANCY_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<AdmissionOccupancy> {
    return sql.begin(async (tx) => {
        signal?.throwIfAborted();
        await tx`select set_config('statement_timeout', ${String(timeoutMs)}, true)`;
        // Every org's rows, counted by a definer function: the request role reads no job row without an org.
        const [row] = await tx<{ global_running: number; org_max: number; repo_max: number }[]>`
            select global_running, org_max, repo_max from bellows_admission_occupancy()
        `;
        return { global: row!.global_running, orgMax: row!.org_max, repoMax: row!.repo_max };
    });
}

/** What the claim reports about itself: `metrics.ts` turns these into series. No method takes an id. */
/** A row waiting for its first claim (`new`) or for the takeover of an attempt that was lost (`takeover`). */
export type ClaimWaitKind = 'new' | 'takeover';

export interface ClaimObserver extends OutcomeObserver {
    /** A candidate a full budget refused, by the scope that was full. */
    refusal(scope: AdmissionScope): void;
    /** Queued to claimed, in seconds. */
    wait(kind: ClaimWaitKind, seconds: number): void;
    /** The acquisition's row lock and root advisory lock, round trips included. */
    lockWait(seconds: number): void;
    /** The whole acquisition transaction. */
    acquire(seconds: number): void;
    /** The settle passes a claim runs before it looks for a candidate. */
    sweep(seconds: number): void;
}

/**
 * What a claim that returned null reports, for the cross-org scan: `global` is set when the global
 * admission budget refused it new work, so no later board of the same poll may admit any either.
 */
export interface ClaimRefusal {
    global: boolean;
}

/**
 * How a claim is made. `takeoverOnly` offers only rows awaiting a takeover, which hold their slot
 * already, and never admits a queued row; `refusal` is where the claim reports a global budget refusal.
 */
export interface ClaimOptions {
    takeoverOnly?: boolean;
    /** The driver knows a read-only run; without it none is offered, a takeover included. */
    readOnlyRuns?: boolean;
    /** The driver can mount another thread's volume read-only; without it (and `readOnlyRuns`) no subtask is offered, a takeover included (204). */
    subtasks?: boolean;
    /**
     * A full driver's poll (212): offer only subtasks of these runs that may use their asker's slot (queued), or run on it
     * with an expired lease, and never an ordinary run. Absent: the ordinary claim.
     */
    askers?: readonly string[];
    refusal?: ClaimRefusal;
}

/** The admission slice of the store: the organization's demand against its budgets. */
export function admissionMethods(ctx: JobStoreContext): JobAdmissionStore {
    return {
        async demand() {
            const { org } = await orgAdmission(ctx.sql, ctx.admission, ctx.orgId, ctx.planDefaults);
            return orgDemand(ctx.sql, ctx.orgId, org);
        },
    };
}
