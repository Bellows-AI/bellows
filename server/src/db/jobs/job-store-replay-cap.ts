/**
 * The per-organization cap on active replays (`REPLAY_MAX_ACTIVE_PER_ORG`, docs/configuration.md): replays are
 * exempt from the plan's limits, so this count is their one guard. `createReplayFor` calls it inside its insert
 * transaction.
 */
import { ERROR_CODES } from '@factory-ai/core/contract';
import type { TransactionSql } from 'postgres';
import { waitAdvisoryXactLock } from '../pool.js';

/** The organization already holds `max` replays queued or running; the replay route answers 429 `REPLAY_LIMIT`. */
export class ReplayLimitError extends Error {
    readonly code = ERROR_CODES.REPLAY_LIMIT;

    constructor(readonly max: number) {
        super(`replay limit reached: ${max} active replays`);
        this.name = 'ReplayLimitError';
    }
}

/**
 * Refuses a create once the org holds `max` active replay threads. A thread is active while one of its rows is
 * queued or running; its follow-up, retry and workflow-node rows carry `is_replay` too, so the count is by
 * `root_job_id`. A reviewer row copies `is_replay` from its replay and is not a replay of its own, so
 * `review_of is null` keeps it out. The org's creates take turns on one transaction lock, so two at once never both
 * take the last place.
 */
export async function refuseAtReplayCap(tx: TransactionSql, orgId: string, max: number): Promise<void> {
    await waitAdvisoryXactLock(tx, `replay:active:${orgId}`);
    const [row] = await tx<{ n: number }[]>`
        select count(distinct root_job_id)::int as n from job
        where org_id = ${orgId} and is_replay and review_of is null and status in ('queued', 'running')
    `;
    if (row!.n >= max) throw new ReplayLimitError(max);
}
