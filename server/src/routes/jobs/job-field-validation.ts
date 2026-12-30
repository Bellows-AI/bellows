import { isBranchName } from '@factory-ai/core/pr';
import {
    COMMAND_LIMIT,
    ERROR_CODES,
    MAX_FILES_PER_REQUEST,
    EXECUTOR_SCOPES,
    normalizeTaskTitle,
    USER_SCOPE,
} from '@factory-ai/core/contract';
import { MAX_TASK_SKILLS, SKILL_NAME, SKILL_NAME_LIMIT } from '@factory-ai/core/integrations';
import type { ExecutorScope } from '@factory-ai/core/contract';
import { UUID } from '../../identifiers.js';
import { isSourceChanged, SOURCE_CHANGED_ANSWERS, type SourceChanged } from '../../db/jobs/job-store-job-types.js';
import { GATES_OUTCOMES, type RecordedEvidence } from '../../db/evidence-policy.js';
import type {
    FailureCause,
    FailureKind,
    JobOutcome,
    JobStatus,
    ModelUsage,
} from '../../db/jobs/job-store-job-types.js';
import { validateModelUsage } from './job-model-usage.js';
import {
    type ParamValues,
    type WorkflowDefinition,
    checkWorkflowParams,
    interpolate,
    nodeOf,
} from '../../db/workflows/workflow-schema.js';
import {
    AGENT_TURNS_MAX,
    BRANCH_LIMIT,
    CONTEXT_COST_MAX,
    CONTEXT_TOKENS_MAX,
    INT4_MAX,
    INT4_MIN,
    LEASE_SECONDS_MAX,
    LIST_LIMIT_DEFAULT,
    MAX_AGENT_MODEL_LENGTH,
    LIST_LIMIT_MAX,
    OUTPUT_LIMIT,
    PR_URL,
    PR_URL_LIMIT,
    STATUSES,
    SUMMARY_LIMIT,
    WAIT_TIMEOUT_DEFAULT_S,
    WAIT_TIMEOUT_MAX_S,
    WORKER_NAME_LIMIT,
    executorReason,
    leaseSeconds,
} from './job-limits.js';
import { repoReason } from '../../repo-label.js';
import { MS_PER_SECOND } from '../auth-shared.js';

/**
 * Field-by-field body/query validation for the job routes — everything that turns an untrusted
 * `unknown` into either a typed value or a refusal message, with no Fastify request/store
 * coupling beyond `FastifyReply` for the few helpers that answer directly.
 */

export function validateWorkerField(raw: unknown): { ok: true; value: string } | { ok: false; message: string } {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > WORKER_NAME_LIMIT) {
        return { ok: false, message: 'worker must be a non-empty string' };
    }
    return { ok: true, value: raw };
}

/** The claim body shared, byte for byte, by the job queue and the worktree-reclaim queue. */
export function validateClaimBody(
    fields: Record<string, unknown>
):
    | { ok: true; value: { worker: string; lease: number; readOnlyRuns: boolean; subtasks: boolean } }
    | { ok: false; code: string; message: string } {
    const workerResult = validateWorkerField(fields.worker);
    if (!workerResult.ok) return { ok: false, code: ERROR_CODES.BAD_WORKER, message: workerResult.message };
    const lease = leaseSeconds(fields.leaseSeconds);
    if (lease === null) {
        return {
            ok: false,
            code: ERROR_CODES.BAD_LEASE,
            message: `leaseSeconds must be an integer 1..${LEASE_SECONDS_MAX}`,
        };
    }
    // Anything but true is a driver that does not know a read-only run, so it is offered none.
    return {
        ok: true,
        value: {
            worker: workerResult.value,
            lease,
            readOnlyRuns: fields.readOnlyRuns === true,
            // Read like `readOnlyRuns`: only `true` is the capability to mount another thread's volume (204).
            subtasks: fields.subtasks === true,
        },
    };
}

export function validateCommandField(raw: unknown): { ok: true; value: string } | { ok: false; message: string } {
    if (typeof raw !== 'string' || !raw.trim()) {
        return { ok: false, message: 'command must be a non-empty string' };
    }
    if (raw.length > COMMAND_LIMIT) {
        return { ok: false, message: `command exceeds ${COMMAND_LIMIT} characters` };
    }
    return { ok: true, value: raw };
}

/** A task title, normalized the one way every writer shares; absent or null means none given. */
export function validateTitleField(raw: unknown): { ok: true; value: string | null } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    const result = normalizeTaskTitle(raw);
    return result.ok ? result : { ok: false, message: result.reason };
}

// Absent and explicit null both mean "not given" — what every job queued before the chat carries.
export function validateRepoField(raw: unknown): { ok: true; value: string | null } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false, message: 'repo must be a string' };
    const reason = repoReason(raw);
    if (reason) return { ok: false, message: reason };
    return { ok: true, value: raw };
}

export function validateExecutorField(
    raw: unknown
): { ok: true; value: string | null } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    if (typeof raw !== 'string') return { ok: false, message: 'executor must be a string' };
    const reason = executorReason(raw);
    if (reason) return { ok: false, message: reason };
    return { ok: true, value: raw };
}

/**
 * The model a create or a follow-up chooses: absent or null means none (the profile's model
 * runs), otherwise a name of 1 to `MAX_AGENT_MODEL_LENGTH` characters after trimming.
 */
export function validateModelField(raw: unknown): { ok: true; value: string | null } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    const model = typeof raw === 'string' ? raw.trim() : '';
    if (!model || model.length > MAX_AGENT_MODEL_LENGTH) {
        return { ok: false, message: `model must be a name of 1 to ${MAX_AGENT_MODEL_LENGTH} characters` };
    }
    return { ok: true, value: model };
}

/**
 * The scope an executor selection names (issue 391): absent means `user` — the pre-391 meaning,
 * which keeps every body that predates the field valid — and anything outside the pair refuses.
 * An explicit scope is never overridden: a selection names its scope and profile unambiguously.
 */
export function validateExecutorScopeField(
    raw: unknown
): { ok: true; value: ExecutorScope } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: USER_SCOPE };
    if (!EXECUTOR_SCOPES.includes(raw as ExecutorScope)) {
        return { ok: false, message: `executorScope must be one of: ${EXECUTOR_SCOPES.join(', ')}` };
    }
    return { ok: true, value: raw as ExecutorScope };
}

/**
 * The skills a task selects: absent or null means none. A well-formed name list —
 * bounded, no duplicates — is this function's business; whether each name is installed is the
 * caller's, which holds the catalog.
 */
export function validateSkillsField(raw: unknown): { ok: true; value: string[] } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: [] };
    if (!Array.isArray(raw)) return { ok: false, message: 'skills must be an array of skill names' };
    if (raw.length > MAX_TASK_SKILLS) return { ok: false, message: `skills holds at most ${MAX_TASK_SKILLS} names` };
    for (const name of raw) {
        if (typeof name !== 'string' || name.length > SKILL_NAME_LIMIT || !SKILL_NAME.test(name)) {
            return { ok: false, message: 'every skill must be a skill name: lowercase letters, digits and hyphens' };
        }
    }
    if (new Set(raw).size !== raw.length) return { ok: false, message: 'skills must not repeat a name' };
    return { ok: true, value: raw as string[] };
}

/** The create body's `baseBranch`: absent or null is the remote default, otherwise a name `isBranchName` accepts. */
export function validateBaseBranchField(
    raw: unknown
): { ok: true; value: string | null } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: null };
    if (typeof raw !== 'string' || !isBranchName(raw)) {
        return { ok: false, message: 'baseBranch must be a git branch name of at most 255 characters' };
    }
    return { ok: true, value: raw };
}

/**
 * The uploads a create or follow-up carries: absent or null means none, otherwise an array of at most
 * `MAX_FILES_PER_REQUEST` distinct file ids. Whose they are and whether they are ready is the store's.
 */
export function validateAttachmentsField(raw: unknown): { ok: true; value: string[] } | { ok: false; message: string } {
    if (raw === undefined || raw === null) return { ok: true, value: [] };
    if (!Array.isArray(raw) || !raw.every((id) => typeof id === 'string' && UUID.test(id))) {
        return { ok: false, message: 'attachments must be an array of attachment ids' };
    }
    if (raw.length > MAX_FILES_PER_REQUEST) {
        return { ok: false, message: `attachments takes at most ${MAX_FILES_PER_REQUEST} ids` };
    }
    const ids = (raw as string[]).map((id) => id.toLowerCase());
    if (new Set(ids).size !== ids.length) return { ok: false, message: 'attachments must not repeat an id' };
    return { ok: true, value: ids };
}

export interface ResolvedWorkflow {
    id: string;
    name: string;
    node: string;
    snapshot: WorkflowDefinition;
    params: ParamValues;
}

/**
 * The root row runs the ENTRY node's prompt, interpolated now with the member's own words — the
 * graph's first run IS the task. `{{command}}` carries the chat line; `{{param.*}}` the validated
 * values; `{{node.*}}` is empty HERE by definition (no run of this thread exists yet). The same
 * cap applies to the built command as to a raw one.
 */
export function buildWorkflowSelection(
    found: { id: string; name: string; definition: WorkflowDefinition },
    workflowParams: unknown,
    command: string
): { ok: true; value: ResolvedWorkflow; command: string } | { ok: false; code: string; message: string } {
    const definition = found.definition;
    // The declared parameters are code-enforced, not prompt-discipline: a parametrized workflow
    // must never launch on a guess, so a missing or malformed value refuses HERE — a 400 to the
    // composer, not a runner improvising.
    const checked = checkWorkflowParams(definition, workflowParams);
    if (!checked.ok) return { ok: false, code: checked.refusal.code, message: checked.refusal.message };
    const entry = nodeOf(definition, definition.entry);
    if (!entry) return { ok: false, code: ERROR_CODES.BAD_WORKFLOW, message: 'workflow has no entry node' };
    const interpolated = interpolate(entry.prompt, {
        nodeOutput: () => '',
        param: (name) => checked.values[name] ?? '',
        command,
    });
    if (interpolated.length > COMMAND_LIMIT) {
        return { ok: false, code: ERROR_CODES.BAD_COMMAND, message: `command exceeds ${COMMAND_LIMIT} characters` };
    }
    return {
        ok: true,
        value: {
            id: found.id,
            // The resolved record's NAME, frozen on the task as workflow_name — the same trust
            // pattern as created_by: it travels from the record the store resolved, never off the
            // body, which only NAMES a workflow to resolve.
            name: found.name,
            node: definition.entry,
            snapshot: definition,
            params: checked.values,
        },
        command: interpolated,
    };
}

export interface CompleteFields {
    status: JobOutcome;
    exitCode: number | null;
    output: string | null;
    contextTokens: number | null;
    contextCostUsd: number | null;
    modelUsage: ModelUsage[] | null;
    agentTurns: number | null;
    setupMs: number | null;
    summary: string | null;
    failureKind: FailureKind | null;
    failureCause: FailureCause | null;
    evidence: RecordedEvidence | null;
    /** A subtask's answer to "did the files change"; null when none was sent (204). */
    sourceChanged: SourceChanged | null;
}

/**
 * The structured terminal reasons a verdict may name. The route is the value
 * boundary: anything not in this list is refused, so the stored column is always one of these
 * spellings or null — "not a failure".
 */
export const FAILURE_KINDS: readonly FailureKind[] = [
    'timeout',
    'cache_lost',
    'blocked',
    'gate',
    'publish',
    'helper',
    'services',
    'config',
    'policy',
    'checkpoint_unrestorable',
    'attachment_unavailable',
    'skill_unavailable',
    'runner_error',
];

/** The causes a `gate`, `publish` or `helper` failure may name, and only those kinds. */
export const FAILURE_CAUSES: readonly FailureCause[] = [
    'verification',
    'conflict',
    'denied',
    'config',
    'transport',
    'environment',
    'unknown',
];
const CAUSED_KINDS: readonly FailureKind[] = ['gate', 'publish', 'helper'];

/** Why a verdict's `failureCause` is refused, or null: one of the causes, under a kind that carries one. */
function failureCauseRefusal(fields: Record<string, unknown>): string | null {
    const { failureCause, failureKind } = fields;
    if (failureCause === undefined || failureCause === null) return null;
    if (!FAILURE_CAUSES.includes(failureCause as FailureCause)) {
        return `failureCause must be one of ${FAILURE_CAUSES.join(', ')} or null`;
    }
    if (fields.status === 'succeeded') return 'a succeeded run carries no failureCause';
    if (!CAUSED_KINDS.includes(failureKind as FailureKind)) {
        return `failureCause rides only a failureKind of ${CAUSED_KINDS.join(', ')}`;
    }
    return null;
}

function badFailureKind(failureKind: unknown): boolean {
    return failureKind !== undefined && failureKind !== null && !FAILURE_KINDS.includes(failureKind as FailureKind);
}

function badExitCode(exitCode: unknown): boolean {
    return (
        exitCode !== undefined &&
        exitCode !== null &&
        (!Number.isInteger(exitCode) || (exitCode as number) < INT4_MIN || (exitCode as number) > INT4_MAX)
    );
}

function badOutputField(output: unknown): boolean {
    return output !== undefined && output !== null && typeof output !== 'string';
}

function badContextTokens(contextTokens: unknown): boolean {
    return (
        contextTokens !== undefined &&
        contextTokens !== null &&
        (!Number.isInteger(contextTokens) ||
            (contextTokens as number) < 0 ||
            (contextTokens as number) > CONTEXT_TOKENS_MAX)
    );
}

function badContextCost(contextCostUsd: unknown): boolean {
    return (
        contextCostUsd !== undefined &&
        contextCostUsd !== null &&
        (typeof contextCostUsd !== 'number' ||
            !Number.isFinite(contextCostUsd) ||
            (contextCostUsd as number) < 0 ||
            (contextCostUsd as number) > CONTEXT_COST_MAX)
    );
}

// The close-time agent-turn count: optional, and absent means unmeasured — the never-zero
// contract puts the boundary at the route, so a malformed report cannot write a
// plausible-looking zero over a run nobody counted. Capped at PostgreSQL's int4 maximum,
// because `job.agent_turns` is an int and an out-of-range value would fail the verdict's
// transaction, leaving a finished run unsettled.
function badAgentTurns(agentTurns: unknown): boolean {
    return (
        agentTurns !== undefined &&
        agentTurns !== null &&
        (!Number.isInteger(agentTurns) || (agentTurns as number) < 0 || (agentTurns as number) > AGENT_TURNS_MAX)
    );
}

// How long `environment.setup` ran before the agent: optional, absent means none ran.
// A non-negative safe integer of milliseconds, so the bigint column always takes it.
function badSetupMs(setupMs: unknown): boolean {
    return setupMs !== undefined && setupMs !== null && (!Number.isSafeInteger(setupMs) || (setupMs as number) < 0);
}

function badSummaryField(summary: unknown): boolean {
    return summary !== undefined && summary !== null && typeof summary !== 'string';
}

/** The last scalar checks of a complete body — the close-time summary, the failure kind, the tree change. */
function closingFieldRefusal(fields: Record<string, unknown>): { code: string; message: string } | null {
    if (badSummaryField(fields.summary)) {
        return { code: ERROR_CODES.BAD_SUMMARY, message: 'summary must be a string or null' };
    }
    if (badFailureKind(fields.failureKind)) {
        return {
            code: ERROR_CODES.BAD_FAILURE_KIND,
            message: `failureKind must be one of ${FAILURE_KINDS.join(', ')} or null`,
        };
    }
    if (fields.status === 'succeeded' && fields.failureKind !== undefined && fields.failureKind !== null) {
        return { code: ERROR_CODES.BAD_FAILURE_KIND, message: 'a succeeded run carries no failureKind' };
    }
    if (fields.sourceChanged !== undefined && fields.sourceChanged !== null && !isSourceChanged(fields.sourceChanged)) {
        return {
            code: ERROR_CODES.BAD_BODY,
            message: `sourceChanged must be one of ${SOURCE_CHANGED_ANSWERS.join(', ')} or null`,
        };
    }
    const causeRefusal = failureCauseRefusal(fields);
    if (causeRefusal !== null) return { code: ERROR_CODES.BAD_FAILURE_KIND, message: causeRefusal };
    if (badEvidence(fields.evidence)) {
        return {
            code: ERROR_CODES.BAD_EVIDENCE,
            message: `evidence must be {treeBefore, treeAfter: string|null, gates: ${GATES_OUTCOMES.join('|')}} or null`,
        };
    }
    return null;
}

/** A fingerprint is `HEAD:sha256`, far under this; the bound refuses a payload built to bloat the row. */
const FINGERPRINT_LIMIT = 256;

const badFingerprint = (value: unknown): boolean =>
    value !== null && (typeof value !== 'string' || value === '' || value.length > FINGERPRINT_LIMIT);

function badEvidence(evidence: unknown): boolean {
    if (evidence === undefined || evidence === null) return false;
    if (typeof evidence !== 'object' || Array.isArray(evidence)) return true;
    const { treeBefore, treeAfter, gates } = evidence as Record<string, unknown>;
    return (
        badFingerprint(treeBefore) ||
        badFingerprint(treeAfter) ||
        !GATES_OUTCOMES.includes(gates as RecordedEvidence['gates'])
    );
}

/** The measured fields of a complete body, before the close-time pair — every bounded number. */
function measuredFieldRefusal(fields: Record<string, unknown>): { code: string; message: string } | null {
    const { status, exitCode, output, contextTokens, contextCostUsd, agentTurns, setupMs } = fields;
    if (status !== 'succeeded' && status !== 'failed') {
        return { code: ERROR_CODES.BAD_STATUS, message: "status must be 'succeeded' or 'failed'" };
    }
    if (badExitCode(exitCode)) {
        return {
            code: ERROR_CODES.BAD_EXIT_CODE,
            message: `exitCode must be an integer ${INT4_MIN}..${INT4_MAX} or null`,
        };
    }
    if (badOutputField(output)) {
        return { code: ERROR_CODES.BAD_OUTPUT, message: 'output must be a string or null' };
    }
    if (badContextTokens(contextTokens)) {
        return {
            code: ERROR_CODES.BAD_CONTEXT,
            message: `contextTokens must be an integer 0..${CONTEXT_TOKENS_MAX}`,
        };
    }
    if (badContextCost(contextCostUsd)) {
        return {
            code: ERROR_CODES.BAD_CONTEXT,
            message: `contextCostUsd must be a number 0..${CONTEXT_COST_MAX}`,
        };
    }
    if (badAgentTurns(agentTurns)) {
        return {
            code: ERROR_CODES.BAD_AGENT_TURNS,
            message: `agentTurns must be an integer 0..${AGENT_TURNS_MAX}`,
        };
    }
    if (badSetupMs(setupMs)) {
        return { code: ERROR_CODES.BAD_SETUP_MS, message: 'setupMs must be a non-negative integer of milliseconds' };
    }
    return null;
}

// Empty is none, the same contract the store and the docs state: null is unmeasured,
// never an empty string. Bounded by codepoint, so the cap never splits a surrogate pair.
const summaryValue = (summary: unknown): string | null =>
    typeof summary === 'string' && summary.trim() ? [...summary.trim()].slice(0, SUMMARY_LIMIT).join('') : null;

/** The validated record, rebuilt field by field so no extra key rides into the row. */
function evidenceValue(evidence: unknown): RecordedEvidence | null {
    if (typeof evidence !== 'object' || evidence === null) return null;
    const { treeBefore, treeAfter, gates } = evidence as RecordedEvidence;
    return { treeBefore, treeAfter, gates };
}

export function validateCompleteFields(
    fields: Record<string, unknown>
): { ok: true; value: CompleteFields } | { ok: false; code: string; message: string } {
    const { status, exitCode, output, contextTokens, contextCostUsd, agentTurns, summary, failureKind } = fields;
    const refusal = measuredFieldRefusal(fields) ?? closingFieldRefusal(fields);
    if (refusal !== null) return { ok: false, ...refusal };
    const modelUsage = validateModelUsage(fields.modelUsage);
    if (!modelUsage.ok) return { ok: false, code: ERROR_CODES.BAD_CONTEXT, message: modelUsage.message };
    return {
        ok: true,
        value: {
            status: status as JobOutcome,
            exitCode: (exitCode as number | undefined) ?? null,
            output: typeof output === 'string' ? output.slice(0, OUTPUT_LIMIT) : null,
            contextTokens: (contextTokens as number | undefined) ?? null,
            contextCostUsd: (contextCostUsd as number | undefined) ?? null,
            modelUsage: modelUsage.value,
            agentTurns: (agentTurns as number | undefined) ?? null,
            setupMs: (fields.setupMs as number | undefined) ?? null,
            summary: summaryValue(summary),
            failureKind: (failureKind as FailureKind | undefined) ?? null,
            failureCause: (fields.failureCause as FailureCause | undefined) ?? null,
            evidence: evidenceValue(fields.evidence),
            sourceChanged: (fields.sourceChanged as SourceChanged | undefined) ?? null,
        },
    };
}

export interface Publication {
    repo: string;
    prNumber: number;
    prUrl: string;
    headBranch: string;
    baseBranch: string;
}

/** A branch name the board stores: 1..BRANCH_LIMIT characters of `[\w./-]`. */
export const isBranchField = (value: unknown): value is string =>
    typeof value === 'string' && value.length >= 1 && value.length <= BRANCH_LIMIT && !/[^\w./-]/.test(value);

/**
 * The publication a run reports beside a successful publish (036): optional and null, and
 * shape-validated rather than trusted — a forged report must not pin another org's repository
 * onto this thread. The cross-check against the leased job's OWN repo label is the store's,
 * inside the verdict's transaction.
 */
export function validatePublication(
    raw: unknown
): { ok: true; value: Publication | null } | { ok: false; message: string } {
    if (raw === null || raw === undefined) return { ok: true, value: null };
    if (typeof raw !== 'object') return { ok: false, message: 'publication must be an object or null' };
    const pub = raw as Record<string, unknown>;
    const { repo, prNumber, prUrl, headBranch, baseBranch } = pub;
    if (typeof repo !== 'string' || repoReason(repo) !== null) {
        return { ok: false, message: 'publication.repo must be an owner/name' };
    }
    if (!Number.isInteger(prNumber) || (prNumber as number) < 1 || (prNumber as number) > INT4_MAX) {
        return { ok: false, message: `publication.prNumber must be an integer 1..${INT4_MAX}` };
    }
    if (typeof prUrl !== 'string' || prUrl.length > PR_URL_LIMIT || !PR_URL.test(prUrl)) {
        return { ok: false, message: 'publication.prUrl must be a github.com pull url' };
    }
    for (const [key, value] of [
        ['headBranch', headBranch],
        ['baseBranch', baseBranch],
    ] as const) {
        if (!isBranchField(value)) {
            return { ok: false, message: `publication.${key} must be a branch name (1..${BRANCH_LIMIT})` };
        }
    }
    return {
        ok: true,
        value: {
            repo,
            prNumber: prNumber as number,
            prUrl,
            headBranch: headBranch as string,
            baseBranch: baseBranch as string,
        },
    };
}

/**
 * The verdict a complete body carries, parsed once for `complete` and the staged conclusion alike:
 * the board fingerprints the parsed value, so the two routes must never parse apart.
 */
export function validateVerdictBody(
    fields: Record<string, unknown>
):
    | { ok: true; value: CompleteFields & { publication: Publication | null } }
    | { ok: false; code: string; message: string } {
    const parsed = validateCompleteFields(fields);
    if (!parsed.ok) return parsed;
    const publication = validatePublication(fields.publication ?? null);
    if (!publication.ok) return { ok: false, code: ERROR_CODES.BAD_PUBLICATION, message: publication.message };
    return { ok: true, value: { ...parsed.value, publication: publication.value } };
}

export function validateListQuery(query: {
    status?: string;
    limit?: string;
    repo?: string;
}):
    | { ok: true; value: { status: JobStatus | 'terminal' | undefined; repo: string | undefined; limit: number } }
    | { ok: false; code: string; message: string } {
    // 'terminal' is the one pseudo-status: every settled verdict at once, so a completed-jobs
    // view can bound its request instead of filtering a newest-N window client-side and losing
    // finished runs behind a busy queue.
    if (query.status !== undefined && query.status !== 'terminal' && !STATUSES.includes(query.status as JobStatus)) {
        return {
            ok: false,
            code: ERROR_CODES.BAD_STATUS,
            message: `status must be one of ${STATUSES.join(', ')} or 'terminal'`,
        };
    }
    const limit = query.limit === undefined ? LIST_LIMIT_DEFAULT : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
        return { ok: false, code: ERROR_CODES.BAD_LIMIT, message: `limit must be an integer 1..${LIST_LIMIT_MAX}` };
    }
    const repo = query.repo;
    // Fastify's query parser hands repeated keys over as an array, so the shape is checked before
    // use — a malformed filter is a 400, never a TypeError.
    if (repo !== undefined && (typeof repo !== 'string' || repoReason(repo) !== null)) {
        const reason = typeof repo === 'string' ? repoReason(repo) : 'repo must be a string';
        return { ok: false, code: ERROR_CODES.BAD_REPO, message: reason ?? 'repo must be owner/name' };
    }
    return { ok: true, value: { status: query.status as JobStatus | 'terminal' | undefined, repo, limit } };
}

/**
 * The settle long-poll's query: `waitFor` takes the one value `terminal`, and
 * `timeout` is whole seconds `1..${WAIT_TIMEOUT_MAX_S}` — smaller is refused, larger is clamped
 * to the server-side cap rather than refused, since the ask is "as long as you allow". Absent,
 * `timeout` waits the default. A value without `waitFor=terminal` is refused — there is no
 * second valid spelling of "don't wait" beside leaving the parameters off, and a typo must not
 * read as one. `null` on success means no wait was requested: the read answers as it always did.
 */
export function validateWaitQuery(query: {
    waitFor?: unknown;
    timeout?: unknown;
}): { ok: true; value: { timeoutMs: number } | null } | { ok: false; code: string; message: string } {
    const waitFor = query.waitFor;
    if (waitFor === undefined && query.timeout === undefined) return { ok: true, value: null };
    if (waitFor === undefined) {
        return { ok: false, code: ERROR_CODES.BAD_TIMEOUT, message: 'timeout requires waitFor=terminal' };
    }
    if (waitFor !== 'terminal') {
        return { ok: false, code: ERROR_CODES.BAD_WAIT_FOR, message: "waitFor must be 'terminal'" };
    }
    const timeout = query.timeout;
    if (timeout === undefined) {
        return { ok: true, value: { timeoutMs: WAIT_TIMEOUT_DEFAULT_S * MS_PER_SECOND } };
    }
    // One shape check, one refusal: not a string (a repeated key arrives as an array), not all
    // digits (fractional, signed, empty, space-prefixed), or the digit `0` — all the same
    // "not an integer 1..N" answer. A digit string past the cap clamps below, never NaNs.
    if (typeof timeout !== 'string' || !/^\d+$/.test(timeout) || Number(timeout) < 1) {
        return {
            ok: false,
            code: ERROR_CODES.BAD_TIMEOUT,
            message: `timeout must be an integer 1..${WAIT_TIMEOUT_MAX_S} (seconds)`,
        };
    }
    return { ok: true, value: { timeoutMs: Math.min(Number(timeout), WAIT_TIMEOUT_MAX_S) * MS_PER_SECOND } };
}
