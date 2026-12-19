import { ERROR_CODES } from '@factory-ai/core/contract';
import type { Tokens } from '@factory-ai/core/usage';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { orgOf } from '../auth/plugin.js';
import { MAX_PAGE_BYTES, readPage } from '../db/artifact-read.js';
import type { ArtifactStore } from '../db/artifact-store.js';
import type { Job } from '../db/jobs/job-store-job-types.js';
import type { ReplayMeta } from '../db/jobs/job-store-replay-reads.js';
import { TelemetryError } from '../db/telemetry-errors.js';
import { guard } from '../error-handler.js';
import { UUID } from '../identifiers.js';
import type { OrgRegistry } from '../orgs.js';
import { buildRunActivity } from '../telemetry/run-activity.js';
import { bad } from './helpers.js';
import { storeFor, telemetryFor } from './jobs/job-context.js';
import { HTTP_OK, noBoard, notFoundJob } from './jobs/job-limits.js';
import { resolveJobRoute } from './route-guards.js';

/**
 * `GET /api/replays`, `GET /api/replays/:id` and `POST /api/replays` (docs/api.md). A replay is a root job row of the
 * caller's org, so the org boundary is `storeFor`'s and every `/api/jobs/:id` read and action already serves it.
 */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DIFF_STREAM = 'replay-diff';
const DIFF_MAX_PAGES = 8;
const DIFF_SUMMARY = /^\s*(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?\s*$/m;

export interface ReplayDiffStat {
    files: number;
    insertions: number;
    deletions: number;
}

/** The first `git diff --stat` summary line of `text` (the stream writes the stat before the patch), or null when it holds none. */
export function diffStatOf(text: string): ReplayDiffStat | null {
    const match = DIFF_SUMMARY.exec(text);
    if (match === null) return null;
    return { files: Number(match[1]), insertions: Number(match[2] ?? 0), deletions: Number(match[3] ?? 0) };
}

export interface ReplaySide {
    jobId: string;
    status: string;
    wallClockMs: number | null;
    agentTurns: number | null;
    tokens: Tokens | null;
    tokenState: 'measured' | 'unmeasured' | 'unavailable';
    gates: { name: string; status: string }[];
    prUrl: string | null;
}

type Telemetry = Awaited<ReturnType<typeof telemetryFor>>;

/** One run's own usage, read by its job id; a telemetry failure is `unavailable`, never a zero. */
async function usageOf(telemetry: Telemetry, job: Job): Promise<Pick<ReplaySide, 'tokens' | 'tokenState'>> {
    if (!telemetry) return { tokens: null, tokenState: 'unavailable' };
    try {
        const { taskId, facts } = await telemetry.fetchTaskFacts({ jobId: job.id, rootJobId: job.rootJobId });
        const usage = buildRunActivity(facts, taskId, job.id, new Date()).run?.usage;
        return usage ? { tokens: usage.tokens, tokenState: usage.state } : { tokens: null, tokenState: 'unmeasured' };
    } catch (e) {
        if (e instanceof TelemetryError) return { tokens: null, tokenState: 'unavailable' };
        throw e;
    }
}

async function sideOf(job: Job, telemetry: Telemetry): Promise<ReplaySide> {
    return {
        jobId: job.id,
        status: job.status,
        wallClockMs: job.wallClockMs,
        agentTurns: job.agentTurns,
        ...(await usageOf(telemetry, job)),
        gates: (job.gates ?? []).map(({ name, status }) => ({ name, status })),
        prUrl: job.publication?.prUrl ?? null,
    };
}

/** The diff stat of the replay's latest `replay-diff` stream; null with no stream or no summary line. */
async function diffOf(artifacts: ArtifactStore | undefined, id: string): Promise<ReplayDiffStat | null> {
    if (!artifacts) return null;
    const streams = (await artifacts.streamsOfJob(id)).filter((s) => s.stream === DIFF_STREAM);
    if (streams.length === 0) return null;
    const latest = streams.reduce((a, b) => (b.claimSeq > a.claimSeq ? b : a));
    let text = '';
    let cursor: string | undefined;
    for (let i = 0; i < DIFF_MAX_PAGES; i += 1) {
        const page = await readPage(artifacts, [latest], { cursor, maxBytes: MAX_PAGE_BYTES, jobRemoved: false });
        if (page === 'bad_cursor') throw new Error('the replay-diff read answered a bad cursor');
        for (const segment of page.segments) {
            if (segment.text === null) throw new Error('a replay-diff chunk is gone');
            text += segment.text;
        }
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
    }
    return diffStatOf(text);
}

async function handleShowReplay(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<'getReplayMeta' | 'get'>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;
    const telemetry = await telemetryFor(orgs, request);
    const artifacts = (await orgs.for(orgOf(request)))?.artifacts;
    const read = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'replay read failed'),
        async () => {
            const replayMeta = await store.getReplayMeta(id);
            if (replayMeta === null) return null;
            const [replayJob, sourceJob] = await Promise.all([
                store.get(id),
                replayMeta.sourceId === null ? null : store.get(replayMeta.sourceId),
            ]);
            if (replayJob === null) return null;
            const [replaySide, sourceSide, diff] = await Promise.all([
                sideOf(replayJob, telemetry),
                sourceJob === null ? null : sideOf(sourceJob, telemetry),
                diffOf(artifacts, id),
            ]);
            return { replay: replayMeta, comparison: { replay: replaySide, source: sourceSide, diff } };
        }
    );
    if (!read.ok) return reply;
    if (read.value === null) return notFoundJob(reply);
    return reply.code(HTTP_OK).send(read.value);
}

async function handleListReplays(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const store = await storeFor<'listReplays'>(orgs, request);
    if (!store) return noBoard(reply);
    const query = request.query as { source?: string; limit?: string };
    if (query.source !== undefined && !UUID.test(query.source)) {
        return bad(reply, ERROR_CODES.BAD_ID, 'source must be a task id (uuid)');
    }
    const limit = query.limit === undefined ? DEFAULT_LIMIT : Number(query.limit);
    if (!/^\d+$/.test(query.limit ?? '0') || limit < 1 || limit > MAX_LIMIT) {
        return bad(reply, ERROR_CODES.BAD_LIMIT, `limit must be an integer from 1 to ${MAX_LIMIT}`);
    }
    const replays = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'replay list failed'),
        () => store.listReplays({ source: query.source ?? null, limit })
    );
    if (!replays.ok) return reply;
    return reply.code(HTTP_OK).send({ replays: replays.value satisfies ReplayMeta[] });
}

export function replayRoutes(orgs: OrgRegistry): FastifyPluginAsync {
    return async (app: FastifyInstance) => {
        app.get('/api/replays', (request, reply) => handleListReplays(orgs, request, reply));
        app.get('/api/replays/:id', (request, reply) => handleShowReplay(orgs, request, reply));
    };
}
