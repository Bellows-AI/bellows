/**
 * The reads of replay roots (`is_replay`, an earlier slice's columns) the replay routes answer from: one replay's metadata and
 * the org's replays, newest first. A replay is a root job row, so every other job read already serves it; these two
 * exist because a replay's own columns are not on the `Job` record. Roots only: a reviewer row copies `is_replay` and
 * is not a replay.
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
