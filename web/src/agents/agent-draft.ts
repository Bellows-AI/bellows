import {
    AGENT_DESCRIPTION_LIMIT,
    AGENT_ENUM_MAX_VALUES,
    AGENT_ENUM_VALUE_LIMIT,
    AGENT_MAX_PARAMS,
    AGENT_MAX_REPOS,
    AGENT_NAME_LIMIT,
    AGENT_PARAM_DESCRIPTION_LIMIT,
    AGENT_PARAM_MAP_VALUE_LIMIT,
    AGENT_PARAM_MAX_LENGTH,
    AGENT_PARAM_NAME,
    AGENT_PARAM_PATTERN_LIMIT,
    AGENT_PROMPT_LIMIT,
    AGENT_SLUG,
    ERROR_CODES,
    type AgentParam,
    type AgentParamType,
    type AgentView,
    type AgentWrite,
} from '@factory-ai/core/contract';

/** One declared parameter as the form edits it: every input is text, `key` is the React key. */
export interface ParamDraft {
    key: string;
    name: string;
    type: AgentParamType;
    required: boolean;
    /** String parameters only: text written outside the agent's configuration. */
    untrusted: boolean;
    description: string;
    maxLength: string;
    pattern: string;
    /** Enum values, one per line. */
    values: string;
}

export interface AgentDraft {
    name: string;
    slug: string;
    /** True once the slug was typed by hand (or loaded from a stored agent): it stops following the name. */
    slugTouched: boolean;
    description: string;
    promptTemplate: string;
    params: ParamDraft[];
    /** '' = no workflow. */
    workflowId: string;
    paramMap: Record<string, string>;
    repos: string[];
    repo: string;
    /** '' = the repository's default branch. */
    baseBranch: string;
    executor: string;
    skills: string[];
    /** '' = the executor's own model. */
    model: string;
    enabled: boolean;
}

/** The field a problem or a server refusal is shown under; `form` is the top of the form. */
export type FieldId =
    | 'name'
    | 'slug'
    | 'description'
    | 'promptTemplate'
    | 'params'
    | 'repos'
    | 'repo'
    | 'baseBranch'
    | 'executor'
    | 'model'
    | 'skills'
    | 'workflow'
    | 'form';

export type Problems = Partial<Record<FieldId, string>>;

let nextKey = 0;
export const newParamDraft = (): ParamDraft => ({
    key: `param-${++nextKey}`,
    name: '',
    type: 'string',
    required: true,
    untrusted: false,
    description: '',
    maxLength: '',
    pattern: '',
    values: '',
});

export const emptyDraft = (): AgentDraft => ({
    name: '',
    slug: '',
    slugTouched: false,
    description: '',
    promptTemplate: '',
    params: [],
    workflowId: '',
    paramMap: {},
    repos: [],
    repo: '',
    baseBranch: '',
    executor: '',
    skills: [],
    model: '',
    enabled: true,
});

export const draftOf = (view: AgentView): AgentDraft => ({
    name: view.name,
    slug: view.slug,
    slugTouched: true,
    description: view.description,
    promptTemplate: view.promptTemplate,
    params: view.params.map((param) => ({
        ...newParamDraft(),
        name: param.name,
        type: param.type,
        required: param.required,
        untrusted: param.untrusted,
        description: param.description ?? '',
        maxLength: param.maxLength === undefined ? '' : String(param.maxLength),
        pattern: param.pattern ?? '',
        values: (param.values ?? []).join('\n'),
    })),
    workflowId: view.workflow?.id ?? '',
    paramMap: { ...(view.paramMap ?? {}) },
    repos: [...view.repos],
    repo: view.repo,
    baseBranch: view.baseBranch ?? '',
    executor: view.executor,
    skills: [...view.skills],
    model: view.model ?? '',
    enabled: view.enabled,
});

const paramOf = (draft: ParamDraft): AgentParam => {
    const param: AgentParam = {
        name: draft.name.trim(),
        type: draft.type,
        required: draft.required,
        untrusted: draft.type === 'string' && draft.untrusted,
    };
    const description = draft.description.trim();
    if (description !== '') param.description = description;
    if (draft.type === 'string') {
        const max = draft.maxLength.trim();
        if (max !== '') param.maxLength = Number(max);
        if (draft.pattern !== '') param.pattern = draft.pattern;
    }
    if (draft.type === 'enum') {
        param.values = draft.values
            .split('\n')
            .map((value) => value.trim())
            .filter((value) => value !== '');
    }
    return param;
};

/** The declared parameters of a draft, in the shape the API and the preview read. */
export const paramsOf = (draft: AgentDraft): AgentParam[] => draft.params.map(paramOf);

/** The body of a create or a replacement. Empty optional text becomes null or is left out; `enabled` is always sent. */
export const writeOf = (draft: AgentDraft): AgentWrite => {
    const workflowId = draft.workflowId === '' ? null : draft.workflowId;
    return {
        slug: draft.slug.trim(),
        name: draft.name.trim(),
        description: draft.description.trim(),
        promptTemplate: draft.promptTemplate,
        params: paramsOf(draft),
        workflowId,
        paramMap: workflowId === null ? null : { ...draft.paramMap },
        repos: [...draft.repos],
        repo: draft.repo,
        baseBranch: draft.baseBranch === '' ? null : draft.baseBranch,
        executor: draft.executor,
        skills: [...draft.skills],
        model: draft.model === '' ? null : draft.model,
        enabled: draft.enabled,
    };
};

/** Whether two drafts would send different bodies: the unsaved-changes test. */
export const isDirty = (a: AgentDraft, b: AgentDraft): boolean =>
    JSON.stringify(writeOf(a)) !== JSON.stringify(writeOf(b));

const SLUG_LIMIT = 63;

/** A slug from a name: lowercase ASCII letters and digits joined by single hyphens, at most 63 characters. */
export const slugOf = (name: string): string =>
    name
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, SLUG_LIMIT)
        .replace(/-+$/, '');

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const PARAM_REF = /^param\.([a-z0-9][a-z0-9-]{0,63})$/;
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The parameter names `text` references, or the first placeholder that is not `{{param.name}}`. Same grammar as the server. */
export function placeholdersOf(text: string): { names: string[] } | { bad: string } {
    const names: string[] = [];
    for (const match of text.matchAll(PLACEHOLDER)) {
        const ref = PARAM_REF.exec((match[1] ?? '').trim());
        if (!ref) return { bad: match[0] };
        names.push(ref[1] as string);
    }
    return { names };
}

/** The first problem in one declared parameter's own fields, or null. */
function paramProblem(param: ParamDraft, at: string): string | null {
    if (param.description.trim().length > AGENT_PARAM_DESCRIPTION_LIMIT) {
        return `${at}: the description must be at most ${AGENT_PARAM_DESCRIPTION_LIMIT} characters.`;
    }
    if (param.type === 'string' && param.pattern.length > AGENT_PARAM_PATTERN_LIMIT) {
        return `${at}: the pattern must be at most ${AGENT_PARAM_PATTERN_LIMIT} characters.`;
    }
    if (param.type === 'string' && param.maxLength.trim() !== '') {
        const max = Number(param.maxLength);
        if (!Number.isInteger(max) || max < 1 || max > AGENT_PARAM_MAX_LENGTH) {
            return `${at}: max length must be a whole number from 1 to ${AGENT_PARAM_MAX_LENGTH}.`;
        }
    }
    if (param.type === 'enum') {
        const values = paramOf(param).values ?? [];
        const valid =
            values.length >= 1 &&
            values.length <= AGENT_ENUM_MAX_VALUES &&
            values.every((value) => value.length <= AGENT_ENUM_VALUE_LIMIT) &&
            new Set(values).size === values.length;
        if (!valid) {
            return `${at}: give 1 to ${AGENT_ENUM_MAX_VALUES} distinct values of at most ${AGENT_ENUM_VALUE_LIMIT} characters.`;
        }
    }
    return null;
}

/** The first problem among the declared parameters, or null. */
function paramsProblem(params: readonly ParamDraft[]): string | null {
    if (params.length > AGENT_MAX_PARAMS) return `Declare at most ${AGENT_MAX_PARAMS} parameters.`;
    const seen = new Set<string>();
    for (const [index, param] of params.entries()) {
        const at = `Parameter ${index + 1}`;
        const name = param.name.trim();
        if (!AGENT_PARAM_NAME.test(name)) {
            return `${at}: the name must be lowercase letters, digits and hyphens, at most 64 characters.`;
        }
        if (seen.has(name)) return `${at}: “${name}” is declared twice.`;
        seen.add(name);
        const problem = paramProblem(param, at);
        if (problem !== null) return problem;
    }
    return null;
}

/** The first problem in the template, or null. `declared` is the parameter names. */
function templateProblem(template: string, declared: ReadonlySet<string>): string | null {
    if (template.trim() === '') return 'Write the prompt template.';
    if (template.length > AGENT_PROMPT_LIMIT) return `The template is longer than ${AGENT_PROMPT_LIMIT} characters.`;
    const found = placeholdersOf(template);
    if ('bad' in found) return `${found.bad} is not a placeholder: write {{param.name}}`;
    const unknown = found.names.find((name) => !declared.has(name));
    return unknown === undefined ? null : `{{param.${unknown}}} names a parameter that is not declared.`;
}

/** The first problem in the parameter map, or null. `workflowParams` is the workflow's declared names. */
function paramMapProblem(
    map: Readonly<Record<string, string>>,
    workflowParams: readonly string[],
    declared: ReadonlySet<string>,
    untrusted: ReadonlySet<string>
): string | null {
    const extra = Object.keys(map).find((key) => !workflowParams.includes(key));
    if (extra !== undefined) return `The map names “${extra}”, which the workflow does not declare.`;
    for (const name of workflowParams) {
        const value = map[name] ?? '';
        if (value.trim() === '') return `Give workflow parameter “${name}” a value.`;
        if (value.length > AGENT_PARAM_MAP_VALUE_LIMIT) {
            return `Workflow parameter “${name}” is longer than ${AGENT_PARAM_MAP_VALUE_LIMIT} characters.`;
        }
        const found = placeholdersOf(value);
        if ('bad' in found)
            return `Workflow parameter “${name}”: ${found.bad} is not a placeholder: write {{param.name}}`;
        const unknown = found.names.find((n) => !declared.has(n));
        if (unknown !== undefined)
            return `Workflow parameter “${name}”: {{param.${unknown}}} is not a declared parameter.`;
        const tainted = found.names.find((n) => untrusted.has(n));
        if (tainted !== undefined) {
            return `Workflow parameter “${name}”: {{param.${tainted}}} is untrusted text and cannot fill a workflow parameter.`;
        }
    }
    return null;
}

/** The repository allowlist and default-repository problems of a draft. */
function repoProblems(draft: AgentDraft): Problems {
    const problems: Problems = {};
    if (draft.repos.length < 1) problems.repos = 'Pick at least one repository.';
    else if (draft.repos.length > AGENT_MAX_REPOS) problems.repos = `Pick at most ${AGENT_MAX_REPOS} repositories.`;
    if (draft.repo === '' || !draft.repos.includes(draft.repo)) {
        problems.repo = 'Pick the default repository from the allowed repositories.';
    }
    return problems;
}

/**
 * The cheap shape problems of a draft, by field; the server stays the authority. `workflowParams` is the chosen
 * workflow's declared parameter names, or null when there is no workflow or its list is unknown (coverage is
 * then left to the server).
 */
export function clientProblems(draft: AgentDraft, workflowParams: readonly string[] | null): Problems {
    const problems: Problems = {};
    const name = draft.name.trim();
    if (name === '' || name.length > AGENT_NAME_LIMIT)
        problems.name = `Name must be 1 to ${AGENT_NAME_LIMIT} characters.`;
    if (!AGENT_SLUG.test(draft.slug) || UUID_LIKE.test(draft.slug)) {
        problems.slug =
            'Slug must be lowercase letters, digits and hyphens, start with a letter or digit, and be at most 63 characters.';
    }
    if (draft.description.trim().length > AGENT_DESCRIPTION_LIMIT) {
        problems.description = `Description must be at most ${AGENT_DESCRIPTION_LIMIT} characters.`;
    }
    const params = paramsProblem(draft.params);
    if (params !== null) problems.params = params;
    const declared = new Set(draft.params.map((param) => param.name.trim()));
    const template = templateProblem(draft.promptTemplate, declared);
    if (template !== null) problems.promptTemplate = template;
    Object.assign(problems, repoProblems(draft));
    if (draft.executor === '') problems.executor = 'Pick an organization executor.';
    if (draft.workflowId !== '' && workflowParams !== null) {
        const untrusted = new Set(
            paramsOf(draft)
                .filter((param) => param.untrusted)
                .map((param) => param.name)
        );
        const workflow = paramMapProblem(draft.paramMap, workflowParams, declared, untrusted);
        if (workflow !== null) problems.workflow = workflow;
    }
    return problems;
}

const FIELD_OF_CODE: Record<string, FieldId> = {
    [ERROR_CODES.BAD_AGENT_SLUG]: 'slug',
    [ERROR_CODES.AGENT_SLUG_TAKEN]: 'slug',
    [ERROR_CODES.BAD_NAME]: 'name',
    [ERROR_CODES.BAD_PROMPT_TEMPLATE]: 'promptTemplate',
    [ERROR_CODES.BAD_AGENT_PARAMS]: 'params',
    [ERROR_CODES.BAD_AGENT_REPOS]: 'repos',
    [ERROR_CODES.UNKNOWN_REPO]: 'repos',
    [ERROR_CODES.BAD_REPO]: 'repo',
    [ERROR_CODES.BAD_EXECUTOR]: 'executor',
    [ERROR_CODES.UNKNOWN_EXECUTOR]: 'executor',
    [ERROR_CODES.EXECUTOR_SUSPENDED]: 'executor',
    [ERROR_CODES.NO_MODEL]: 'executor',
    [ERROR_CODES.BAD_SKILLS]: 'skills',
    [ERROR_CODES.UNKNOWN_SKILL]: 'skills',
    [ERROR_CODES.BAD_BASE_BRANCH]: 'baseBranch',
    [ERROR_CODES.UNKNOWN_BASE_BRANCH]: 'baseBranch',
    [ERROR_CODES.BAD_WORKFLOW]: 'workflow',
    [ERROR_CODES.UNKNOWN_WORKFLOW]: 'workflow',
    [ERROR_CODES.BAD_PARAM_MAP]: 'workflow',
};

/** The field a refusal belongs under; a code with no field is the form's own. */
export const fieldOfCode = (code: string | undefined): FieldId =>
    code === undefined ? 'form' : (FIELD_OF_CODE[code] ?? 'form');
