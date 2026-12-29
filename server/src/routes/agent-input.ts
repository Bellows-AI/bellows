import {
    AGENT_ACCESSES,
    AGENT_DESCRIPTION_LIMIT,
    AGENT_ENUM_MAX_VALUES,
    AGENT_ENUM_VALUE_LIMIT,
    AGENT_MAX_PARAMS,
    AGENT_MAX_REPOS,
    AGENT_NAME_LIMIT,
    AGENT_PARAM_DEFAULT_LENGTH,
    AGENT_PARAM_DESCRIPTION_LIMIT,
    AGENT_PARAM_MAP_VALUE_LIMIT,
    AGENT_PARAM_MAX_LENGTH,
    AGENT_PARAM_NAME,
    AGENT_PARAM_PATTERN_LIMIT,
    AGENT_PARAM_TYPES,
    AGENT_PROMPT_LIMIT,
    AGENT_SLUG,
    ERROR_CODES,
    type AgentAccess,
    type AgentParam,
    type AgentParamType,
    type AgentWrite,
    agentParamNamesOf,
    isAgentAccess,
    READ_ONLY_WORKFLOW_MESSAGE,
} from '@factory-ai/core/contract';
import { isSafePattern } from '../db/workflows/workflow-pattern.js';
import { UUID } from '../identifiers.js';
import { repoReason } from '../repo-label.js';
import {
    validateBaseBranchField,
    validateExecutorField,
    validateModelField,
    validateRepoField,
    validateSkillsField,
} from './jobs/job-field-validation.js';

export type Parsed<T> = { ok: true; value: T } | { ok: false; code: string; message: string };
const fail = (code: string, message: string): { ok: false; code: string; message: string } => ({
    ok: false,
    code,
    message,
});
const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });

/** `AgentWrite` before `paramMap` is checked against its workflow's declared parameters. */
export type AgentDraft = Omit<AgentWrite, 'paramMap'> & { rawParamMap: unknown };

const PARAM_KEYS = new Set(['name', 'type', 'required', 'untrusted', 'description', 'maxLength', 'pattern', 'values']);

/** The `required` and `untrusted` flags: booleans, the latter on string parameters only. */
function checkParamFlags(o: Record<string, unknown>, at: string, type: AgentParamType): Parsed<never> | null {
    const code = ERROR_CODES.BAD_AGENT_PARAMS;
    if (o.required !== undefined && typeof o.required !== 'boolean') {
        return fail(code, `${at}.required must be a boolean`);
    }
    if (o.untrusted !== undefined && typeof o.untrusted !== 'boolean') {
        return fail(code, `${at}.untrusted must be a boolean`);
    }
    if (type !== 'string' && o.untrusted === true) {
        return fail(code, `${at}.untrusted applies to string parameters only`);
    }
    return null;
}

/** The object, key, name, type, required and untrusted checks; the base declaration every parameter shares. */
function checkParamHead(raw: unknown, at: string): Parsed<AgentParam> {
    const code = ERROR_CODES.BAD_AGENT_PARAMS;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail(code, `${at} must be an object`);
    const o = raw as Record<string, unknown>;
    for (const key of Object.keys(o)) {
        if (!PARAM_KEYS.has(key)) return fail(code, `${at}.${key} is not a known key`);
    }
    if (typeof o.name !== 'string' || !AGENT_PARAM_NAME.test(o.name)) {
        return fail(code, `${at}.name must be lowercase letters, digits and hyphens, at most 64 characters`);
    }
    if (!AGENT_PARAM_TYPES.includes(o.type as AgentParamType)) {
        return fail(code, `${at}.type must be one of: ${AGENT_PARAM_TYPES.join(', ')}`);
    }
    const type = o.type as AgentParamType;
    const flags = checkParamFlags(o, at, type);
    if (flags !== null) return flags;
    return ok({
        name: o.name,
        type,
        required: (o.required as boolean | undefined) ?? true,
        untrusted: (o.untrusted as boolean | undefined) ?? false,
    });
}

function checkParamDescription(o: Record<string, unknown>, at: string, param: AgentParam): Parsed<AgentParam> {
    if (o.description === undefined) return ok(param);
    const text = typeof o.description === 'string' ? o.description.trim() : '';
    if (!text || text.length > AGENT_PARAM_DESCRIPTION_LIMIT) {
        return fail(
            ERROR_CODES.BAD_AGENT_PARAMS,
            `${at}.description must be 1 to ${AGENT_PARAM_DESCRIPTION_LIMIT} characters`
        );
    }
    param.description = text;
    return ok(param);
}

function checkStringParam(o: Record<string, unknown>, at: string, param: AgentParam): Parsed<AgentParam> {
    const code = ERROR_CODES.BAD_AGENT_PARAMS;
    const max = o.maxLength ?? AGENT_PARAM_DEFAULT_LENGTH;
    if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > AGENT_PARAM_MAX_LENGTH) {
        return fail(code, `${at}.maxLength must be an integer 1..${AGENT_PARAM_MAX_LENGTH}`);
    }
    param.maxLength = max as number;
    if (o.pattern === undefined) return ok(param);
    if (typeof o.pattern !== 'string' || !o.pattern || o.pattern.length > AGENT_PARAM_PATTERN_LIMIT) {
        return fail(code, `${at}.pattern must be a string of at most ${AGENT_PARAM_PATTERN_LIMIT} characters`);
    }
    if (!isSafePattern(o.pattern)) return fail(code, `${at}.pattern is outside the safe regular expression subset`);
    try {
        new RegExp(`^(?:${o.pattern})$`);
    } catch {
        return fail(code, `${at}.pattern is not a valid regular expression`);
    }
    param.pattern = o.pattern;
    return ok(param);
}

function checkEnumParam(o: Record<string, unknown>, at: string, param: AgentParam): Parsed<AgentParam> {
    const values = o.values;
    const valid =
        Array.isArray(values) &&
        values.length >= 1 &&
        values.length <= AGENT_ENUM_MAX_VALUES &&
        values.every((v) => typeof v === 'string' && v.length >= 1 && v.length <= AGENT_ENUM_VALUE_LIMIT) &&
        new Set(values).size === values.length;
    if (!valid) {
        return fail(
            ERROR_CODES.BAD_AGENT_PARAMS,
            `${at}.values must be 1..${AGENT_ENUM_MAX_VALUES} distinct strings of at most ${AGENT_ENUM_VALUE_LIMIT} characters`
        );
    }
    param.values = values as string[];
    return ok(param);
}

function checkAgentParam(raw: unknown, at: string): Parsed<AgentParam> {
    const code = ERROR_CODES.BAD_AGENT_PARAMS;
    const head = checkParamHead(raw, at);
    if (!head.ok) return head;
    const o = raw as Record<string, unknown>;
    const described = checkParamDescription(o, at, head.value);
    if (!described.ok) return described;
    const type = head.value.type;
    if (type !== 'string' && (o.maxLength !== undefined || o.pattern !== undefined)) {
        return fail(code, `${at}.maxLength and ${at}.pattern apply to string parameters only`);
    }
    if (type !== 'enum' && o.values !== undefined) return fail(code, `${at}.values applies to enum parameters only`);
    if (type === 'string') return checkStringParam(o, at, head.value);
    if (type === 'enum') return checkEnumParam(o, at, head.value);
    return ok(head.value);
}

/** The `params` field: absent or null is none; otherwise at most 16 closed declarations with distinct names. */
export function checkAgentParams(raw: unknown): Parsed<AgentParam[]> {
    if (raw === undefined || raw === null) return ok([]);
    if (!Array.isArray(raw) || raw.length > AGENT_MAX_PARAMS) {
        return fail(
            ERROR_CODES.BAD_AGENT_PARAMS,
            `params must be an array of at most ${AGENT_MAX_PARAMS} declarations`
        );
    }
    const out: AgentParam[] = [];
    for (const [i, item] of raw.entries()) {
        const one = checkAgentParam(item, `params[${i}]`);
        if (!one.ok) return one;
        if (out.some((p) => p.name === one.value.name)) {
            return fail(ERROR_CODES.BAD_AGENT_PARAMS, `params[${i}].name "${one.value.name}" is declared twice`);
        }
        out.push(one.value);
    }
    return ok(out);
}

/** The template: non-empty, at most 16 KiB, every placeholder a declared `{{param.name}}`. Returned unchanged. */
export function checkPromptTemplate(raw: unknown, params: readonly AgentParam[]): Parsed<string> {
    const code = ERROR_CODES.BAD_PROMPT_TEMPLATE;
    if (typeof raw !== 'string' || !raw.trim()) return fail(code, 'promptTemplate must be a non-empty string');
    if (raw.length > AGENT_PROMPT_LIMIT) return fail(code, `promptTemplate exceeds ${AGENT_PROMPT_LIMIT} characters`);
    const found = agentParamNamesOf(raw);
    if ('bad' in found) return fail(code, `${found.bad} is not a placeholder: write {{param.name}}`);
    const unknown = found.names.find((n) => !params.some((p) => p.name === n));
    if (unknown !== undefined) return fail(code, `{{param.${unknown}}} names a parameter that params does not declare`);
    return ok(raw);
}

/** The refusal message of one `paramMap` entry, or null when its value is a legal string over declared trusted parameters. */
function paramMapEntryReason(key: string, value: unknown, params: readonly AgentParam[]): string | null {
    if (typeof value !== 'string' || !value.trim() || value.length > AGENT_PARAM_MAP_VALUE_LIMIT) {
        return `paramMap.${key} must be a non-empty string of at most ${AGENT_PARAM_MAP_VALUE_LIMIT} characters`;
    }
    const found = agentParamNamesOf(value);
    if ('bad' in found) return `paramMap.${key}: ${found.bad} is not a placeholder: write {{param.name}}`;
    const unknown = found.names.find((n) => !params.some((p) => p.name === n));
    if (unknown !== undefined) return `paramMap.${key}: {{param.${unknown}}} is not a declared parameter`;
    const untrusted = found.names.find((n) => params.find((p) => p.name === n)?.untrusted === true);
    if (untrusted !== undefined) {
        return `paramMap.${key}: {{param.${untrusted}}} is untrusted text and cannot fill a workflow parameter`;
    }
    return null;
}

/**
 * `workflowParams` is the workflow's declared parameter names, null when the agent has no workflow. Coverage is
 * exact; each value is a non-empty string of at most 512 characters whose placeholders are declared agent parameters.
 */
export function checkParamMap(
    raw: unknown,
    workflowParams: readonly string[] | null,
    params: readonly AgentParam[]
): Parsed<Record<string, string> | null> {
    const code = ERROR_CODES.BAD_PARAM_MAP;
    if (workflowParams === null) {
        return raw === undefined || raw === null ? ok(null) : fail(code, 'paramMap requires workflowId');
    }
    const map = raw === undefined || raw === null ? {} : raw;
    if (typeof map !== 'object' || Array.isArray(map)) return fail(code, 'paramMap must be an object of strings');
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
        if (!workflowParams.includes(key)) {
            return fail(code, `paramMap names "${key}", which the workflow does not declare`);
        }
        const reason = paramMapEntryReason(key, value, params);
        if (reason !== null) return fail(code, reason);
    }
    const missing = workflowParams.find((name) => !Object.hasOwn(map, name));
    if (missing !== undefined) return fail(code, `paramMap must cover the workflow parameter "${missing}"`);
    return ok(map as Record<string, string>);
}

function checkRepos(raw: unknown): Parsed<string[]> {
    const code = ERROR_CODES.BAD_AGENT_REPOS;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > AGENT_MAX_REPOS) {
        return fail(code, `repos must be an array of 1 to ${AGENT_MAX_REPOS} repositories (owner/name)`);
    }
    for (const repo of raw) {
        const reason = typeof repo === 'string' ? repoReason(repo) : 'every repos entry must be a string';
        if (reason) return fail(code, reason);
    }
    if (new Set(raw).size !== raw.length) return fail(code, 'repos must not repeat a repository');
    return ok(raw as string[]);
}

type Identity = { slug: string; name: string; description: string };

function checkIdentity(fields: Record<string, unknown>): Parsed<Identity> {
    const { slug } = fields;
    if (typeof slug !== 'string' || !AGENT_SLUG.test(slug) || UUID.test(slug)) {
        return fail(
            ERROR_CODES.BAD_AGENT_SLUG,
            'slug must be 1 to 63 lowercase letters, digits or hyphens, start with a letter or digit, and not be a uuid'
        );
    }
    const name = typeof fields.name === 'string' ? fields.name.trim() : '';
    if (!name || name.length > AGENT_NAME_LIMIT) {
        return fail(ERROR_CODES.BAD_NAME, `name must be 1 to ${AGENT_NAME_LIMIT} characters`);
    }
    const rawDescription = fields.description ?? '';
    const description = typeof rawDescription === 'string' ? rawDescription.trim() : null;
    if (description === null || description.length > AGENT_DESCRIPTION_LIMIT) {
        return fail(
            ERROR_CODES.BAD_BODY,
            `description must be a string of at most ${AGENT_DESCRIPTION_LIMIT} characters`
        );
    }
    return ok({ slug, name, description });
}

function checkRepoTarget(fields: Record<string, unknown>): Parsed<{ repos: string[]; repo: string }> {
    const repos = checkRepos(fields.repos);
    if (!repos.ok) return repos;
    const repo = validateRepoField(fields.repo);
    if (!repo.ok) return fail(ERROR_CODES.BAD_REPO, repo.message);
    if (repo.value === null || !repos.value.includes(repo.value)) {
        return fail(ERROR_CODES.BAD_REPO, 'repo must be one of repos');
    }
    return ok({ repos: repos.value, repo: repo.value });
}

type Launch = Pick<AgentWrite, 'baseBranch' | 'executor' | 'skills' | 'model' | 'enabled'>;

/** `access`, absent as it is (the store keeps its own), and never `read` beside a workflow. */
function checkAccess(raw: unknown, workflowId: string | null): Parsed<AgentAccess | undefined> {
    if (raw === undefined) return ok(undefined);
    if (!isAgentAccess(raw)) {
        return fail(ERROR_CODES.BAD_AGENT_ACCESS, `access must be one of: ${AGENT_ACCESSES.join(', ')}`);
    }
    if (raw === 'read' && workflowId !== null) return fail(ERROR_CODES.BAD_WORKFLOW, READ_ONLY_WORKFLOW_MESSAGE);
    return ok(raw);
}

/** The launch fields, each through the validator `POST /api/jobs` uses. */
function checkLaunchFields(fields: Record<string, unknown>): Parsed<Launch> {
    const baseBranch = validateBaseBranchField(fields.baseBranch);
    if (!baseBranch.ok) return fail(ERROR_CODES.BAD_BASE_BRANCH, baseBranch.message);
    const executor = validateExecutorField(fields.executor);
    if (!executor.ok) return fail(ERROR_CODES.BAD_EXECUTOR, executor.message);
    if (executor.value === null) {
        return fail(ERROR_CODES.BAD_EXECUTOR, 'executor is required: name an organization executor');
    }
    const skills = validateSkillsField(fields.skills);
    if (!skills.ok) return fail(ERROR_CODES.BAD_SKILLS, skills.message);
    const model = validateModelField(fields.model);
    if (!model.ok) return fail(ERROR_CODES.BAD_BODY, model.message);
    if (fields.enabled !== undefined && typeof fields.enabled !== 'boolean') {
        return fail(ERROR_CODES.BAD_BODY, 'enabled must be a boolean');
    }
    return ok({
        baseBranch: baseBranch.value,
        executor: executor.value,
        skills: skills.value,
        model: model.value,
        enabled: fields.enabled,
    });
}

/** Shape-checks a create or replacement body with the launch validators; the store-dependent checks follow in the route. */
export function parseAgentBody(fields: Record<string, unknown>): Parsed<AgentDraft> {
    const identity = checkIdentity(fields);
    if (!identity.ok) return identity;
    const params = checkAgentParams(fields.params);
    if (!params.ok) return params;
    const promptTemplate = checkPromptTemplate(fields.promptTemplate, params.value);
    if (!promptTemplate.ok) return promptTemplate;
    const rawWorkflow = fields.workflowId ?? null;
    if (rawWorkflow !== null && (typeof rawWorkflow !== 'string' || !UUID.test(rawWorkflow))) {
        return fail(ERROR_CODES.BAD_WORKFLOW, 'workflowId must be a workflow id');
    }
    const access = checkAccess(fields.access, rawWorkflow);
    if (!access.ok) return access;
    const target = checkRepoTarget(fields);
    if (!target.ok) return target;
    const launch = checkLaunchFields(fields);
    if (!launch.ok) return launch;
    return ok({
        ...identity.value,
        promptTemplate: promptTemplate.value,
        params: params.value,
        workflowId: rawWorkflow,
        rawParamMap: fields.paramMap,
        ...target.value,
        ...launch.value,
        access: access.value,
    });
}

/** Completes a draft once the workflow (if any) is resolved: `workflowParams` is its declared parameter names, or null. */
export function finishAgentWrite(draft: AgentDraft, workflowParams: readonly string[] | null): Parsed<AgentWrite> {
    const paramMap = checkParamMap(draft.rawParamMap, workflowParams, draft.params);
    if (!paramMap.ok) return paramMap;
    const { rawParamMap: _raw, ...rest } = draft;
    return ok({ ...rest, paramMap: paramMap.value });
}
