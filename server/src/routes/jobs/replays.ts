import { createHash } from 'node:crypto';
import { ERROR_CODES } from '@factory-ai/core/contract';
import type { Tokens } from '@factory-ai/core/usage';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { callerOf, orgOf } from '../../auth/plugin.js';
import { MAX_PAGE_BYTES, readPage } from '../../db/artifact-read.js';
import type { StreamRef } from '../../artifacts/keys.js';
import type { ArtifactStore } from '../../db/artifact-store.js';
import type { Job } from '../../db/jobs/job-store-job-types.js';
import {
    REPLAY_VERDICT_STATUSES,
    type ReplayMeta,
    type ReplayVerdictInput,
    type ReplayVerdictStatus,
} from '../../db/jobs/job-store-replay-reads.js';
import { TelemetryError } from '../../db/telemetry-errors.js';
import { guard } from '../../error-handler.js';
import { UUID } from '../../identifiers.js';
import type { OrgRegistry } from '../../orgs.js';
import { buildRunActivity } from '../../telemetry/run-activity.js';
import type { JobStore } from '../../db/jobs/job-store-types.js';
import {
    validateCommandField,
    validateExecutorField,
    validateExecutorScopeField,
    validateModelField,
    validateSkillsField,
} from './job-field-validation.js';
import { ReplayReadError, replayStartReaders } from './replay-start-readers.js';
import { bad, body } from '../helpers.js';
import { storeFor, telemetryFor } from './job-context.js';
import {
    BODY_LIMIT,
    HTTP_CONFLICT,
    HTTP_CREATED,
    HTTP_NOT_FOUND,
    HTTP_OK,
    HTTP_TOO_MANY_REQUESTS,
    HTTP_UNAVAILABLE,
    noBoard,
    notFoundJob,
} from './job-limits.js';
import { resolveJobRoute } from '../route-guards.js';

/**
 * `GET /api/replays`, `GET /api/replays/:id`, `POST /api/replays` and `POST /api/replays/:id/verdicts` (docs/api.md). A replay is a root job row of the
 * caller's org, so the org boundary is `storeFor`'s and every `/api/jobs/:id` read and action already serves it.
 */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DIFF_STREAM = 'replay-diff';
const BUNDLE_STREAM = 'result-bundle';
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

export interface ResultBundleRef {
    jobId: string;
    claimSeq: number;
    state: 'complete' | 'partial' | 'truncated' | 'open';
    cause: string | null;
    bytes: number;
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
    /** The image and gate configuration the run recorded; null where never reported. */
    environment: { imageId: string | null; gateConfig: { sha256: string; text: string } | null };
    resultBundle: ResultBundleRef | null;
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

async function sideOf(
    job: Job,
    telemetry: Telemetry,
    store: Pick<JobStore, 'getRunEnvironment'>,
    resultBundle: ResultBundleRef | null
): Promise<ReplaySide> {
    const recorded = await store.getRunEnvironment(job.id);
    return {
        jobId: job.id,
        status: job.status,
        wallClockMs: job.wallClockMs,
        agentTurns: job.agentTurns,
        ...(await usageOf(telemetry, job)),
        gates: (job.gates ?? []).map(({ name, status }) => ({ name, status })),
        prUrl: job.publication?.prUrl ?? null,
        environment: {
            imageId: recorded.imageId,
            gateConfig:
                recorded.gateConfig === null
                    ? null
                    : {
                          sha256: createHash('sha256').update(recorded.gateConfig).digest('hex'),
                          text: recorded.gateConfig,
                      },
        },
        resultBundle,
    };
}

/** The newest `result-bundle` stream of the run's thread, with its summary; null when the thread holds none. Throws on a failed read. */
async function newestBundleStream(store: Pick<JobStore, 'thread'>, artifacts: ArtifactStore | undefined, id: string) {
    if (!artifacts) return null;
    const rows = await store.thread(id);
    // An unconfirmed read: a run that exists always has a thread of at least itself.
    if (rows === null || rows.length === 0) throw new Error(`the thread read of ${id} answered nothing`);
    for (const row of [...rows].reverse()) {
        const streams = (await artifacts.streamsOfJob(row.id)).filter((s) => s.stream === BUNDLE_STREAM);
        if (streams.length > 0) {
            return { jobId: row.id, summary: streams.reduce((a, b) => (b.claimSeq > a.claimSeq ? b : a)) };
        }
    }
    return null;
}

async function newestBundle(
    store: Pick<JobStore, 'thread'>,
    artifacts: ArtifactStore | undefined,
    id: string
): Promise<ResultBundleRef | null> {
    const found = await newestBundleStream(store, artifacts, id);
    if (!found) return null;
    const { summary } = found;
    return {
        jobId: found.jobId,
        claimSeq: summary.claimSeq,
        state: summary.manifest?.state ?? 'open',
        cause: summary.manifest?.terminalCause ?? null,
        bytes: summary.bytes,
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

const HTTP_UNAUTHORIZED = 401;
const HTTP_UNPROCESSABLE = 422;
type ReplayOverrides = Parameters<JobStore['createReplay']>[0]['overrides'];
type ReplayScope = NonNullable<Parameters<JobStore['createReplay']>[0]['executorScope']>;
type CreateAnswer = Awaited<ReturnType<JobStore['createReplay']>>;

const REFUSED_MESSAGE = {
    [ERROR_CODES.REPLAY_SOURCE_UNAVAILABLE]: 'The source task has no recorded or derivable start commit',
    [ERROR_CODES.REPLAY_SOURCE_SUBTASK]:
        'A subtask cannot be replayed: its files are not kept in the state its first run saw',
    [ERROR_CODES.REPLAY_SOURCE_INVALID]:
        'Only the root turn of a task that is not itself a replay or a review can be replayed',
} as const;

type OverrideCheck = { ok: true; value: unknown } | { ok: false; message: string };
/** The overridable fields in the order they are checked, each with the refusal code of its validator. */
const OVERRIDE_FIELDS: [name: string, code: string, validate: (raw: unknown) => OverrideCheck][] = [
    ['executor', ERROR_CODES.BAD_EXECUTOR, validateExecutorField],
    ['model', ERROR_CODES.BAD_BODY, validateModelField],
    ['prompt', ERROR_CODES.BAD_COMMAND, validateCommandField],
    ['skills', ERROR_CODES.BAD_SKILLS, validateSkillsField],
];

/** The body's overrides, each validated like the create route's field; null once a refusal is on `reply`. */
function overridesOf(reply: FastifyReply, fields: Record<string, unknown>): ReplayOverrides | null {
    const overrides: Record<string, unknown> = {};
    for (const [name, code, validate] of OVERRIDE_FIELDS) {
        const raw = fields[name];
        if (raw === undefined || raw === null) continue;
        const checked = validate(raw);
        if (!checked.ok) {
            void bad(reply, code, checked.message);
            return null;
        }
        if (checked.value !== null) overrides[name] = checked.value;
    }
    return overrides as ReplayOverrides;
}

/**
 * The scope an overridden executor is looked up in, validated like a task create's; undefined when none was
 * sent, null once a refusal is on `reply`.
 */
function scopeOf(reply: FastifyReply, fields: Record<string, unknown>): ReplayScope | undefined | null {
    if (fields.executorScope === undefined || fields.executorScope === null) return undefined;
    const scope = validateExecutorScopeField(fields.executorScope);
    if (!scope.ok) {
        void bad(reply, ERROR_CODES.BAD_EXECUTOR_SCOPE, scope.message);
        return null;
    }
    return scope.value;
}

type Attempt =
    | { kind: 'answered'; answer: CreateAnswer }
    | { kind: 'unconfirmed' }
    | { kind: 'limit'; message: string };

/** One `createReplay` call, with the two refusals it throws turned into values; any other throw propagates. */
async function attempt(run: () => Promise<CreateAnswer>): Promise<Attempt> {
    try {
        return { kind: 'answered', answer: await run() };
    } catch (e) {
        if (e instanceof ReplayReadError) return { kind: 'unconfirmed' };
        if (e instanceof Error && (e as { code?: unknown }).code === ERROR_CODES.REPLAY_LIMIT) {
            return { kind: 'limit', message: e.message };
        }
        throw e;
    }
}

const VERDICT_VERIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERDICT_SUMMARY_MAX = 500;
const VERDICT_URL_MAX = 2048;
const VERDICT_MESSAGE = {
    verifier:
        "verifier must be 1 to 64 characters of letters, digits, '.', '_' or '-', starting with a letter or digit",
    status: `status must be one of ${REPLAY_VERDICT_STATUSES.join(', ')}`,
    summary: `summary must be one line of 1 to ${VERDICT_SUMMARY_MAX} characters`,
    detailsUrl: `detailsUrl must be an http or https URL of at most ${VERDICT_URL_MAX} characters`,
} as const;

type VerdictFields = Omit<ReplayVerdictInput, 'replayId' | 'reportedBy'>;

function isHttpUrl(raw: string): boolean {
    if (raw.length > VERDICT_URL_MAX || /\s/u.test(raw)) return false;
    try {
        const { protocol } = new URL(raw);
        return protocol === 'http:' || protocol === 'https:';
    } catch {
        return false;
    }
}

/** The verdict body's fields, or the message of the first invalid one (verifier, status, summary, detailsUrl). */
function verdictFieldsOf(
    fields: Record<string, unknown>
): { ok: true; value: VerdictFields } | { ok: false; message: string } {
    const { verifier, status, summary, detailsUrl } = fields;
    if (typeof verifier !== 'string' || !VERDICT_VERIFIER.test(verifier)) {
        return { ok: false, message: VERDICT_MESSAGE.verifier };
    }
    if (typeof status !== 'string' || !(REPLAY_VERDICT_STATUSES as readonly string[]).includes(status)) {
        return { ok: false, message: VERDICT_MESSAGE.status };
    }
    const text = typeof summary === 'string' ? summary.trim() : '';
    if (
        typeof summary !== 'string' ||
        /\p{Cc}/u.test(summary) ||
        text.length < 1 ||
        text.length > VERDICT_SUMMARY_MAX
    ) {
        return { ok: false, message: VERDICT_MESSAGE.summary };
    }
    if (detailsUrl !== undefined && detailsUrl !== null && (typeof detailsUrl !== 'string' || !isHttpUrl(detailsUrl))) {
        return { ok: false, message: VERDICT_MESSAGE.detailsUrl };
    }
    return {
        ok: true,
        value: { verifier, status: status as ReplayVerdictStatus, summary: text, detailsUrl: detailsUrl ?? null },
    };
}

async function handlePutVerdict(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<'putReplayVerdict'>(orgs, request, reply);
    if (!route) return reply;
    const caller = callerOf(request);
    if (!caller) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
    const parsed = verdictFieldsOf(body(request.body));
    if (!parsed.ok) return bad(reply, ERROR_CODES.BAD_BODY, parsed.message);
    const written = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'replay verdict write failed'),
        () => route.store.putReplayVerdict({ ...parsed.value, replayId: route.id, reportedBy: caller.user.id })
    );
    if (!written.ok) return reply;
    if (written.value === null) return notFoundJob(reply);
    return reply.code(HTTP_OK).send({ verdict: written.value });
}

async function handleCreateReplay(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const store = await storeFor<'createReplay'>(orgs, request);
    if (!store) return noBoard(reply);
    const caller = callerOf(request);
    if (!caller) return bad(reply, ERROR_CODES.UNAUTHENTICATED, 'Sign in required', HTTP_UNAUTHORIZED);
    const fields = body(request.body);
    const { source } = fields;
    if (typeof source !== 'string' || !UUID.test(source)) {
        return bad(reply, ERROR_CODES.BAD_ID, 'source must be a task id (uuid)');
    }
    const overrides = overridesOf(reply, fields);
    if (!overrides) return reply;
    const executorScope = scopeOf(reply, fields);
    if (executorScope === null) return reply;
    const runtime = await orgs.for(orgOf(request));
    const readers = replayStartReaders({ artifacts: runtime?.artifacts, prMergeBase: runtime?.prMergeBase });
    const tried = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'replay create failed'),
        () =>
            attempt(() =>
                store.createReplay(
                    {
                        source,
                        requesterId: caller.user.id,
                        overrides,
                        ...(executorScope === undefined ? {} : { executorScope }),
                    },
                    readers
                )
            )
    );
    if (!tried.ok) return reply;
    const outcome = tried.value;
    if (outcome.kind === 'unconfirmed') {
        return bad(
            reply,
            ERROR_CODES.UNAVAILABLE,
            "The source task's start commit could not be confirmed. Try again shortly.",
            HTTP_UNAVAILABLE
        );
    }
    if (outcome.kind === 'limit') {
        return bad(reply, ERROR_CODES.REPLAY_LIMIT, outcome.message, HTTP_TOO_MANY_REQUESTS);
    }
    const { answer } = outcome;
    if (answer.result === 'missing') return bad(reply, ERROR_CODES.NOT_FOUND, 'No such task', HTTP_NOT_FOUND);
    if (answer.result === 'refused') {
        return bad(reply, answer.code, REFUSED_MESSAGE[answer.code], HTTP_UNPROCESSABLE);
    }
    return reply.code(HTTP_CREATED).send({ id: answer.id, status: 'queued', approximate: !answer.startExact });
}

async function handleShowReplay(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<
        'getReplayMeta' | 'get' | 'thread' | 'getRunEnvironment' | 'listReplayVerdicts'
    >(orgs, request, reply);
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
                sideOf(replayJob, telemetry, store, await newestBundle(store, artifacts, replayJob.id)),
                sourceJob === null
                    ? null
                    : sideOf(sourceJob, telemetry, store, await newestBundle(store, artifacts, sourceJob.id)),
                diffOf(artifacts, id),
            ]);
            const verdicts = await store.listReplayVerdicts(id);
            return { replay: replayMeta, comparison: { replay: replaySide, source: sourceSide, diff }, verdicts };
        }
    );
    if (!read.ok) return reply;
    if (read.value === null) return notFoundJob(reply);
    return reply.code(HTTP_OK).send(read.value);
}

/** Every chunk of the stream, in order, into one temp file; throws on an empty listing or a missing chunk. */
async function spoolBundle(
    artifacts: ArtifactStore,
    ref: StreamRef,
    expectedBytes: number
): Promise<{ file: string; dir: string }> {
    const records = await artifacts.listChunks(ref);
    if (records.length === 0 || expectedBytes === 0) throw new Error('the result-bundle stream lists no chunks');
    // Contiguous from zero and summing to the summary's bytes: a gap in the index is a partial bundle.
    let next = 0;
    for (const record of records) {
        if (record.offset !== next) throw new Error(`a result-bundle chunk is missing at offset ${next}`);
        next += record.length;
    }
    if (next !== expectedBytes) {
        throw new Error(`the result-bundle chunks hold ${next} bytes, the stream ${expectedBytes}`);
    }
    const dir = await mkdtemp(join(tmpdir(), 'result-bundle-'));
    const file = join(dir, 'bundle');
    const out = await open(file, 'w');
    try {
        for (const record of records) {
            const chunk = await artifacts.readChunk(ref, record.offset);
            if (chunk === null || chunk.body.length !== record.length) {
                throw new Error(`a result-bundle chunk is gone at offset ${record.offset}`);
            }
            await out.write(chunk.body);
        }
    } catch (e) {
        await out.close();
        await rm(dir, { recursive: true, force: true });
        throw e;
    }
    await out.close();
    return { file, dir };
}

async function handleBundle(orgs: OrgRegistry, request: FastifyRequest, reply: FastifyReply) {
    const route = await resolveJobRoute<'getReplayMeta' | 'get' | 'thread'>(orgs, request, reply);
    if (!route) return reply;
    const { store, id } = route;
    const side = (request.query as { side?: string }).side;
    if (side !== 'replay' && side !== 'source') {
        return bad(reply, ERROR_CODES.BAD_QUERY, 'side must be replay or source');
    }
    const artifacts = (await orgs.for(orgOf(request)))?.artifacts;
    const read = await guard(
        reply,
        (e) => request.log.error({ err: e }, 'result bundle read failed'),
        async () => {
            const replayMeta = await store.getReplayMeta(id);
            if (replayMeta === null) return { kind: 'missing' } as const;
            const jobId = side === 'replay' ? id : replayMeta.sourceId;
            if (jobId === null) return { kind: 'missing' } as const;
            const found = await newestBundleStream(store, artifacts, jobId);
            if (found === null || !artifacts) return { kind: 'none' } as const;
            const state = found.summary.manifest?.state ?? 'open';
            if (state !== 'complete')
                return { kind: 'unavailable', state, cause: found.summary.manifest?.terminalCause ?? null } as const;
            const spooled = await spoolBundle(artifacts, found.summary, found.summary.bytes);
            return { kind: 'ready', ...spooled } as const;
        }
    );
    if (!read.ok) return reply;
    const answer = read.value;
    if (answer.kind === 'missing') return notFoundJob(reply);
    if (answer.kind === 'none') return bad(reply, ERROR_CODES.NOT_FOUND, 'No result bundle', HTTP_NOT_FOUND);
    if (answer.kind === 'unavailable') {
        const cause = answer.cause === null ? '' : ` (${answer.cause})`;
        return bad(
            reply,
            ERROR_CODES.RESULT_BUNDLE_UNAVAILABLE,
            `The result bundle is ${answer.state}${cause}`,
            HTTP_CONFLICT
        );
    }
    const stream = createReadStream(answer.file);
    stream.on('close', () => void rm(answer.dir, { recursive: true, force: true }));
    return reply.code(HTTP_OK).type('application/octet-stream').send(stream);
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
        app.post('/api/replays', { bodyLimit: BODY_LIMIT }, (request, reply) =>
            handleCreateReplay(orgs, request, reply)
        );
        app.post('/api/replays/:id/verdicts', { bodyLimit: BODY_LIMIT }, (request, reply) =>
            handlePutVerdict(orgs, request, reply)
        );
        app.get('/api/replays', (request, reply) => handleListReplays(orgs, request, reply));
        app.get('/api/replays/:id', (request, reply) => handleShowReplay(orgs, request, reply));
        app.get('/api/replays/:id/bundle', (request, reply) => handleBundle(orgs, request, reply));
    };
}
