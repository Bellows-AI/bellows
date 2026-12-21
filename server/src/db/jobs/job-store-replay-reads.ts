/**
 * The reads of replay roots (`is_replay`, an earlier slice's columns) the replay routes answer from: one replay's metadata and
 * the org's replays, newest first. A replay is a root job row, so every other job read already serves it; these two
 * exist because a replay's own columns are not on the `Job` record. Roots only: a reviewer row copies `is_replay` and
 * is not a replay. The file also holds the replay verdict reads and writes: a verifier's answer per replay.
 */
import type { JobStoreContext } from './job-store-context.js';

export interface ReplayMeta {
    id: string;
    /** The source task root; null once the source is deleted. */
    sourceId: string | null;
    status: string;
    executor: string | null;
    /** The model the run was handed, else the model requested; null when neither is set. */
    model: string | null;
    overrides: Record<string, unknown>;
    /** The resolved start commit. */
    startRevision: string | null;
    /** True when the start commit was recorded, false when derived. */
    startExact: boolean;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    wallClockMs: number | null;
    agentTurns: number | null;
}

export interface JobReplayReadStore {
    /** The replay root `id` of this org, or null when no replay root has that id. */
    getReplayMeta(id: string): Promise<ReplayMeta | null>;
    /** This org's replay roots, newest first; `source` keeps only the replays of that task. */
    listReplays(options: { source: string | null; limit: number }): Promise<ReplayMeta[]>;
    /** One run's recorded environment; both null for an unrecorded or unknown run. */
    getRunEnvironment(id: string): Promise<{ imageId: string | null; gateConfig: string | null }>;
}

interface ReplayRow {
    id: string;
    replay_of: string | null;
    status: string;
    executor: string | null;
    agent_model: string | null;
    run_model: string | null;
    replay_overrides: Record<string, unknown>;
    replay_start_revision: string | null;
    replay_start_exact: boolean | null;
    created_at: Date | string;
    started_at: Date | string | null;
    finished_at: Date | string | null;
    wall_clock_ms: number | string | null;
    agent_turns: number | null;
}

const iso = (value: Date | string): string => new Date(value).toISOString();

function metaOf(row: ReplayRow): ReplayMeta {
    return {
        id: row.id,
        sourceId: row.replay_of,
        status: row.status,
        executor: row.executor,
        model: row.run_model ?? row.agent_model,
        overrides: row.replay_overrides,
        startRevision: row.replay_start_revision,
        startExact: row.replay_start_exact === true,
        createdAt: iso(row.created_at),
        startedAt: row.started_at === null ? null : iso(row.started_at),
        finishedAt: row.finished_at === null ? null : iso(row.finished_at),
        wallClockMs: row.wall_clock_ms === null ? null : Number(row.wall_clock_ms),
        agentTurns: row.agent_turns,
    };
}

export function replayReadMethods(ctx: JobStoreContext): JobReplayReadStore {
    const { sql, orgId } = ctx;
    return {
        async getReplayMeta(id) {
            const rows = await sql<ReplayRow[]>`
                select id, replay_of, status, executor, agent_model, run_model, replay_overrides,
                       replay_start_revision, replay_start_exact, created_at, started_at, finished_at,
                       wall_clock_ms, agent_turns
                from job
                where org_id = ${orgId} and is_replay and root_job_id = id and review_of is null and id = ${id}`;
            return rows[0] ? metaOf(rows[0]) : null;
        },

        async getRunEnvironment(id) {
            const rows = await sql<{ run_image_id: string | null; run_gate_config: string | null }[]>`
                select run_image_id, run_gate_config from job where org_id = ${orgId} and id = ${id}
            `;
            return { imageId: rows[0]?.run_image_id ?? null, gateConfig: rows[0]?.run_gate_config ?? null };
        },

        async listReplays({ source, limit }) {
            const rows = await sql<ReplayRow[]>`
                select id, replay_of, status, executor, agent_model, run_model, replay_overrides,
                       replay_start_revision, replay_start_exact, created_at, started_at, finished_at,
                       wall_clock_ms, agent_turns
                from job
                where org_id = ${orgId} and is_replay and root_job_id = id and review_of is null
                  and (${source}::uuid is null or replay_of = ${source})
                order by created_at desc, id desc
                limit ${limit}`;
            return rows.map(metaOf);
        },
    };
}

export const REPLAY_VERDICT_STATUSES = ['pending', 'equivalent', 'diverged', 'inconclusive'] as const;
export type ReplayVerdictStatus = (typeof REPLAY_VERDICT_STATUSES)[number];

export interface ReplayVerdict {
    verifier: string;
    status: ReplayVerdictStatus;
    summary: string;
    detailsUrl: string | null;
    /** The member whose credential wrote it; null once that user is deleted. */
    reportedBy: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface ReplayVerdictInput {
    replayId: string;
    verifier: string;
    status: ReplayVerdictStatus;
    summary: string;
    detailsUrl: string | null;
    reportedBy: string;
}

export interface JobReplayVerdictStore {
    /** Upserts the verdict of (replay, verifier); null when `replayId` is not a replay root of this org. */
    putReplayVerdict(input: ReplayVerdictInput): Promise<ReplayVerdict | null>;
    /** The replay's verdicts of this org, ordered by verifier name; a failed read throws, never answers `[]`. */
    listReplayVerdicts(replayId: string): Promise<ReplayVerdict[]>;
}

interface VerdictRow {
    verifier: string;
    status: ReplayVerdictStatus;
    summary: string;
    details_url: string | null;
    reported_by: string | null;
    created_at: Date | string;
    updated_at: Date | string;
}

const verdictOf = (row: VerdictRow): ReplayVerdict => ({
    verifier: row.verifier,
    status: row.status,
    summary: row.summary,
    detailsUrl: row.details_url,
    reportedBy: row.reported_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
});

export function replayVerdictMethods(ctx: JobStoreContext): JobReplayVerdictStore {
    const { sql, orgId } = ctx;
    return {
        async putReplayVerdict(input) {
            const rows = await sql<VerdictRow[]>`
                insert into replay_verdict (org_id, replay_id, verifier, status, summary, details_url, reported_by)
                select ${orgId}, j.id, ${input.verifier}, ${input.status}, ${input.summary},
                       ${input.detailsUrl}::text, ${input.reportedBy}::uuid
                from job j
                where j.org_id = ${orgId} and j.id = ${input.replayId} and j.is_replay
                  and j.root_job_id = j.id and j.review_of is null
                on conflict (org_id, replay_id, verifier) do update
                    set status = excluded.status, summary = excluded.summary,
                        details_url = excluded.details_url, reported_by = excluded.reported_by,
                        updated_at = now()
                returning verifier, status, summary, details_url, reported_by, created_at, updated_at`;
            return rows[0] ? verdictOf(rows[0]) : null;
        },

        async listReplayVerdicts(replayId) {
            const rows = await sql<VerdictRow[]>`
                select verifier, status, summary, details_url, reported_by, created_at, updated_at
                from replay_verdict
                where org_id = ${orgId} and replay_id = ${replayId}
                order by verifier`;
            return rows.map(verdictOf);
        },
    };
}
