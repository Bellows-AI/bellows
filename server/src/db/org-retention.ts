import { randomUUID } from 'node:crypto';
import type { Fragment, Sql, TransactionSql } from 'postgres';
import { LIST_LIMIT, type ObjectStore } from '../artifacts/object-store.js';
import { startIntervalLoop } from '../interval-loop.js';
import { removingVersionsInTx } from './artifact-grant-store.js';
import { recordAudit } from './audit-log.js';
import { lockThreadInTx } from './connection-bindings.js';
import { CallerClaimError, holdRootsAbove, isBusy } from './jobs/caller-claim.js';
import { terminalFragment } from './jobs/job-store-sql-fragments.js';
import { archiveAskedOf } from './jobs/task-archive-fence.js';
import { removeLockedThreadInTx } from './jobs/job-store-thread-actions.js';
import { OBJECT_WRITE_DRAIN_MS } from './object-write-fence.js';
import { REQUEST_ROLE } from './org-sql.js';
import { type OrgPurgeDeps, ownerOrg, type PurgeError, retireSecrets } from './org-purge.js';
import { type PlanLimits, planChangeLockKey, planLimits } from './plan-limits.js';
import { waitAdvisoryXactLock } from './pool.js';
import { logger } from '../log.js';

/**
 * Plan-based retention (docs/retention.md): an interval loop on every replica, on the cross-org pool, that deletes every
 * thread of an active org whose last run settled before the org's window. Per org, under its `org_retention` row
 * (`for update skip locked`):
 *
 * 1. window — the plan's `retentionDays` against the effective one: higher applies at once, lower after a 30-day
 *    notice with one `system` audit row; no row is unlimited, so an org's first window is a notice too.
 * 2. stamp — each eligible task root (and each of its reviews) gets a
 *    `thread_expiry` row under the thread's lock, re-checked there. From then on `lockThreadRootInTx` finds the
 *    thread gone (no follow-up, retry or reopen) and every object write to its prefixes is refused.
 * 3. expire — once `OBJECT_WRITE_DRAIN_MS` has passed since the stamp: secrets that name a member, then every object
 *    under the thread's prefixes until a list answers empty, then the rows in one transaction through the Remove path,
 *    eligibility re-checked under the locks. A thread the window no longer covers (an upgrade) loses its stamp.
 * 4. telemetry — the org's points and branch rows older than the window, in bounded batches.
 *
 * A step that cannot be confirmed records a closed error code on the stamp and retries next pass; nothing is reported
 * gone unconfirmed. Every step is safe to run again, so a pass cut off by a lost replica resumes. One log line per org
 * per pass carries counts and error codes only.
 */

export const RETENTION_INTERVAL_MS = 3_600_000;
/** How long one pass may run before it stops between items; the next pass resumes. */
export const RETENTION_PASS_MS = 120_000;
/** A lower window applies this long after the plan lowered it (decided). */
export const DOWNGRADE_NOTICE_DAYS = 30;
/** Threads stamped, and stamped units expired, per org per pass. */
export const THREADS_PER_PASS = 100;
const POINT_BATCH_ROWS = 10_000;
const POINT_BATCHES = 10;
/** How long a stamp outlives its thread's rows, so a write that read the fence late still finds it shut. */
const STAMP_KEEP_HOURS = 24;
const MS_PER_SECOND = 1000;

/** Closed: what a unit's `last_error` and the pass line name, never tenant data. */
export type RetentionError = PurgeError | 'thread-refused' | 'lease-lost';

export interface OrgRetentionDeps {
    sql: Sql;
    secrets: OrgPurgeDeps['secrets'];
    objects: ObjectStore;
    /** The artifact backend's key prefix (`ArtifactBackend.prefix`). */
    prefix: string;
    planDefaults: PlanLimits;
    log?: ((line: string) => void) | undefined;
    passMs?: number | undefined;
    /** Tests only: how long after the stamp the object step waits for fenced writes (`OBJECT_WRITE_DRAIN_MS`). */
    writeDrainMs?: number | undefined;
    /** Tests only: the per-org bound (`THREADS_PER_PASS`). */
    threadsPerPass?: number | undefined;
}

interface Counts {
    days: number | null;
    stamped: number;
    expired: number;
    revived: number;
    pending: number;
    points: number;
    branches: number;
    errors: RetentionError[];
}

interface OrgPass {
    deps: OrgRetentionDeps;
    orgId: string;
    /** This pass's lease on the org (`org_retention.claim_owner`). */
    token: string;
    expired: () => boolean;
    signal: AbortSignal | undefined;
    counts: Counts;
}

declare const fencedBrand: unique symbol;

/**
 * A transaction `fencedStep` opened: it holds the org's plan-change lock and its `org_retention` row, its pass still
 * owns an unexpired lease (extended by the step), and its window was re-derived from the current plan. Every
 * destructive statement in this file runs on one (`server/test/org-retention.fence-structure.test.ts`).
 */
type FencedTx = TransactionSql & { readonly [fencedBrand]: true };

/** The window a fenced step deletes by, re-derived in its transaction; `cutoff` is SQL, `-infinity` for unlimited. */
export interface FencedWindow {
    days: number | null;
    cutoff: Fragment;
}

/** The pass's lease was lost: another replica owns the org now, so this pass does nothing more to it. */
class LeaseLostError extends Error {}

/** Selection only: the cutoff of a window the pass read earlier. A destructive step uses `FencedWindow.cutoff`. */
const cutoffOf = (sql: Sql | TransactionSql, days: number) => sql`now() - make_interval(days => ${days})`;

/** How long a lease outlives the step that last extended it, should its replica be lost. */
const LEASE_MARGIN_SECS = 60;
const leaseSecs = (deps: OrgRetentionDeps) => (deps.passMs ?? RETENTION_PASS_MS) / MS_PER_SECOND + LEASE_MARGIN_SECS;

/**
 * The thread `root` is settled before `cutoff`: every member and every review of one is terminal and finished before
 * it, and no workflow wait of the root and no wait for others (210) is pending. Suspended-interrupted runs are queued again, never terminal.
 * An archived thread is never settled: archiving keeps the thread, its runs and its objects. A thread an archive above
 * has not reached yet is kept by `notArchiveAsked`, where a unit is judged.
 */
function settledBefore(sql: Sql | TransactionSql, orgId: string, root: Fragment, cutoff: Fragment): Fragment {
    return sql`(
        not exists (
            select 1 from job m where m.org_id = ${orgId} and m.root_job_id = ${root} and m.archived_at is not null)
        and not exists (
            select 1 from job m where m.org_id = ${orgId} and m.root_job_id = ${root}
              and (not ${terminalFragment(sql, 'm.status')} or coalesce(m.finished_at, m.created_at) >= ${cutoff}))
        and not exists (
            select 1 from job m join job v on v.org_id = m.org_id and v.review_of = m.id
            where m.org_id = ${orgId} and m.root_job_id = ${root}
              and (not ${terminalFragment(sql, 'v.status')} or coalesce(v.finished_at, v.created_at) >= ${cutoff}))
        and not exists (
            select 1 from workflow_wait w where w.org_id = ${orgId} and w.root_job_id = ${root}
              and w.completed_at is null and w.cancelled_at is null)
        and not exists (
            select 1 from task_wait t where t.org_id = ${orgId} and t.parent_root_job_id = ${root} and t.state = 'pending')
    )`;
}

/**
 * No archive above is asked of the thread `root` (`archiveAsked`, 207): an archive that is recorded and has not reached
 * the task yet keeps it, or it would expire between the archive above and its own. A unit is JUDGED with it (the
 * candidates, `stampSubtree`, `unitSettled`) and not by `settledBefore`: `lockUnitThreads` asks that after objects are
 * deleted, and a unit whose deletion has begun may only be finished.
 */
function notArchiveAsked(sql: Sql | TransactionSql, orgId: string, root: Fragment): Fragment {
    return sql`not exists (
        select 1 from job x
        where x.org_id = ${orgId} and x.id = ${root} and x.root_job_id = x.id and ${archiveAskedOf(sql, 'x')} = 'archive')`;
}

/**
 * The roots above each of `roots` that still exist, held `for share nowait`: an archive being written there is a busy
 * root, thrown raw. A root already gone (a unit whose rows were deleted before its stamp was marked) has nothing above.
 */
async function holdAbove(tx: TransactionSql, orgId: string, roots: readonly string[]): Promise<void> {
    const present = await tx<{ id: string }[]>`
        select id from job where org_id = ${orgId} and id = any(${roots as string[]}::uuid[]) and root_job_id = id
        order by id
    `;
    for (const { id } of present) await holdRootsAbove(tx, orgId, id);
}

/** A busy root, or a chain above that could not be confirmed: not now. Anything else is a failure. */
function notNow(e: unknown): boolean {
    return isBusy(e) || e instanceof CallerClaimError;
}

/** Locks the given thread roots (ascending), then each thread's advisory lock; the ids that are still roots. */
async function lockStampedRoots(tx: TransactionSql, orgId: string, roots: readonly string[]): Promise<string[]> {
    const rows = await tx<{ id: string }[]>`
        select id from job where org_id = ${orgId} and id = any(${roots as string[]}::uuid[]) and root_job_id = id
        order by id for no key update
    `;
    for (const { id } of rows) await lockThreadInTx(tx, id);
    return rows.map((row) => row.id);
}

/** Stamps the roots and the reviews of their members, as one unit. */
async function stampInTx(ftx: FencedTx, orgId: string, roots: readonly string[], unit: string): Promise<void> {
    await ftx`
        insert into thread_expiry (org_id, root_job_id, unit)
        select ${orgId}, id, ${unit} from job
        where org_id = ${orgId}
          and (id = any(${roots as string[]}::uuid[])
               or review_of in (select id from job where org_id = ${orgId} and root_job_id = any(${roots as string[]}::uuid[])))
        on conflict do nothing
    `;
}

/** Step 1, under the org's row lock: the window this pass deletes by, null for unlimited. */
async function reconcileWindow(tx: TransactionSql, orgId: string, target: number | undefined): Promise<number | null> {
    const [row] = await tx<{ effective_days: number | null; pending_days: number | null; due: boolean }[]>`
        select effective_days, pending_days,
               coalesce(pending_from + make_interval(days => ${DOWNGRADE_NOTICE_DAYS}) <= now(), false) as due
        from org_retention where org_id = ${orgId}
    `;
    const effective = row?.effective_days ?? null;
    const set = (days: number | null) =>
        tx`update org_retention set effective_days = ${days}, pending_days = null, pending_from = null,
                                    updated_at = now() where org_id = ${orgId}`;
    if (target === undefined) {
        if (effective !== null || row?.pending_days != null) await set(null);
        return null;
    }
    if (effective !== null && target >= effective) {
        if (target !== effective || row?.pending_days != null) await set(target);
        return target;
    }
    if (row?.pending_days !== target) {
        const [noticed] = await tx<{ effective_at: Date }[]>`
            update org_retention set pending_days = ${target}, pending_from = now(), updated_at = now()
            where org_id = ${orgId}
            returning now() + make_interval(days => ${DOWNGRADE_NOTICE_DAYS}) as effective_at
        `;
        await recordAudit(tx, {
            orgId,
            actor: { kind: 'system', id: null },
            action: 'org.retention_downgrade',
            target: orgId,
            detail: { fromDays: effective, toDays: target, effectiveAt: noticed?.effective_at.toISOString() ?? null },
        });
        return effective;
    }
    if (row.due) {
        await set(target);
        return target;
    }
    return effective;
}

/**
 * The one door to destruction. Opens a transaction that takes the org's plan-change lock (a plan push takes it too),
 * then its `org_retention` row: the pass must still own an unexpired lease, which the step extends, so another replica
 * cannot take the org while the step runs. The window is re-derived there from the current plan (`reconcileWindow`), and
 * `run` gets the transaction as a `FencedTx` with that window's cutoff as SQL. Throws `LeaseLostError` without the lease.
 */
async function fencedStep<T>(pass: OrgPass, run: (ftx: FencedTx, window: FencedWindow) => Promise<T>): Promise<T> {
    const { deps, orgId, token } = pass;
    // A plain result holder: postgres.js would unwrap a returned row list into its own type.
    let result!: T;
    await deps.sql.begin(async (tx) => {
        await waitAdvisoryXactLock(tx, planChangeLockKey(orgId));
        const [held] = await tx`
            update org_retention set claimed_until = now() + make_interval(secs => ${leaseSecs(deps)})
            where org_id = ${orgId} and claim_owner = ${token} and claimed_until > now()
            returning 1
        `;
        if (!held) throw new LeaseLostError();
        result = await run(tx as FencedTx, await lockedRetentionWindow(tx, orgId, deps.planDefaults));
    });
    return result;
}

/**
 * The org's retention window as a delete in `tx` must use it: under the per-org plan-change lock (re-entrant; a plan push
 * takes it too) and the org's `org_retention` row, reconciled from the current plan in this transaction. `cutoff` is
 * SQL, `-infinity` for unlimited. The pass's `fencedStep` and every other retention-window delete (the skill sweep)
 * take it; `server/test/org-retention.fence-structure.test.ts` fails a delete that does not.
 */
export async function lockedRetentionWindow(
    tx: TransactionSql,
    orgId: string,
    planDefaults: PlanLimits
): Promise<FencedWindow> {
    await waitAdvisoryXactLock(tx, planChangeLockKey(orgId));
    await tx`insert into org_retention (org_id) values (${orgId}) on conflict do nothing`;
    await tx`select 1 from org_retention where org_id = ${orgId} for update`;
    const days = await reconcileWindow(tx, orgId, (await planLimits(tx, orgId, planDefaults)).retentionDays);
    // Unlimited is `-infinity`: nothing is older, so a statement comparing against it deletes nothing.
    const cutoff = tx`coalesce(
        (select now() - make_interval(days => r.effective_days) from org_retention r where r.org_id = ${orgId}),
        '-infinity'::timestamptz)`;
    return { days, cutoff };
}

/** Step 2: stamps up to the bound of eligible threads. `days` selects only. */
async function stampEligible(pass: OrgPass, days: number): Promise<void> {
    const { deps, orgId, counts } = pass;
    const { sql } = deps;
    const bound = deps.threadsPerPass ?? THREADS_PER_PASS;
    const cutoff = cutoffOf(sql, days);
    // A thread's newest finish is never before its root's creation, so only roots created before the cutoff qualify.
    // The subtree condition sits before the limit: a tree held by a task below (unsettled, or stamped by another unit)
    // takes no place, or a bound's worth of them would be chosen on every pass and no later task would ever expire.
    // The locked re-check in `stampSubtree` still decides.
    const roots = await sql<{ id: string }[]>`
        select r.id from job r
        where r.org_id = ${orgId} and r.root_job_id = r.id and r.review_of is null and r.created_at < ${cutoff}
          and not exists (select 1 from thread_expiry e where e.org_id = r.org_id and e.root_job_id = r.id)
          and ${settledBefore(sql, orgId, sql`r.id`, cutoff)}
          and ${notArchiveAsked(sql, orgId, sql`r.id`)}
          and not exists (
              with recursive below (id) as (
                  select j.id from job j
                  where j.org_id = ${orgId} and j.orchestrator_root_job_id = r.id and j.id = j.root_job_id
                  union
                  select j.id from below b join job j on j.org_id = ${orgId} and j.orchestrator_root_job_id = b.id
                  where j.id = j.root_job_id
              )
              select 1 from below b
              where exists (select 1 from thread_expiry e where e.org_id = ${orgId} and e.root_job_id = b.id)
                 or not ${settledBefore(sql, orgId, sql`b.id`, cutoff)}
                 or not ${notArchiveAsked(sql, orgId, sql`b.id`)}
          )
        order by r.created_at, r.id limit ${bound}
    `;
    for (const { id } of roots) {
        if (pass.expired()) return;
        // A busy root above means an archive is being written there: not now, the next pass asks again.
        const stamped = await fencedStep(pass, (ftx, window) => stampSubtree(ftx, orgId, id, window.cutoff)).catch(
            (e: unknown) => {
                if (notNow(e)) return false;
                throw e;
            }
        );
        if (stamped) counts.stamped += 1;
    }
}

/** The thread roots of `top` and every task below it (`orchestrator_root_job_id`), ascending; a list without `top` is a broken read. */
async function subtreeOf(tx: TransactionSql, orgId: string, top: string): Promise<string[]> {
    const rows = await tx<{ id: string }[]>`
        with recursive subtree (id) as (
            select id from job where org_id = ${orgId} and id = ${top} and id = root_job_id
            union
            select j.id from subtree s join job j on j.org_id = ${orgId} and j.orchestrator_root_job_id = s.id
            where j.id = j.root_job_id
        )
        select id::text as id from subtree order by id
    `;
    if (!rows.some((row) => row.id === top)) throw new Error('subtree read without its root');
    return rows.map((row) => row.id);
}

/**
 * A unit is a root and everything below it, judged and stamped in this one transaction, before any object is touched.
 * The subtree is listed, every root locked in ascending order, and listed again: a changed set stamps nothing. Every
 * root must be settled before `cutoff` (an archived, running, waiting or recent one keeps the whole unit) and none may
 * carry a stamp of another unit: that one is finished first. Every root of the unit gets the unit `thread:<top>`.
 */
async function stampSubtree(ftx: FencedTx, orgId: string, top: string, cutoff: Fragment): Promise<boolean> {
    // The roots above the unit first: an archive written there and not committed would be missed by the judgement below.
    await holdAbove(ftx, orgId, [top]);
    const listed = await subtreeOf(ftx, orgId, top);
    const locked = await lockStampedRoots(ftx, orgId, listed);
    if (locked.length !== listed.length) return false;
    const again = await subtreeOf(ftx, orgId, top);
    if (again.length !== listed.length || again.some((id, at) => id !== listed[at])) return false;
    const [judged] = await ftx<{ n: number; ok: boolean | null }[]>`
        select count(*)::int as n,
               bool_and(${settledBefore(ftx, orgId, ftx`r.id`, cutoff)}
                        and ${notArchiveAsked(ftx, orgId, ftx`r.id`)}) as ok
        from job r where r.org_id = ${orgId} and r.id = any(${listed}::uuid[])
    `;
    if (judged?.n !== listed.length || judged.ok !== true) return false;
    const [foreign] = await ftx`
        select 1 from thread_expiry e where e.org_id = ${orgId} and e.root_job_id = any(${listed}::uuid[]) limit 1
    `;
    if (foreign) return false;
    await stampInTx(ftx, orgId, listed, `thread:${top}`);
    return true;
}

interface Unit {
    unit: string;
    roots: string[];
    drained: boolean;
    /** Its deletion began (`deleting_at`): it is only ever finished, never revived. */
    deleting: boolean;
}

/** The unit's job ids: every member of each stamped root (reviews are stamped roots too). */
async function unitJobIds(sql: Sql | TransactionSql, orgId: string, roots: readonly string[]): Promise<string[]> {
    const rows = await sql<{ id: string }[]>`
        select id::text as id from job where org_id = ${orgId} and root_job_id = any(${roots as string[]}::uuid[])
    `;
    return rows.map((row) => row.id);
}

/** Step 3a: every secret whose identity names a member of the unit, physically collected. */
async function expireSecrets(pass: OrgPass, jobIds: readonly string[]): Promise<RetentionError | null> {
    const { deps, orgId, expired, signal } = pass;
    return fencedStep(pass, async (ftx) => {
        const owner = ownerOrg(ftx);
        const named = ftx`identity_key::jsonb #>> '{4}' = 'job' and identity_key::jsonb #>> '{5}' = any(${jobIds as string[]})`;
        const owned = await ftx<{ ref: string; identity_key: string }[]>`
            select ref, identity_key from secret where ${owner} = ${orgId} and ${named}
            union select ref, identity_key from secret_operation where ${owner} = ${orgId} and ${named}
            order by ref
        `;
        return retireSecrets({ tx: ftx, secrets: deps.secrets, expired, signal }, owned);
    });
}

/** Object deletes per fenced step: each run between two lease checks stays far inside the lease. */
const OBJECT_CHUNK = 100;

/** One namespace's next page of keys; null when the answer is not a list of this namespace's keys. */
async function listPage(pass: OrgPass, namespace: string): Promise<string[] | null> {
    const keys = await pass.deps.objects.list(namespace, { limit: LIST_LIMIT, signal: pass.signal }).catch(() => null);
    // An answer that is not a list of this namespace's keys confirms nothing and licenses no delete.
    return Array.isArray(keys) && keys.every((key) => typeof key === 'string' && key.startsWith(namespace))
        ? keys
        : null;
}

/** Deletes `keys` in chunks, each in its own fenced step; the first unconfirmed delete stops it. */
async function deleteKeys(pass: OrgPass, keys: readonly string[]): Promise<RetentionError | null> {
    for (let at = 0; at < keys.length; at += OBJECT_CHUNK) {
        if (pass.expired()) return 'pass-timeout';
        const chunk = keys.slice(at, at + OBJECT_CHUNK);
        const failed = await fencedStep(pass, async () => {
            for (const key of chunk) {
                const deleted = await pass.deps.objects.delete(key).then(
                    () => true,
                    () => false
                );
                if (!deleted) return 'object-delete-failed' as const;
            }
            return null;
        });
        if (failed) return failed;
    }
    return null;
}

/** Step 3b: every object under the unit's prefixes (`<prefix><org>/<member>/<root>/`), until each list is empty. */
async function expireObjects(pass: OrgPass, unit: Unit, jobIds: readonly string[]): Promise<RetentionError | null> {
    const { deps, orgId } = pass;
    const prefixes = await deps.sql<{ member_id: string; root_job_id: string }[]>`
        select member_id, root_job_id from artifact_chunk
        where org_id = ${orgId} and job_id = any(${jobIds as string[]}) and root_job_id = any(${unit.roots})
        union
        select member_id, root_job_id from artifact_manifest
        where org_id = ${orgId} and job_id = any(${jobIds as string[]}) and root_job_id = any(${unit.roots})
    `;
    for (const { member_id: member, root_job_id: root } of prefixes) {
        const namespace = `${deps.prefix}${orgId}/${member}/${root}/`;
        for (;;) {
            if (pass.expired()) return 'pass-timeout';
            const keys = await listPage(pass, namespace);
            if (!keys) return 'object-list-failed';
            if (keys.length === 0) break;
            const failed = await deleteKeys(pass, keys);
            if (failed) return failed;
        }
    }
    return null;
}

/**
 * The unit still stands as judged: every thread root of it (not its reviews) is settled before `cutoff`, and no task
 * below one of them is outside the unit. False revives it. Only a confirmed answer decides: no row, a null verdict or
 * a malformed count throws and destroys nothing; no root left at all (a row step that committed before its stamp was
 * marked) is nothing to keep.
 */
async function unitSettled(sql: Sql | TransactionSql, orgId: string, unit: Unit, cutoff: Fragment): Promise<boolean> {
    const [row] = await sql<{ n: number | null; ok: boolean | null }[]>`
        select count(*)::int as n,
               bool_and(${settledBefore(sql, orgId, sql`r.id`, cutoff)} and ${notArchiveAsked(sql, orgId, sql`r.id`)}) as ok
        from job r where r.org_id = ${orgId} and r.id = any(${unit.roots}::uuid[]) and r.review_of is null
    `;
    if (typeof row?.n !== 'number') throw new Error('unconfirmed unit read');
    if (row.n === 0) return true;
    if (typeof row.ok !== 'boolean') throw new Error('unconfirmed unit read');
    if (!row.ok) return false;
    const [outside] = await sql<{ n: number }[]>`
        with recursive below (id) as (
            select id from job where org_id = ${orgId} and id = any(${unit.roots}::uuid[]) and review_of is null
            union
            select j.id from below b join job j on j.org_id = ${orgId} and j.orchestrator_root_job_id = b.id
            where j.id = j.root_job_id
        )
        select count(*)::int as n from below where id <> all(${unit.roots}::uuid[])
    `;
    if (typeof outside?.n !== 'number') throw new Error('unconfirmed unit read');
    return outside.n === 0;
}

/**
 * The deletion start, a fenced step: the unit re-checked against the window derived there; only then is `deleting_at`
 * written, before any secret or object is touched. `'revive'` when the window no longer covers the unit.
 */
async function beginDeletion(pass: OrgPass, unit: Unit): Promise<'revive' | 'later' | null> {
    const { orgId } = pass;
    return fencedStep(pass, async (ftx, window) => {
        // The roots above the unit are held from the fresh judgement to the mark: an archive that commits between the two
        // is a busy root, and the deletion is put off to the next pass.
        await holdAbove(ftx, orgId, unit.roots);
        if (window.days === null || !(await unitSettled(ftx, orgId, unit, window.cutoff))) return 'revive';
        await ftx`update thread_expiry set deleting_at = now() where org_id = ${orgId} and unit = ${unit.unit}`;
        return null;
    });
}

/** The unit's thread roots (not its reviews), locked; every member is still terminal, as its stamp froze it. */
async function lockUnitThreads(tx: TransactionSql, orgId: string, unit: Unit): Promise<string[]> {
    const threads = await tx<{ id: string }[]>`
        select id from job where org_id = ${orgId} and id = any(${unit.roots}::uuid[]) and review_of is null
    `;
    const roots = await lockStampedRoots(
        tx,
        orgId,
        threads.map((row) => row.id)
    );
    for (const root of roots) {
        const [still] = await tx<{ ok: boolean }[]>`
            select ${settledBefore(tx, orgId, tx`${root}::uuid`, tx`now()`)} as ok
        `;
        if (still?.ok !== true) throw new ThreadRefusedError();
    }
    return deepestFirst(tx, orgId, unit, roots);
}

/** `roots` ordered by depth in the unit's tree, the deepest first, so no row is removed while a task below it stays. */
async function deepestFirst(
    tx: TransactionSql,
    orgId: string,
    unit: Unit,
    roots: readonly string[]
): Promise<string[]> {
    const rows = await tx<{ id: string }[]>`
        with recursive tree (id, depth) as (
            select id, 0 from job
            where org_id = ${orgId} and id = any(${unit.roots}::uuid[]) and review_of is null
              and (orchestrator_root_job_id is null or orchestrator_root_job_id <> all(${unit.roots}::uuid[]))
            union
            select j.id, t.depth + 1 from tree t join job j on j.org_id = ${orgId} and j.orchestrator_root_job_id = t.id
            where j.id = j.root_job_id and j.id = any(${unit.roots}::uuid[])
        )
        select id::text as id from tree order by depth desc, id
    `;
    const ordered = rows.map((row) => row.id).filter((id) => roots.includes(id));
    return [...ordered, ...roots.filter((id) => !ordered.includes(id))];
}

const logOf = (deps: OrgRetentionDeps) => deps.log ?? ((line: string) => logger('org-retention').info(line));

/** The Remove path refused a stamped thread, or one is no longer settled: the whole row step rolls back. */
class ThreadRefusedError extends Error {}

/** Step 3c: the unit's rows, in one fenced step under its locks. Past the deletion start, so no window re-check. */
async function expireRows(pass: OrgPass, unit: Unit): Promise<RetentionError | null> {
    const { deps, orgId } = pass;
    let cleared = 0;
    const step = fencedStep(pass, async (ftx) => {
        const roots = await lockUnitThreads(ftx, orgId, unit);
        // Only a unit whose deletion an older board began can have a task below it outside the unit: this code judges
        // the whole tree before the deletion starts and nothing is added after the stamp. It may only be finished.
        if (unit.deleting) {
            const freed = await ftx`
                update job set orchestrator_root_job_id = null
                where org_id = ${orgId} and orchestrator_root_job_id = any(${unit.roots}::uuid[])
                  and id <> all(${unit.roots}::uuid[])
            `;
            cleared = freed.count;
        }
        const jobIds = await unitJobIds(ftx, orgId, unit.roots);
        // The versions of every thread of the unit are locked once, after the removals (artifact-grant-store.ts).
        await removingVersionsInTx(ftx, orgId, roots, async () => {
            for (const root of roots) {
                const removed = await removeLockedThreadInTx(ftx, { orgId, prs: undefined }, root, null);
                if (typeof removed === 'string' && removed !== 'missing') throw new ThreadRefusedError();
            }
        });
        const stamped = ftx`${unit.roots}::uuid[]`;
        await ftx`delete from artifact_chunk where org_id = ${orgId} and job_id = any(${jobIds})`;
        await ftx`delete from artifact_manifest where org_id = ${orgId} and job_id = any(${jobIds})`;
        await ftx`delete from job_pr where org_id = ${orgId} and root_job_id = any(${stamped})`;
        await ftx`delete from workflow_wait where org_id = ${orgId} and root_job_id = any(${stamped})`;
        await ftx`delete from notification_event where org_id = ${orgId} and root_job_id = any(${stamped})`;
        await ftx`
            update thread_expiry set rows_deleted_at = now(), last_error = null
            where org_id = ${orgId} and unit = ${unit.unit}
        `;
        return null;
    });
    return step.then(
        (result) => {
            if (cleared > 0)
                logOf(deps)(`[retention] ${JSON.stringify({ event: 'retention.links_cleared', cleared })}`);
            return result;
        },
        (e: unknown) => {
            if (e instanceof ThreadRefusedError) return 'thread-refused' as const;
            throw e;
        }
    );
}

/**
 * Step 3: each stamped unit whose writes have drained, in stamp order, up to the bound. A unit that keeps failing
 * (`attempts`) goes behind the others, so a bound's worth of them never holds the places of every later unit.
 */
async function expireStamped(pass: OrgPass, days: number | null): Promise<void> {
    const { deps, orgId, counts } = pass;
    const drainSecs = (deps.writeDrainMs ?? OBJECT_WRITE_DRAIN_MS) / MS_PER_SECOND;
    const units = await deps.sql<Unit[]>`
        select unit, array_agg(root_job_id::text order by root_job_id) as roots,
               bool_and(now() >= stamped_at + make_interval(secs => ${drainSecs})) as drained,
               bool_or(deleting_at is not null) as deleting
        from thread_expiry where org_id = ${orgId} and rows_deleted_at is null
        group by unit order by max(attempts), min(stamped_at), unit limit ${deps.threadsPerPass ?? THREADS_PER_PASS}
    `;
    for (const unit of units) {
        if (pass.expired()) {
            counts.errors.push('pass-timeout');
            return;
        }
        const outcome = await expireUnit(pass, unit, days);
        if (outcome === null) counts.expired += 1;
        else if (outcome === 'revive') {
            await fencedStep(
                pass,
                (ftx) => ftx`
                    delete from thread_expiry where org_id = ${orgId} and unit = ${unit.unit} and deleting_at is null
                `
            );
            counts.revived += 1;
        } else {
            counts.pending += 1;
            if (outcome !== 'writes-draining') {
                counts.errors.push(outcome);
                await fencedStep(
                    pass,
                    (ftx) => ftx`
                        update thread_expiry set attempts = attempts + 1, last_error = ${outcome}
                        where org_id = ${orgId} and unit = ${unit.unit}
                    `
                );
            }
        }
    }
}

async function expireUnit(pass: OrgPass, unit: Unit, days: number | null): Promise<RetentionError | 'revive' | null> {
    const { sql } = pass.deps;
    if (!unit.deleting) {
        // An upgrade (or an unlimited window) lifts the stamp before anything is deleted: the window covers it again.
        if (days === null || !(await unitSettled(sql, pass.orgId, unit, cutoffOf(sql, days)))) return 'revive';
        if (!unit.drained) return 'writes-draining';
        const begun = await beginDeletion(pass, unit).catch((e: unknown) => {
            if (notNow(e)) return 'later' as const;
            throw e;
        });
        if (begun === 'revive') return 'revive';
        if (begun === 'later') return 'writes-draining';
    }
    const jobIds = await unitJobIds(sql, pass.orgId, unit.roots);
    return (
        (await expireSecrets(pass, jobIds)) ??
        (await expireObjects(pass, unit, jobIds)) ??
        (await expireRows(pass, unit))
    );
}

/**
 * Step 4: the org's telemetry older than the window, in bounded batches, each a fenced step comparing against the
 * window derived there. A point's org was resolved from its session's owner row, task binding or branch row
 * (`metric_point_org_of`), so those name every session an org's point can have; each is probed and deleted through
 * `metric_point_session`. An old branch row goes unless it is the last link to a session that still has points of the
 * org, so no point is left unreachable. `days` selects only.
 */
async function expireTelemetry(pass: OrgPass, days: number): Promise<void> {
    const { deps, orgId, counts } = pass;
    const { sql } = deps;
    const selection = cutoffOf(sql, days);
    const sessions = await sql<{ session_id: string }[]>`
        select s.session_id from (
            select session_id from telemetry_session_owner where org_id = ${orgId}
            union select session_id from job_execution_session where org_id = ${orgId}
            union select session_id from session_branch where org_id = ${orgId}
        ) s
        where exists (select 1 from metric_point p
                      where p.session_id = s.session_id and p.org_id = ${orgId} and p.time < ${selection})
        order by s.session_id limit ${POINT_BATCHES}
    `;
    let batches = POINT_BATCHES;
    for (const { session_id: session } of sessions) {
        for (let deleted = POINT_BATCH_ROWS; deleted === POINT_BATCH_ROWS && batches > 0; batches -= 1) {
            if (pass.expired()) return;
            deleted = await fencedStep(pass, async (ftx, window) => {
                const gone = await ftx`
                    delete from metric_point where (tableoid, ctid) in (
                        select tableoid, ctid from metric_point
                        where session_id = ${session} and org_id = ${orgId} and time < ${window.cutoff}
                        limit ${POINT_BATCH_ROWS})
                `;
                return gone.count;
            });
            counts.points += deleted;
        }
    }
    counts.branches += await fencedStep(pass, async (ftx, window) => {
        const gone = await ftx`
            delete from session_branch where ctid in (
                select b.ctid from session_branch b
                where b.org_id = ${orgId} and b.last_seen < ${window.cutoff}
                  and (not exists (select 1 from metric_point p
                                   where p.session_id = b.session_id and p.org_id = ${orgId})
                       or exists (select 1 from telemetry_session_owner o
                                  where o.session_id = b.session_id and o.org_id = ${orgId})
                       or exists (select 1 from job_execution_session e
                                  where e.org_id = ${orgId} and e.session_id = b.session_id)
                       or exists (select 1 from session_branch n
                                  where n.org_id = ${orgId} and n.session_id = b.session_id
                                    and n.last_seen >= ${window.cutoff}))
                limit ${POINT_BATCH_ROWS})
        `;
        return gone.count;
    });
}

/**
 * Takes the org for this pass in one short transaction: a lease (`claim_owner` = a fresh token, `claimed_until`), the
 * org still active, and the window reconciled under the plan-change lock. Null when another replica holds the lease
 * or the org is not active. No connection is held across the pass: every later step is its own short transaction.
 */
async function claimOrg(deps: OrgRetentionDeps, orgId: string, token: string): Promise<{ days: number | null } | null> {
    return deps.sql.begin(async (tx) => {
        const [org] = await tx<{ status: string }[]>`select status from organization where id = ${orgId} for share`;
        if (org?.status !== 'active') return null;
        await waitAdvisoryXactLock(tx, planChangeLockKey(orgId));
        await tx`insert into org_retention (org_id) values (${orgId}) on conflict do nothing`;
        const [claimed] = await tx`
            update org_retention set claim_owner = ${token},
                claimed_until = now() + make_interval(secs => ${leaseSecs(deps)}), updated_at = now()
            where org_id = ${orgId} and (claimed_until is null or claimed_until < now())
            returning 1
        `;
        if (!claimed) return null;
        const target = (await planLimits(tx, orgId, deps.planDefaults)).retentionDays;
        return { days: await reconcileWindow(tx, orgId, target) };
    });
}

/** Ends this pass's lease, and no other's. */
async function releaseOrg(deps: OrgRetentionDeps, orgId: string, token: string): Promise<void> {
    await deps.sql`
        update org_retention set claim_owner = null, claimed_until = null
        where org_id = ${orgId} and claim_owner = ${token}
    `.catch(() => {
        // The lease lapses on its own; the next pass takes the org then.
    });
}

/** One org's pass, its steps sequential short transactions; null when another replica holds it. */
async function retainOrg(
    deps: OrgRetentionDeps,
    orgId: string,
    expired: () => boolean,
    signal: AbortSignal | undefined
): Promise<Counts | null> {
    const token = randomUUID();
    const claimed = await claimOrg(deps, orgId, token);
    if (!claimed) return null;
    const { days } = claimed;
    const counts: Counts = { days, stamped: 0, expired: 0, revived: 0, pending: 0, points: 0, branches: 0, errors: [] };
    const pass: OrgPass = { deps, orgId, token, expired, signal, counts };
    try {
        if (days !== null) await stampEligible(pass, days);
        await expireStamped(pass, days);
        if (days !== null) await expireTelemetry(pass, days);
        await fencedStep(
            pass,
            (ftx) => ftx`
                delete from thread_expiry where org_id = ${orgId}
                  and rows_deleted_at < now() - make_interval(hours => ${STAMP_KEEP_HOURS})
            `
        );
    } catch (e) {
        if (!(e instanceof LeaseLostError)) throw e;
        // Another replica owns the org now: this pass stops, and its release below leaves that lease alone.
        counts.errors.push('lease-lost');
    } finally {
        await releaseOrg(deps, orgId, token);
    }
    return counts;
}

/** One pass over every active org, least recently served first; never throws for one org's failure. */
export async function runRetentionPass(deps: OrgRetentionDeps, signal?: AbortSignal): Promise<void> {
    const log = logOf(deps);
    const until = Date.now() + (deps.passMs ?? RETENTION_PASS_MS);
    const expired = () => signal?.aborted === true || Date.now() > until;
    // The pass reads absence: under the request role a missing setting reads no rows, so it never runs there.
    const [role] = await deps.sql<{ request: boolean }[]>`select current_user = ${REQUEST_ROLE} as request`;
    if (role?.request !== false) {
        log(`[retention] ${JSON.stringify({ event: 'retention.refused', reason: 'request-role' })}`);
        return;
    }
    const orgs = await deps.sql<{ id: string }[]>`
        select o.id from organization o left join org_retention r on r.org_id = o.id
        where o.status = 'active' order by r.updated_at nulls first, o.id
    `;
    for (const { id: orgId } of orgs) {
        if (expired()) return;
        let line: Record<string, unknown>;
        try {
            const counts = await retainOrg(deps, orgId, expired, signal);
            if (!counts) continue;
            line = { event: 'retention.pass', orgId, ...counts, errors: [...new Set(counts.errors)] };
        } catch {
            // The error text may quote a row; the line carries the closed code only.
            line = { event: 'retention.pass', orgId, errors: ['pass-failed'] };
        }
        log(`[retention] ${JSON.stringify(line)}`);
    }
}

/** The retention loop: a pass now and then every `RETENTION_INTERVAL_MS`; safe on every replica. Returns the stop. */
export function startOrgRetention(deps: OrgRetentionDeps, intervalMs = RETENTION_INTERVAL_MS): () => Promise<void> {
    return startIntervalLoop('org-retention', (signal) => runRetentionPass(deps, signal), intervalMs);
}

/** What `GET /api/org/retention` answers: the window, and a lower one with the day it applies. */
export interface RetentionView {
    days: number | null;
    pending: { days: number; effectiveAt: string } | null;
}

/**
 * The org's window as the pass will apply it: the stored row, or — before the pass first ran — the plan's target as a
 * notice starting now. Read on the request pool under the org's setting.
 */
export async function orgRetentionView(sql: Sql, orgId: string, defaults: PlanLimits): Promise<RetentionView> {
    const target = (await planLimits(sql, orgId, defaults)).retentionDays;
    const [row] = await sql<
        { effective_days: number | null; pending_days: number | null; effective_at: Date | null }[]
    >`
        select effective_days, pending_days,
               pending_from + make_interval(days => ${DOWNGRADE_NOTICE_DAYS}) as effective_at
        from org_retention where org_id = ${orgId}
    `;
    const days = row?.effective_days ?? null;
    if (target === undefined) return { days: null, pending: null };
    if (days !== null && target >= days) return { days: target, pending: null };
    if (row?.pending_days === target && row.effective_at) {
        return { days, pending: { days: target, effectiveAt: row.effective_at.toISOString() } };
    }
    const [now] = await sql<{ at: Date }[]>`select now() + make_interval(days => ${DOWNGRADE_NOTICE_DAYS}) as at`;
    return { days, pending: { days: target, effectiveAt: (now?.at ?? new Date()).toISOString() } };
}
