import type { Sql } from 'postgres';
import { GATEWAY_TOKEN_PATTERN, hashGatewayToken } from './gateway-token.js';

/** A live attempt a gateway token resolves to: everything a gateway route may scope an upstream call by. */
export interface GatewayAttempt {
    ok: true;
    orgId: string;
    jobId: string;
    rootJobId: string;
    repo: string | null;
    rootRepo: string | null;
    /** The thread root's stable execution principal; null when the row has none. */
    executionUserId: string | null;
    claimSeq: number;
    /** A review row (`review_of`). */
    review: boolean;
    /** A replay (`job.is_replay` on the row or its thread root): the sealed scope, refused every write (docs/gateway.md). */
    isReplay: boolean;
    /** The thread root's access is not `write` (`job.access`): what the board hands the run cannot write (docs/gateway-security.md). */
    readOnlyRun: boolean;
    /** The organization lets repository-free tasks start other tasks (`organization.delegation_enabled`). */
    delegation: boolean;
    /** A saved agent started the thread (`job.agent_id` on its root), so every run of it is an agent's. */
    agent: boolean;
    /** The thread reads another thread's volume (`job.source_root_job_id` on its root, 204): a subtask. */
    subtask: boolean;
}

/** A refusal: `pending` is a current claim whose lease lapsed on a running job (retry), else terminal. */
export type GatewayAttemptCheck = GatewayAttempt | { ok: false; pending: boolean };

/** What an attempt that may read its repository and GitHub but write to neither is called; null for one that may write. */
export function sealedRunOf(attempt: Pick<GatewayAttempt, 'review' | 'isReplay' | 'readOnlyRun'>): string | null {
    if (attempt.review) return 'review';
    if (attempt.isReplay) return 'replay';
    return attempt.readOnlyRun ? 'read-only run' : null;
}

export type AttemptOfGatewayToken = (token: string) => Promise<GatewayAttemptCheck>;

interface Row {
    org_id: string;
    job_id: string;
    root_job_id: string;
    repo: string | null;
    root_repo: string | null;
    execution_user_id: string | null;
    claim_seq: string | number;
    review: unknown;
    replay_scope: unknown;
    read_only_run: unknown;
    agent: unknown;
    subtask: unknown;
    delegation: unknown;
    current: unknown;
    running: unknown;
    live: unknown;
}

/** A flag the query must have answered true or false: anything else is an unconfirmed read, never a verdict. */
function flag(value: unknown): boolean {
    if (typeof value !== 'boolean') throw new Error('gateway token check answered a non-boolean flag');
    return value;
}

/**
 * Resolves a presented gateway token to its live attempt (docs/gateway.md). Org-less like `createAttemptOfLease`: the
 * token names the org, so it runs on the cross-org pool. Validity is derived from the job row on every call: the
 * token's claim must be the job's current one, the job running and unfinished, not asked to stop, with a live lease.
 * A refusal is a successful query; a throw, or a row whose flags are not booleans, is the caller's to answer as
 * unavailable, never as a refusal.
 */
export function createAttemptOfGatewayToken({
    sql,
    ready,
}: {
    sql: Sql;
    ready?: Promise<unknown> | undefined;
}): AttemptOfGatewayToken {
    return async (token) => {
        if (!GATEWAY_TOKEN_PATTERN.test(token)) return { ok: false, pending: false };
        if (ready) await ready;
        const rows = await sql<Row[]>`
            select t.org_id, t.job_id, t.root_job_id, j.repo, root.repo as root_repo, root.execution_user_id,
                   j.claim_seq, (j.review_of is not null) as review,
                   (j.is_replay or root.is_replay) as replay_scope,
                   (root.access <> 'write') as read_only_run,
                   (root.agent_id is not null) as agent,
                   (root.source_root_job_id is not null) as subtask,
                   o.delegation_enabled as delegation,
                   coalesce(j.claim_seq = t.claim_seq, false) as current,
                   (coalesce(j.status = 'running', false) and j.finished_at is null and j.cancel_requested_at is null
                    and root.execution_user_id is not null
                    and exists (
                        select 1 from org_membership m
                        where m.org_id = j.org_id and m.user_id = root.execution_user_id
                    )) as running,
                   coalesce(j.lease_expires_at > now(), false) as live
            from gateway_token t
            join job j on j.org_id = t.org_id and j.id = t.job_id
            join job root on root.org_id = j.org_id and root.id = j.root_job_id
            left join organization o on o.id = t.org_id
            where t.token_hash = ${hashGatewayToken(token)}
        `;
        const row = rows[0];
        if (!row) return { ok: false, pending: false };
        const [review, isReplay, readOnlyRun, agent, subtask, delegation, current, running, live] = [
            flag(row.review),
            flag(row.replay_scope),
            flag(row.read_only_run),
            flag(row.agent),
            flag(row.subtask),
            flag(row.delegation),
            flag(row.current),
            flag(row.running),
            flag(row.live),
        ];
        if (current && running && live) {
            return {
                ok: true,
                orgId: row.org_id,
                jobId: row.job_id,
                rootJobId: row.root_job_id,
                repo: row.repo,
                rootRepo: row.root_repo,
                executionUserId: row.execution_user_id,
                claimSeq: Number(row.claim_seq),
                review,
                isReplay,
                readOnlyRun,
                agent,
                subtask,
                delegation,
            };
        }
        return { ok: false, pending: current && running && !live };
    };
}
