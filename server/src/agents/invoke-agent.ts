import { createHash } from 'node:crypto';
import {
    ERROR_CODES,
    githubThreadOf,
    parseReplyTarget,
    renderAgentParamMap,
    renderAgentPrompt,
    type AgentInputValue,
    type AgentParam,
    type AgentInvocationSource,
    type AgentView,
} from '@factory-ai/core/contract';
import type {
    AgentActor,
    AgentInvokeInput,
    AgentInvokeResult,
    AgentInvokeStore,
    AgentLinkInput,
} from '../db/agents/agent-invoke.js';
import { snapshotOf } from '../db/agents/agent-store.js';
import type { WorkflowDefinition } from '../db/workflows/workflow-schema.js';
import type { WorkflowStore } from '../db/workflows/workflow-store.js';
import type { OrgRuntime } from '../orgs.js';

/**
 * The validators the HTTP layer owns (`routes/`), passed in so this module imports nothing from it: the route and any
 * internal caller hand over the same three functions.
 */
export interface InvokeChecks {
    /** The command check of ordinary task creation: a non-empty string within `COMMAND_LIMIT`. */
    validateCommandField(raw: unknown): { ok: true; value: string } | { ok: false; message: string };
    validateBaseBranchField(raw: unknown): { ok: true; value: string | null } | { ok: false; message: string };
    checkParamMap(
        raw: unknown,
        workflowParams: readonly string[] | null,
        params: readonly AgentParam[]
    ): { ok: true; value: Record<string, string> | null } | { ok: false };
    checkReposVisible(
        repos: NonNullable<OrgRuntime['repos']>,
        selection: readonly { owner: string; name: string }[],
        opts: { subject: string }
    ): Promise<{ ok: true } | { ok: false; status?: number; code: string; message: string }>;
    buildWorkflowSelection(
        found: { id: string; name: string; definition: WorkflowDefinition },
        workflowParams: unknown,
        command: string
    ):
        | { ok: true; value: NonNullable<AgentInvokeInput['workflow']>; command: string }
        | { ok: false; code: string; message: string };
}

export interface InvokeDeps {
    checks: InvokeChecks;
    jobs: AgentInvokeStore;
    workflows: Pick<WorkflowStore, 'getOrgLevel'> | null;
    /** The org's tracked repositories (the installation's list); null skips the reply reachability check. */
    repos: OrgRuntime['repos'] | null;
}

/**
 * What a channel asks for. `input`, `repo`, `baseBranch`, `reply` and `link` are as the channel received them.
 * `sourceRef` is null for `api` and `ui`, the run URL sent by the Action for `github_action` (validated here), and
 * the comment's `html_url` for `github_comment` (derived by the trigger, never read from a body).
 */
export interface InvokeRequest {
    agent: AgentView;
    source: AgentInvocationSource;
    sourceRef: string | null;
    actor: AgentActor;
    /** The task's author: a member's id, or null for a token or a GitHub commenter. */
    createdBy: string | null;
    dedupeKey: string;
    input: unknown;
    repo: string | null;
    baseBranch: string | null;
    reply: unknown;
    link?: AgentLinkInput | undefined;
    /** A full commit SHA, checked by the channel; a read-only agent only. */
    revision?: string | null | undefined;
}

export type Prepared =
    | { kind: 'ready'; input: AgentInvokeInput; ignored: string[] }
    | { kind: 'done'; result: AgentInvokeResult };

/** The deps of an org's runtime; null when the board has no job store. */
export function invokeDepsOf(
    rt: Pick<OrgRuntime, 'jobs' | 'workflows' | 'repos'> | null,
    checks: InvokeChecks
): InvokeDeps | null {
    return rt?.jobs ? { jobs: rt.jobs, workflows: rt.workflows ?? null, repos: rt.repos ?? null, checks } : null;
}

export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/**
 * Hash (sha256) of what the caller asked for: an absent field equals null, key order and the dedupe key do not count.
 * The revision counts only when one is named, so a call stored before it existed still repeats.
 */
export function fingerprintOf(asked: {
    input?: unknown;
    repo?: unknown;
    baseBranch?: unknown;
    reply?: unknown;
    link?: unknown;
    revision?: unknown;
}): string {
    const body = {
        input: asked.input ?? null,
        repo: asked.repo ?? null,
        base_branch: asked.baseBranch ?? null,
        reply: asked.reply ?? null,
        link: asked.link ?? null,
        revision: asked.revision ?? undefined,
    };
    return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;

type Refusal = Extract<Prepared, { kind: 'done' }>;
const refused = (status: 400 | 404 | 409 | 503, code: string, message: string): Refusal => ({
    kind: 'done',
    result: { kind: 'refused', status, code, message },
});
const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const ACTION_RUN_URL =
    /^https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/actions\/runs\/[0-9]+(?:\/attempts\/[0-9]+)?$/;

/** The stored answer for a repeated key: a replay, a changed-request refusal, or null for a new key. */
async function repeatOf(deps: InvokeDeps, req: InvokeRequest, fingerprint: string): Promise<Refusal | null> {
    const seen = await deps.jobs.invocationByKey(req.agent.id, req.source, req.dedupeKey);
    if (!seen) return null;
    if (seen.fingerprint !== fingerprint) {
        return refused(
            HTTP_CONFLICT,
            ERROR_CODES.DEDUPE_KEY_REUSED,
            'This dedupe_key was already used for a different request'
        );
    }
    return seen.taskId === null
        ? null
        : { kind: 'done', result: { kind: 'replayed', invocationId: seen.invocationId, taskId: seen.taskId } };
}

/** The GitHub Actions run URL of an `github_action` call must belong to one of the agent's repositories. */
function refusedAsBadSourceUrl(req: InvokeRequest): Refusal | null {
    if (req.source !== 'github_action' || req.sourceRef === null) return null;
    const run = ACTION_RUN_URL.exec(req.sourceRef);
    if (run?.[1] !== undefined && req.agent.repos.some((r) => sameRepo(r, run[1] as string))) return null;
    return refused(
        HTTP_BAD_REQUEST,
        ERROR_CODES.BAD_SOURCE_URL,
        "source_url must be a GitHub Actions run URL of one of the agent's repositories"
    );
}

/** A revision is taken for a read-only agent only: a writable task follows its branch. */
function refusedAsBadRevision({ agent, revision }: InvokeRequest): Refusal | null {
    if (!revision || agent.access === 'read') return null;
    return refused(HTTP_BAD_REQUEST, ERROR_CODES.BAD_REVISION, 'revision applies to a read-only agent only');
}

/** The reply target, parsed and held to the allowlist and to what the installation can reach. */
async function replyTargetOf(
    deps: InvokeDeps,
    agent: AgentView,
    reply: unknown
): Promise<{ target: AgentInvokeInput['replyTarget'] } | Refusal> {
    if (reply === null || reply === undefined) return { target: null };
    const parsed = parseReplyTarget(reply);
    if (!parsed.ok) return refused(HTTP_BAD_REQUEST, ERROR_CODES.BAD_REPLY_TARGET, parsed.message);
    const thread = githubThreadOf(parsed.ref);
    const allowed = thread === null ? undefined : agent.repos.find((r) => sameRepo(r, thread.repo));
    if (allowed === undefined) {
        return refused(
            HTTP_BAD_REQUEST,
            ERROR_CODES.BAD_REPLY_TARGET,
            "reply names a repository outside the agent's repositories"
        );
    }
    if (deps.repos) {
        const [owner, name] = allowed.split('/') as [string, string];
        const check = () =>
            deps.checks.checkReposVisible(deps.repos!, [{ owner, name }], { subject: 'the reply repository' });
        let visible = await check();
        // A read that failed is retried once on a fresh list; only a confirmed absence is a verdict.
        if (!visible.ok && visible.status === undefined) {
            deps.repos.invalidate();
            visible = await check();
        }
        if (!visible.ok) {
            const status = visible.status === HTTP_UNAVAILABLE ? HTTP_UNAVAILABLE : HTTP_BAD_REQUEST;
            return refused(status, visible.code, visible.message);
        }
    }
    return { target: parsed.target };
}

/** The workflow half of an agent task, read and re-validated now (the agent holds no foreign key to it). */
async function workflowOf(
    deps: InvokeDeps,
    agent: AgentView,
    rendered: { prompt: string; values: Record<string, AgentInputValue> }
): Promise<
    | {
          record: Awaited<ReturnType<NonNullable<InvokeDeps['workflows']>['getOrgLevel']>>;
          command: string;
          workflow: AgentInvokeInput['workflow'];
      }
    | Refusal
> {
    if (agent.workflow === null) return { record: null, command: rendered.prompt, workflow: null };
    if (!deps.workflows) {
        return refused(HTTP_UNAVAILABLE, ERROR_CODES.AGENTS_UNAVAILABLE, 'No workflow store for this organization');
    }
    const record = await deps.workflows.getOrgLevel(agent.workflow.id);
    if (record === null) {
        return refused(
            HTTP_CONFLICT,
            ERROR_CODES.AGENT_MISCONFIGURED,
            'The agent workflow no longer exists at organization level'
        );
    }
    const map = deps.checks.checkParamMap(
        agent.paramMap,
        record.definition.params.map((p) => p.name),
        agent.params
    );
    if (!map.ok || map.value === null) {
        return refused(
            HTTP_CONFLICT,
            ERROR_CODES.AGENT_MISCONFIGURED,
            'The agent parameter map no longer fits its workflow'
        );
    }
    const selection = deps.checks.buildWorkflowSelection(
        record,
        renderAgentParamMap(map.value, agent.params, rendered.values),
        rendered.prompt
    );
    if (!selection.ok) return refused(HTTP_BAD_REQUEST, selection.code, selection.message);
    return { record, command: selection.command, workflow: selection.value };
}

/**
 * Everything that needs no write: repeat shortcut, agent state, allowlists, reply target, input, workflow. A
 * `ready` result is what `commitInvocation` writes; a `done` one is a replay or a refusal.
 */
export async function prepareInvocation(deps: InvokeDeps, req: InvokeRequest): Promise<Prepared> {
    const { agent } = req;
    const fingerprint = fingerprintOf({ ...req, link: req.link });
    const repeat = await repeatOf(deps, req, fingerprint);
    if (repeat) return repeat;
    if (!agent.enabled) return refused(HTTP_CONFLICT, ERROR_CODES.AGENT_DISABLED, 'The agent is disabled');
    if (agent.botUserId === null) {
        return refused(HTTP_CONFLICT, ERROR_CODES.AGENT_MISCONFIGURED, 'The agent has no bot identity');
    }
    const wanted = req.repo ?? agent.repo;
    const repo = agent.repos.find((r) => sameRepo(r, wanted));
    if (repo === undefined) {
        return refused(
            HTTP_BAD_REQUEST,
            ERROR_CODES.AGENT_REPO_NOT_ALLOWED,
            `"${wanted}" is not one of the agent's repositories`
        );
    }
    const badField = refusedAsBadSourceUrl(req) ?? refusedAsBadRevision(req);
    if (badField) return badField;
    const reply = await replyTargetOf(deps, agent, req.reply);
    if ('kind' in reply) return reply;
    const rendered = renderAgentPrompt(agent, req.input);
    if (!rendered.ok) return refused(HTTP_BAD_REQUEST, ERROR_CODES.BAD_AGENT_INPUT, rendered.message);
    const command = deps.checks.validateCommandField(rendered.prompt);
    if (!command.ok) return refused(HTTP_BAD_REQUEST, ERROR_CODES.BAD_AGENT_INPUT, command.message);
    const branch = deps.checks.validateBaseBranchField(req.baseBranch);
    if (!branch.ok) return refused(HTTP_BAD_REQUEST, ERROR_CODES.BAD_BASE_BRANCH, branch.message);
    const flow = await workflowOf(deps, agent, rendered);
    if ('kind' in flow) return flow;
    return {
        kind: 'ready',
        ignored: rendered.ignored,
        input: {
            agentId: agent.id,
            agentUpdatedAt: agent.updatedAt,
            snapshot: snapshotOf(agent, flow.record),
            source: req.source,
            sourceRef: req.sourceRef,
            dedupeKey: req.dedupeKey,
            fingerprint,
            input: rendered.values,
            replyTarget: reply.target,
            actor: req.actor,
            createdBy: req.createdBy,
            command: flow.command,
            repo,
            baseBranch: req.baseBranch ?? agent.baseBranch,
            workflow: flow.workflow,
            link: req.link ? { ...req.link, repo: req.link.repo.toLowerCase() } : null,
            revision: req.revision ?? null,
        },
    };
}

/** The one transaction; throws what `insertJobInTx` throws (plan limit, inactive organization). */
export function commitInvocation(deps: InvokeDeps, input: AgentInvokeInput): Promise<AgentInvokeResult> {
    return deps.jobs.invokeAgent(input);
}

/** The entry every channel without a launch preflight calls (the comment trigger, the comment trigger and linked follow-ups): prepare, then commit. */
export async function invokeAgent(deps: InvokeDeps, req: InvokeRequest): Promise<AgentInvokeResult> {
    const prepared = await prepareInvocation(deps, req);
    return prepared.kind === 'done' ? prepared.result : commitInvocation(deps, prepared.input);
}
