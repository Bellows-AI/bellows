import { ERROR_CODES, EXECUTOR_TYPES, MAX_RESULT_SUMMARY_CHARS } from '@factory-ai/core/contract';
import type { FastifyReply } from 'fastify';
import type {
    JobStatus,
    RuntimeVitals,
    ServiceStatus,
    TranscriptExportVitals,
} from '../../db/jobs/job-store-job-types.js';
import type { SessionEvidence } from '../../db/jobs/job-store-provenance.js';
import { bad } from '../helpers.js';
import { badSegment } from '../../repo-label.js';

/**
 * Size limits, HTTP status constants and the small shared response shapes every job route in
 * `jobs.ts` and its sibling validators build on. Split out purely to keep each file under the
 * repo's line-count ceiling — see docs/jobs.md for the invariants these numbers encode.
 */

export const BYTES_PER_KIB = 1024;

const BODY_LIMIT_KIB = 128;
export const BODY_LIMIT = BODY_LIMIT_KIB * BYTES_PER_KIB;

/** The longest model name a task, a follow-up or a model setup may choose. */
export const MAX_AGENT_MODEL_LENGTH = 200;

/**
 * The repo and executor labels a task may carry. The repo label is display metadata for the tasks
 * chat — the chat groups by repository. The executor label is consumed at claim time: the claim
 * reads the AUTHOR's executor row of that name, uses its type to select the runner, and carries
 * the pasted config under that runner's config env name (docs/env.md). Both labels are validated
 * by shape only, under the same path-segment rules a
 * checkout's directory name obeys, never against the member's configured rows: `job` is an audit
 * record, and the rows it would be validated against come and go with a PUT. A label that matches
 * no current row remains unresolved on the claim and is failed explicitly by the driver. A length cap would dead-end an executor name
 * the selection route accepted, so neither field has one here either — the body limit bounds them
 * the way it bounds the command. The repo rule is `repoReason` in `repo-label.ts`. See docs/jobs.md.
 */
export function executorReason(value: string): string | null {
    return badSegment('executor', value);
}

/**
 * The publication a run reports (036): the PR identity a successful publish landed. The URL is
 * validated to the one spelling the driver mints — it is not data, it is a protocol. Branch names
 * are git refs truncated to the shape a ref can take, bounded far below scanner depth.
 */
export const PR_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+\/?$/;
export const BRANCH_LIMIT = 255;
/** Past any legal PR url — a value this long is a protocol violation, not a long link. */
export const PR_URL_LIMIT = 2048;

/**
 * Output is truncated here, not trusted from the worker. The body limit lets 128 KiB through and a
 * job's tail is for debugging, not archival — the OTLP pipeline is where logs belong.
 */
const OUTPUT_LIMIT_KIB = 64;
export const OUTPUT_LIMIT = OUTPUT_LIMIT_KIB * BYTES_PER_KIB;

/** The longest timestamp string a worker may send; far over any ISO-8601 form. */
const TIMESTAMP_LIMIT = 40;

/** A parseable timestamp within `TIMESTAMP_LIMIT`, or null. */
export const nullableTimestamp = (value: unknown): value is string | null =>
    value === null ||
    (typeof value === 'string' && value.length <= TIMESTAMP_LIMIT && !Number.isNaN(Date.parse(value)));

/**
 * The agent's questions (050). Every figure is the issue's contract, enforced HERE at
 * the door: a question is member-visible content, so what the board stores is bounded by shape,
 * not trusted from the driver. The per-attempt cap (`QUESTIONS_PER_ATTEMPT`) lives with the store
 * that counts it.
 */
const QUESTION_BODY_LIMIT_KIB = 64;
export const QUESTION_BODY_LIMIT = QUESTION_BODY_LIMIT_KIB * BYTES_PER_KIB;
export const QUESTION_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const QUESTIONS_PER_ASK_MAX = 4;
export const QUESTION_OPTIONS_MIN = 2;
export const QUESTION_OPTIONS_MAX = 4;
export const QUESTION_TEXT_LIMIT = 1000;
export const QUESTION_HEADER_LIMIT = 100;
export const QUESTION_LABEL_LIMIT = 200;
export const QUESTION_DESCRIPTION_LIMIT = 1000;
export const ANSWER_LIMIT = 2000;

/**
 * A named reviewer's request: the caller's idempotency key, and the bound on the
 * revision fingerprint and snapshot ref the driver reports (a `<sha>:<sha256>` fingerprint is 105).
 */
export const REVIEW_KEY = /^[A-Za-z0-9_-]{1,64}$/;
export const REVIEW_REVISION_LIMIT = 256;

/**
 * The runtime vitals a worker may report beside the tail. Numbers are bounded past anything a
 * real container reaches (a busy multi-core container exceeds 100% CPU; ten petabytes of RAM does
 * not exist), the activity line is capped because it is one CLI line and not a log, and the
 * timestamp must parse — the UI reads its staleness off it. The numbers may be null: "not read
 * this round" is honest data beside a service fleet that was read (a cluster with no
 * metrics-server reports exactly that). The attempt's `.bellows.yaml` services ride the same
 * object under the same grammar the driver's own parser enforces — copied, not imported.
 */
const CPU_PERCENT_MAX = 10_000;
const MEM_MB_MAX = 10_000_000;
const MEM_PERCENT_MAX = 100;
const RUNTIME_ACTIVITY_LIMIT = 512;
/** `sampledAt` rides back as a timestamp string; this is a defensive truncation, not a format. */
const SAMPLED_AT_LIMIT = 64;

/** The context stats a verdict may carry: a token count no real window reaches, a cost no run hits. */
export const CONTEXT_TOKENS_MAX = 100_000_000;
export const CONTEXT_COST_MAX = 1_000_000;
/** A verdict's per-model usage: cumulative counts over a whole run (cache reads run to billions), bounded to exact JSON integers. */
export const MODEL_USAGE_TOKENS_MAX = Number.MAX_SAFE_INTEGER;
export const MODEL_USAGE_ENTRIES_MAX = 64;
export const MODEL_USAGE_NAME_MAX = 200;
/** `job.agent_turns` is an int4 column: the route is the boundary that keeps the verdict writable. */
export const AGENT_TURNS_MAX = 2_147_483_647;
/**
 * The int4 range `job.exit_code` and `job_pr.pr_number` store: a value past it would fail the
 * verdict's transaction — and a staged one every claim that commits it.
 */
export const INT4_MIN = -2_147_483_648;
export const INT4_MAX = 2_147_483_647;
/**
 * The close-time summary is one line of prose, not a log — the driver truncates to a line and
 * the route is the boundary past which a stream cannot enter the list payload.
 */
export const SUMMARY_LIMIT = 512;
/** The whole final message, for the task that asked: as long as the summary of an answer it could have submitted. */
export const FINAL_MESSAGE_LIMIT = MAX_RESULT_SUMMARY_CHARS;

/** The workspace's ten-service cap, and the name/state shapes the driver's parser enforces. */
const SERVICES_MAX = 10;
const SERVICE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
const SERVICE_STATE = /^[a-z][a-z-]{0,31}$/;
/** Past any legal registry path — an image that long must not bounce every flush of a live run. */
const SERVICE_IMAGE_LIMIT = 2048;
/** A dead service's reason/hint, and the tail of its log — ten services of it must fit the progress body. */
const SERVICE_REASON_LIMIT = 512;
const SERVICE_LOG_TAIL_LIMIT = 4096;
/** A gate is a short label, not a description; well past anything a checkout's yaml declares. */
export const GATE_NAME_LIMIT = 64;

function serviceStatus(raw: unknown, at: string): ServiceStatus | string {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return `${at} must be an object`;
    const { name, image, state } = raw as Record<string, unknown>;
    if (typeof name !== 'string' || !SERVICE_NAME.test(name)) {
        return `${at}.name must be a lowercase DNS label`;
    }
    if (typeof image !== 'string' || !image.trim() || image.length > SERVICE_IMAGE_LIMIT) {
        return `${at}.image must be a non-empty string of at most ${SERVICE_IMAGE_LIMIT} characters`;
    }
    if (typeof state !== 'string' || !SERVICE_STATE.test(state)) {
        return `${at}.state must be a lowercase word`;
    }
    const detail = serviceDetail(raw as Record<string, unknown>, at);
    return typeof detail === 'string' ? detail : { name, image, state, ...detail };
}

/** A dead service's ending: an integer exit, a short reason and hint, a bounded log tail. */
function serviceDetail(raw: Record<string, unknown>, at: string): Partial<ServiceStatus> | string {
    const { exitCode, reason, logTail, hint } = raw;
    if (exitCode !== undefined && exitCode !== null && !Number.isInteger(exitCode)) {
        return `${at}.exitCode must be an integer or null`;
    }
    if (reason !== undefined && reason !== null && typeof reason !== 'string') {
        return `${at}.reason must be a string or null`;
    }
    if (logTail !== undefined && typeof logTail !== 'string') return `${at}.logTail must be a string`;
    if (hint !== undefined && typeof hint !== 'string') return `${at}.hint must be a string`;
    return {
        ...(exitCode !== undefined ? { exitCode: exitCode as number | null } : {}),
        ...(reason !== undefined ? { reason: reason?.slice(0, SERVICE_REASON_LIMIT) ?? null } : {}),
        // The tail keeps its END: the last lines are the cause.
        ...(logTail !== undefined ? { logTail: logTail.slice(-SERVICE_LOG_TAIL_LIMIT) } : {}),
        ...(hint !== undefined ? { hint: hint.slice(0, SERVICE_REASON_LIMIT) } : {}),
    };
}

function badCpuPercent(cpuPercent: unknown): boolean {
    return (
        cpuPercent !== null &&
        (typeof cpuPercent !== 'number' ||
            !Number.isFinite(cpuPercent) ||
            cpuPercent < 0 ||
            cpuPercent > CPU_PERCENT_MAX)
    );
}

function badMemUsedMb(memUsedMb: unknown): boolean {
    return (
        memUsedMb !== null &&
        (typeof memUsedMb !== 'number' || !Number.isFinite(memUsedMb) || memUsedMb < 0 || memUsedMb > MEM_MB_MAX)
    );
}

function badMemPercent(memPercent: unknown): boolean {
    return (
        memPercent !== undefined &&
        memPercent !== null &&
        (typeof memPercent !== 'number' ||
            !Number.isFinite(memPercent) ||
            memPercent < 0 ||
            memPercent > MEM_PERCENT_MAX)
    );
}

function badActivity(activity: unknown): boolean {
    return activity !== undefined && activity !== null && (typeof activity !== 'string' || !activity.trim());
}

function badSampledAt(sampledAt: unknown): boolean {
    return typeof sampledAt !== 'string' || !sampledAt.trim() || Number.isNaN(Date.parse(sampledAt));
}

/** The transcript exporter's backlog: far past a spool cap (1 GiB) and a year of waiting are both bounds, not data. */
const EXPORT_BYTES_MAX = 1_099_511_627_776;
const EXPORT_AGE_MS_MAX = 31_622_400_000;

const exportCount = (value: unknown, max: number): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;

/** The `runtime.transcriptExport` backlog: both counts, or the reason it is refused. */
function parseTranscriptExport(raw: unknown): TranscriptExportVitals | string | undefined {
    if (raw === undefined) return undefined;
    const fields =
        typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const { pendingBytes, oldestUnackedMs } = fields;
    if (!exportCount(pendingBytes, EXPORT_BYTES_MAX) || !exportCount(oldestUnackedMs, EXPORT_AGE_MS_MAX)) {
        return 'runtime.transcriptExport must carry integer pendingBytes and oldestUnackedMs';
    }
    return { pendingBytes, oldestUnackedMs };
}

/** The `runtime.services` fleet: validated item by item, an empty result meaning "no fleet". */
function parseServiceFleet(services: unknown): ServiceStatus[] | string | undefined {
    if (services === undefined) return undefined;
    if (!Array.isArray(services) || services.length > SERVICES_MAX) {
        return `runtime.services must be an array of at most ${SERVICES_MAX} items`;
    }
    const fleet: ServiceStatus[] = [];
    for (const [i, item] of services.entries()) {
        const one = serviceStatus(item, `runtime.services[${i}]`);
        if (typeof one === 'string') return one;
        fleet.push(one);
    }
    // An empty list is "no fleet", the shape the driver actually reports: no key at all.
    return fleet.length === 0 ? undefined : fleet;
}

/** Returns the validated value, null for "no sample this round", or the reason the object is bad. */
export function runtimeVitals(raw: unknown): RuntimeVitals | null | string {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) return 'runtime must be an object';
    const fields = raw as Record<string, unknown>;
    const { cpuPercent, memUsedMb, memPercent, activity, sampledAt, services, transcriptExport } = fields;
    if (badCpuPercent(cpuPercent)) return `runtime.cpuPercent must be a number 0..${CPU_PERCENT_MAX} or null`;
    if (badMemUsedMb(memUsedMb)) return `runtime.memUsedMb must be a number 0..${MEM_MB_MAX} or null`;
    if (badMemPercent(memPercent)) return `runtime.memPercent must be a number 0..${MEM_PERCENT_MAX} or null`;
    if (badActivity(activity)) return 'runtime.activity must be a non-empty string or null';
    if (badSampledAt(sampledAt)) return 'runtime.sampledAt must be a parseable timestamp';
    const fleet = parseServiceFleet(services);
    if (typeof fleet === 'string') return fleet;
    const exporting = parseTranscriptExport(transcriptExport);
    if (typeof exporting === 'string') return exporting;
    return {
        cpuPercent: cpuPercent as number | null,
        memUsedMb: memUsedMb as number | null,
        memPercent: (memPercent as number | null | undefined) ?? null,
        activity: typeof activity === 'string' ? activity.trim().slice(0, RUNTIME_ACTIVITY_LIMIT) : null,
        sampledAt: (sampledAt as string).slice(0, SAMPLED_AT_LIMIT),
        ...(fleet ? { services: fleet } : {}),
        ...(exporting ? { transcriptExport: exporting } : {}),
    };
}

export const LEASE_SECONDS_DEFAULT = 300;
export const LEASE_SECONDS_MAX = 3600;

export const LIST_LIMIT_DEFAULT = 50;
export const LIST_LIMIT_MAX = 200;

/**
 * The settle long-poll's timeout, in seconds. `?waitFor=terminal` without a
 * `timeout` waits the default — comfortably under the read timeout a typical proxy fronts
 * the board with — and any ask over the cap is clamped to it, so one client cannot park a
 * request on the board past what the route is allowed to hold.
 */
export const WAIT_TIMEOUT_DEFAULT_S = 30;
export const WAIT_TIMEOUT_MAX_S = 60;

/**
 * What an agent session id may look like. Not pinned to a uuid: claude-code's are, but opencode
 * mints its own (`ses_…`), and the board's job is to RECORD the session the run used, not to
 * second-guess a foreign CLI's id format. Still an opaque-token check, not free-form: the value
 * rides back to the driver on a follow-up claim and becomes runner argv there.
 */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

export const STATUSES: readonly JobStatus[] = ['queued', 'running', 'succeeded', 'failed', 'dead', 'stopped'];

export function leaseSeconds(raw: unknown): number | null {
    if (raw === undefined || raw === null) return LEASE_SECONDS_DEFAULT;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > LEASE_SECONDS_MAX) return null;
    return raw;
}

/** A worker's own name, reported on every claim so a stray container can be identified and killed. */
export const WORKER_NAME_LIMIT = 128;

/**
 * How many job ids one `POST /api/jobs/leases` may carry — the bound the orphan reaper chunks its
 * sweep by, mirrored on the driver side (which copies, never imports). A 4096-byte control body
 * caps ~100 uuids anyway; the explicit bound is what makes the refusal a 400 rather than a
 * payload surprise.
 */
export const LEASE_BATCH_MAX = 100;

/** How many runs one full driver's `POST /api/jobs/claim-subtask` may name as askers (212); mirrored by the driver, which copies. */
export const SUBTASK_ASKERS_MAX = 100;

/** The body limit of that route: up to `SUBTASK_ASKERS_MAX` ids do not fit the control limit. */
export const CLAIM_SUBTASK_BODY_LIMIT = 8192;

/** The body limit shared by every worker/person control route below — no payload, just ids and a token. */
export const CONTROL_BODY_LIMIT = 4096;

/**
 * The staged conclusion's limit: the complete body the driver fit to `BODY_LIMIT`,
 * byte for byte so the board fingerprints both alike, plus the lease length beside it.
 */
export const CONCLUSION_BODY_LIMIT = BODY_LIMIT + CONTROL_BODY_LIMIT;

export const HTTP_OK = 200;
export const HTTP_CREATED = 201;
export const HTTP_ACCEPTED = 202;
export const HTTP_NO_CONTENT = 204;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;
export const HTTP_CONFLICT = 409;
export const HTTP_PAYLOAD_TOO_LARGE = 413;
export const HTTP_TOO_MANY_REQUESTS = 429;
export const HTTP_UNAVAILABLE = 503;

const NO_BOARD_MESSAGE = 'No job board for this organization';

export function noBoard(reply: FastifyReply) {
    return bad(reply, ERROR_CODES.JOBS_UNAVAILABLE, NO_BOARD_MESSAGE, HTTP_UNAVAILABLE);
}

/** The lease-guarded routes all answer the same two refusals; named once instead of a dozen times. */
export function notFoundJob(reply: FastifyReply) {
    return reply.code(HTTP_NOT_FOUND).send({ error: 'No such job', code: ERROR_CODES.NOT_FOUND });
}

export function leaseLost(reply: FastifyReply) {
    return reply.code(HTTP_CONFLICT).send({ error: 'Lease lost', code: ERROR_CODES.LEASE_LOST });
}

/** A write a read-only run may not make, asked for under its own lease. */
export function refuseReadOnlyRun(reply: FastifyReply) {
    return reply
        .code(HTTP_FORBIDDEN)
        .send({ error: 'A read-only run may not do this. Do not retry.', code: ERROR_CODES.FORBIDDEN });
}

/** A settle under a lease whose attempt staged another conclusion: that one is its outcome. */
export function conclusionConflict(reply: FastifyReply) {
    return reply
        .code(HTTP_CONFLICT)
        .send({ error: 'The attempt staged a different conclusion', code: ERROR_CODES.CONCLUSION_CONFLICT });
}

const RUN_IMAGE_ID = /^[\x21-\x7e]{1,512}$/;
const RUN_GATE_CONFIG_MAX = 262144;
const RUN_ENVIRONMENT_MESSAGE =
    'environment must be { imageId, gateConfig }: a short printable image id and a gate configuration text, each or null';

/** The run environment of a session report: undefined when absent, the BAD_BODY message when malformed; a missing key reads as null. */
function runEnvironmentOf(value: unknown): { imageId: string | null; gateConfig: string | null } | string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return RUN_ENVIRONMENT_MESSAGE;
    const { imageId = null, gateConfig = null } = value as Record<string, unknown>;
    if (imageId !== null && (typeof imageId !== 'string' || !RUN_IMAGE_ID.test(imageId))) {
        return RUN_ENVIRONMENT_MESSAGE;
    }
    if (gateConfig !== null && (typeof gateConfig !== 'string' || gateConfig.length > RUN_GATE_CONFIG_MAX)) {
        return RUN_ENVIRONMENT_MESSAGE;
    }
    return { imageId, gateConfig };
}

/** The evidence a session report carries: the reported agent, the launch flag and a valid run environment; a BAD_BODY message when the environment is malformed. */
export function sessionEvidenceOf(agent: unknown, observed: unknown, reported: unknown): SessionEvidence | string {
    const environment = runEnvironmentOf(reported);
    if (typeof environment === 'string') return environment;
    return {
        agent: typeof agent === 'string' && (EXECUTOR_TYPES as readonly string[]).includes(agent) ? agent : null,
        observed: observed === true,
        ...(environment ? { environment } : {}),
    };
}
