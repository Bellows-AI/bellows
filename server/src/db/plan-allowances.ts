import { waitAdvisoryXactLock } from './pool.js';
import type { Sql, TransactionSql } from 'postgres';
import { PlanLimitError, type PlanLimits, planLimits } from './plan-limits.js';

/**
 * The spend and storage allowances of an organization's plan (`plan-limits.ts`, docs/commerce.md).
 *
 * Tokens: the token points the org's runs reported this period, read from the `org_token_usage` rollup (149) the
 * ingest keeps in the transaction that stores the points, so a create reads one primary-key range and never
 * aggregates metric_point. The period is the pushed plan's (`period_start` while it covers now), otherwise the UTC
 * calendar month. Only delta token points with an org count; a cumulative point (no runner exports one) and a point
 * with no org are left out. A replay's points (its attempt or a session bound to a replay's execution) are left out.
 *
 * Storage: the bytes of the org's live attachments (pending, ready, bound), of its run-log chunks and of its published
 * artifact versions. Uploads and publishes take turns on one transaction lock per org, so two at once never both take
 * the last bytes. A replay's run-log chunks are
 * left out.
 *
 * Every read here throws on failure: an unconfirmed usage is never "under the allowance" and never a refusal.
 */

const TOKEN_FIELDS = new Set(['tokens_input', 'tokens_output', 'tokens_cacheRead', 'tokens_cacheCreation']);

/** A metric point as the ingest inserted it (`returning`), with the org the row stores. */
export interface InsertedPoint {
    org_id: string | null;
    field: string | null;
    session_id: string | null;
    temporality: string;
    value: number;
}

/** Whether the attempt is a replay, and which of `sessionIds` a replay's execution holds. A failed read throws. */
async function replayOwners(
    tx: TransactionSql,
    orgId: string,
    sessionIds: readonly string[],
    attemptJobId: string | null
): Promise<{ attempt: boolean; sessions: Set<string> }> {
    const [row] = await tx<{ attempt: boolean; sessions: string[] }[]>`
        select coalesce((select j.is_replay from job j where j.org_id = ${orgId} and j.id = ${attemptJobId}::uuid), false) as attempt,
               array(select s.session_id
                     from job_execution_session s
                     join job_execution e on e.org_id = s.org_id and e.job_id = s.job_id and e.claim_seq = s.claim_seq
                     where e.org_id = ${orgId} and e.is_replay
                       and s.session_id = any(${tx.array([...sessionIds])}::text[])) as sessions
    `;
    return { attempt: row!.attempt, sessions: new Set(row!.sessions) };
}

/** Adds the delta token points the ingest just inserted to each org's tokens for today (UTC), leaving a replay's out. */
export async function recordTokenUsage(
    tx: TransactionSql,
    points: readonly InsertedPoint[],
    attemptJobId: string | null = null
): Promise<void> {
    const counted = points.filter(
        (p) => p.org_id && p.temporality === 'delta' && p.field && TOKEN_FIELDS.has(p.field) && p.value > 0
    );
    if (counted.length === 0) return;
    const owners = await replayOwners(
        tx,
        counted[0]!.org_id!,
        counted.flatMap((p) => (p.session_id === null ? [] : [p.session_id])),
        attemptJobId
    );
    if (owners.attempt) return;
    const byOrg = new Map<string, number>();
    const bySession = new Map<string | null, number>();
    for (const point of counted) {
        if (point.session_id !== null && owners.sessions.has(point.session_id)) continue;
        byOrg.set(point.org_id!, (byOrg.get(point.org_id!) ?? 0) + point.value);
        bySession.set(point.session_id, (bySession.get(point.session_id) ?? 0) + point.value);
    }
    await recordThreadTokens(tx, counted[0]!.org_id!, bySession, attemptJobId);
    for (const [orgId, tokens] of byOrg) {
        await tx`
            insert into org_token_usage (org_id, day, tokens)
            values (${orgId}, (now() at time zone 'UTC')::date, ${Math.round(tokens)})
            on conflict (org_id, day) do update set tokens = org_token_usage.tokens + excluded.tokens
        `;
    }
}

/**
 * The thread root each of `sessionIds` is bound to, or the attempt's when `attemptJobId` is set; a declared review counts
 * for the thread of the run it reviews. A read that fails throws; an id that resolves to nothing is absent.
 */
async function threadsOf(
    tx: TransactionSql,
    orgId: string,
    sessionIds: readonly string[],
    attemptJobId: string | null
): Promise<{ attempt: string | null; sessions: Map<string, string> }> {
    if (attemptJobId !== null) {
        const [row] = await tx<{ root: string }[]>`
            select coalesce(rv.root_job_id, j.root_job_id) as root
            from job j left join job rv on rv.org_id = j.org_id and rv.id = j.review_of
            where j.org_id = ${orgId} and j.id = ${attemptJobId}
        `;
        return { attempt: row?.root ?? null, sessions: new Map() };
    }
    const rows = await tx<{ session_id: string; root: string }[]>`
        select distinct on (s.session_id) s.session_id, coalesce(rv.root_job_id, j.root_job_id) as root
        from job_execution_session s
        join job j on j.org_id = s.org_id and j.id = s.job_id
        left join job rv on rv.org_id = j.org_id and rv.id = j.review_of
        where s.org_id = ${orgId} and s.session_id = any(${tx.array([...sessionIds])}::text[])
        order by s.session_id, s.last_seen_at desc
    `;
    return { attempt: null, sessions: new Map(rows.map((r) => [r.session_id, r.root])) };
}

/**
 * Adds the counted tokens to the thread each belongs to (`task_token_usage`, 206), in ascending thread id so two
 * requests cannot deadlock. The insert selects from `job` `for key share`: a deleted task adds nothing and never fails
 * the ingest. Points that resolve to no thread count for the organization only.
 */
async function recordThreadTokens(
    tx: TransactionSql,
    orgId: string,
    bySession: ReadonlyMap<string | null, number>,
    attemptJobId: string | null
): Promise<void> {
    const sessionIds = [...bySession.keys()].flatMap((id) => (id === null ? [] : [id]));
    const threads = await threadsOf(tx, orgId, sessionIds, attemptJobId);
    const byThread = new Map<string, number>();
    for (const [sessionId, tokens] of bySession) {
        const root = threads.attempt ?? (sessionId === null ? undefined : threads.sessions.get(sessionId));
        if (root !== undefined) byThread.set(root, (byThread.get(root) ?? 0) + tokens);
    }
    for (const [root, tokens] of [...byThread].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        await tx`
            insert into task_token_usage (org_id, root_job_id, tokens)
            select ${orgId}, j.id, ${Math.round(tokens)} from job j
            where j.org_id = ${orgId} and j.id = ${root}
            for key share of j
            on conflict (org_id, root_job_id) do update set tokens = task_token_usage.tokens + excluded.tokens
        `;
    }
}

/** The tokens the org's runs reported in its current period. */
export async function tokensUsed(sql: Sql | TransactionSql, orgId: string): Promise<number> {
    const [row] = await sql<{ used: string }[]>`
        select coalesce(sum(u.tokens), 0)::text as used
        from org_token_usage u
        where u.org_id = ${orgId}
          and u.day >= coalesce(
              (select (p.period_start at time zone 'UTC')::date from org_plan p
               where p.org_id = ${orgId} and p.period_start <= now()
                 and (p.period_end is null or p.period_end > now())),
              date_trunc('month', now() at time zone 'UTC')::date)
    `;
    return Number(row!.used);
}

/** Refuses a new task once the org's tokens this period reach `max`, naming `tokens`. */
export async function refuseOverTokens(tx: TransactionSql, orgId: string, max: number | undefined): Promise<void> {
    if (max === undefined) return;
    if ((await tokensUsed(tx, orgId)) >= max) throw new PlanLimitError('tokens', max);
}

/** Whether `rootJobId` (a thread root as text) is a replay's; a row that no longer exists answers false. */
export async function isReplayRoot(sql: Sql | TransactionSql, orgId: string, rootJobId: string): Promise<boolean> {
    const [row] = await sql<{ is_replay: boolean }[]>`
        select exists (select 1 from job where org_id = ${orgId} and is_replay and id::text = ${rootJobId}) as is_replay
    `;
    return row!.is_replay;
}

/** The bytes the org holds: live attachments, run-log chunks and published artifact versions (`artifact_version_producer_idx` reaches the org's rows). */
export async function storageUsed(sql: Sql | TransactionSql, orgId: string): Promise<number> {
    const [row] = await sql<{ bytes: string }[]>`
        select ((select coalesce(sum(size_bytes), 0) from input_attachment
                 where org_id = ${orgId} and state in ('pending', 'ready', 'bound'))
              + (select coalesce(sum(length), 0) from artifact_chunk where org_id = ${orgId}
                   and not (root_job_id = any(array(select id::text from job where org_id = ${orgId} and is_replay))))
              + (select coalesce(sum(size_bytes), 0) from artifact_version where org_id = ${orgId}))::text as bytes
    `;
    return Number(row!.bytes);
}

/**
 * Whether `size` more bytes take the org past its plan's storage allowance; false with no allowance. Unserialized: a
 * run-log chunk checks here, and the chunks in flight at once may each pass (each within the stream cap).
 */
export async function overStorageAllowance(
    sql: Sql,
    orgId: string,
    defaults: PlanLimits,
    chunk: { size: number; rootJobId: string }
): Promise<boolean> {
    const { storageBytes } = await planLimits(sql, orgId, defaults);
    if (storageBytes === undefined || (await isReplayRoot(sql, orgId, chunk.rootJobId))) return false;
    return (await storageUsed(sql, orgId)) + chunk.size > storageBytes;
}

/**
 * Refuses an upload of `size` bytes that would take the org past `max`, naming `storage`. The org's uploads take turns
 * on the transaction lock, so the check and the caller's insert in the same transaction are one step. Lock order: this
 * lock is the last one a transaction takes. A publish holds its producer's root row and thread lock before it, an
 * attachment upload holds nothing else; nothing takes either of those while holding this one.
 */
export async function refuseOverStorage(
    tx: TransactionSql,
    orgId: string,
    max: number | undefined,
    size: number
): Promise<void> {
    if (max === undefined) return;
    await waitAdvisoryXactLock(tx, `plan:storage:${orgId}`);
    if ((await storageUsed(tx, orgId)) + size > max) throw new PlanLimitError('storage', max);
}
