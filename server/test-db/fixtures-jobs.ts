import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { expect } from 'vitest';
import { INTERRUPTION_BUDGET } from '../src/db/jobs/job-store-interruption-budget.js';
import type { JobStore } from '../src/db/jobs/job-store-types.js';

/** Job rows in a chosen state, lease and interruption controls, and timing assertions for the db suites. Each is the verbatim body the suites used to copy; a suite with a genuinely different shape keeps its own. */

/** A create that must succeed: kept as the one place a suite names it, so a refusal returning later is one edit. */
export const mustCreate = (p: Promise<{ id: string }>): Promise<{ id: string }> => p;

/**
 * Moves a queued row to `running`, the only way into a verdict (084's transition graph); a row
 * already running is left alone. Call it before a crafted terminal write.
 */
export const startRow = (sql: Sql | TransactionSql, id: string) =>
    sql`update job set status = 'running' where id = ${id} and status = 'queued'`;

/**
 * Runs `fn` with no trigger firing, as the schema ran before 084: for a state no transition reaches
 * any more, a migration replayed that predates the guard, or a row the org foreign key (141) now
 * refuses. Test setup only.
 */
export const withoutTransitionGuard = (sql: Sql, fn: (tx: TransactionSql) => Promise<unknown>) =>
    sql.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await fn(tx);
    });

/** Lets the job's lease lapse, so the next claim may take it over. */
export const expireLease = (sql: Sql, id: string) =>
    sql`update job set lease_expires_at = now() - interval '1 second' where id = ${id}`;

/**
 * Fills the job's interruption record to the budget, so its next lease expiry spends an attempt
 * the way it did before recovery accounting. Negative claim sequences never match a
 * real claim's.
 */
export const spendInterruptionBudget = (sql: Sql, id: string) =>
    sql`
        update job set interruptions = (
            select jsonb_agg(jsonb_build_object('reason', 'spent by the fixture', 'at', now(), 'claimSeq', -n))
            from generate_series(1, ${INTERRUPTION_BUDGET}) as n
        )
        where id = ${id}
    `;

/**
 * Appends `count` interruptions to the job's record, each stamped now and flagged `nodeLoss` when asked,
 * so a suite can stand at any point of either budget. Negative claim sequences never match a
 * real claim's.
 */
export const recordInterruptions = (sql: Sql, id: string, count: number, { nodeLoss = false } = {}) =>
    sql`
        update job set interruptions = interruptions || coalesce((
            select jsonb_agg(
                jsonb_build_object('reason', 'recorded by the fixture', 'at', now(), 'claimSeq', -n - ${nodeLoss ? 1000 : 0})
                || case when ${nodeLoss} then jsonb_build_object('nodeLoss', true) else '{}'::jsonb end
            )
            from generate_series(1, ${count}::int) as n
        ), '[]'::jsonb)
        where id = ${id}
    `;

/** Lapses the claim reservation a failed or abandoned preparation left, as waiting it out would. */
export const lapseDeferral = (sql: Sql, id: string) =>
    sql`update job set claim_deferred_until = now() - interval '1 second' where id = ${id}`;

/** Asserts a banked wall clock of `minutes` whole minutes, with a second's slack below and a minute above. */
export const expectMinutes = (wall: number | null, minutes: number): void => {
    const MS_PER_MINUTE = 60_000;
    const SLACK_MS = 1000;
    expect(wall).toBeGreaterThanOrEqual(minutes * MS_PER_MINUTE - SLACK_MS);
    expect(wall).toBeLessThan((minutes + 1) * MS_PER_MINUTE);
};

/** An ISO stamp verbatim, or `minutes` before now, or null when neither is given. */
export const stampOrMinutesAgo = (sql: Sql | TransactionSql, iso: string | undefined, minutes: number | undefined) =>
    iso ?? (minutes === undefined ? null : sql`now() - (${minutes} * interval '1 minute')`);

export interface CraftShape {
    /** Overrides the thread root for rows whose parent is not the root itself. */
    root?: string;
    /** Chains a follow-up. */
    parent?: string | null;
    status?: 'queued' | 'running' | 'succeeded' | 'failed' | 'dead' | 'stopped';
    command?: string;
    createdMinutesAgo?: number;
    startedMinutesAgo?: number;
    finishedMinutesAgo?: number;
    /** Stamps done_at (and done_by, the row's author). */
    doneMinutesAgo?: number;
    /** Exact stamps; each wins over its `*MinutesAgo` twin. */
    at?: { created?: string; started?: string; finished?: string; done?: string };
    wallClockMs?: number;
    summary?: string;
    /** Stamps stopped_by with the row's author. */
    stoppedBy?: boolean;
    runtime?: Record<string, unknown>;
    /** Defaults to `acme/widgets`; null writes a repo-less row. */
    repo?: string | null;
    /** Defaults to the suite's author; null writes an authorless row. */
    author?: string | null;
    /** Defaults to expired, so a queued row is claimable at once. */
    lease?: 'live' | 'expired';
}

/**
 * Writes a job row in whatever state the case needs, straight SQL — every column a case can ask
 * for, each null (or its column default) unless asked.
 */
export const craftJob = async (
    ctx: { sql: Sql | TransactionSql; org: string; author: string },
    shape: CraftShape = {}
): Promise<string> => {
    const { sql } = ctx;
    const id = randomUUID();
    const author = shape.author === undefined ? ctx.author : shape.author;
    const done = shape.at?.done !== undefined || shape.doneMinutesAgo !== undefined;
    const root = shape.root ?? shape.parent ?? id;
    await sql`
        insert into job (org_id, id, command, status, parent_job_id, root_job_id, created_by, execution_user_id, repo,
                         stopped_by, lease_expires_at, created_at, started_at, finished_at, wall_clock_ms, summary,
                         done_at, done_by, runtime)
        values (
            ${ctx.org}, ${id}, ${shape.command ?? 'crafted'},
            ${shape.status ?? 'queued'},
            ${shape.parent ?? null},
            ${root},
            ${author},
            ${root === id ? author : null},
            ${shape.repo === undefined ? 'acme/widgets' : shape.repo},
            ${shape.stoppedBy === true ? author : null},
            ${shape.lease === 'live' ? sql`now() + interval '5 minutes'` : sql`now() - interval '1 second'`},
            ${shape.at?.created ?? sql`now() - (${shape.createdMinutesAgo ?? 0} * interval '1 minute')`},
            ${stampOrMinutesAgo(sql, shape.at?.started, shape.startedMinutesAgo)},
            ${stampOrMinutesAgo(sql, shape.at?.finished, shape.finishedMinutesAgo)},
            ${shape.wallClockMs ?? null},
            ${shape.summary ?? null},
            ${stampOrMinutesAgo(sql, shape.at?.done, shape.doneMinutesAgo)},
            ${done ? author : null},
            ${shape.runtime === undefined ? null : sql.json(shape.runtime as never)}
        )
    `;
    return id;
};

/**
 * A coordinator with a live claim and the finished task it started, which has used `used` tokens (206). `store` is
 * built over the limits the case needs, so the tree's spend limit is the case's own.
 */
export async function finishedChildOfLiveCoordinator(
    sql: Sql,
    org: string,
    store: Pick<JobStore, 'create' | 'claim' | 'session' | 'complete'>,
    used: number
) {
    const lease = 300;
    const coordinator = await store.create('coordinate', null, { repo: null, executor: null });
    const run = (await store.claim('tree-worker', lease))!;
    const claim = { jobId: coordinator.id, claimSeq: run.claimSeq };
    const child = await store.create('child', null, {
        repo: null,
        executor: null,
        orchestratorRootJobId: coordinator.id,
        callerClaim: claim,
    });
    const childRun = (await store.claim('tree-worker', lease))!;
    await store.session(child.id, childRun.leaseToken, randomUUID());
    await store.complete(child.id, childRun.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
    await sql`insert into task_token_usage (org_id, root_job_id, tokens) values (${org}, ${child.id}, ${used})`;
    return { coordinator: coordinator.id, child: child.id, claim };
}
