/** The saved Agent entity's shared vocabulary (docs/agents.md): limits, parameter declarations, sources, the API view and the write shape. */
export const AGENT_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const AGENT_NAME_LIMIT = 100;
export const AGENT_DESCRIPTION_LIMIT = 500;
export const AGENT_PROMPT_LIMIT = 16_384;
export const AGENT_MAX_REPOS = 20;
export const AGENT_MAX_PARAMS = 16;
export const AGENT_PARAM_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const AGENT_PARAM_DESCRIPTION_LIMIT = 160;
export const AGENT_PARAM_MAX_LENGTH = 4096;
export const AGENT_PARAM_DEFAULT_LENGTH = 1024;
export const AGENT_PARAM_PATTERN_LIMIT = 256;
export const AGENT_ENUM_MAX_VALUES = 20;
export const AGENT_ENUM_VALUE_LIMIT = 64;
export const AGENT_PARAM_MAP_VALUE_LIMIT = 512;
export const AGENT_PARAM_TYPES = ['string', 'integer', 'boolean', 'enum'] as const;
export type AgentParamType = (typeof AGENT_PARAM_TYPES)[number];
/** Server-derived by the invoking channel, never read off a request body. `linear_comment` is reserved. */
export const AGENT_INVOCATION_SOURCES = ['api', 'github_action', 'github_comment', 'ui', 'linear_comment'] as const;
export type AgentInvocationSource = (typeof AGENT_INVOCATION_SOURCES)[number];

/** One declared input of a prompt template. `maxLength`, `pattern` and `untrusted` apply to `string`, `values` to `enum`. */
export interface AgentParam {
    name: string;
    type: AgentParamType;
    required: boolean;
    /** External text (a pull request or issue body, a comment): rendered into the fenced untrusted section, cut at `maxLength` instead of refused. String parameters only. */
    untrusted: boolean;
    description?: string;
    maxLength?: number;
    pattern?: string;
    values?: string[];
}

/** What a create or a replacement writes: the body of `POST` and `PUT /api/agents`, parsed. `enabled` absent keeps the stored value (create: true). */
export interface AgentWrite {
    slug: string;
    name: string;
    description: string;
    promptTemplate: string;
    params: AgentParam[];
    workflowId: string | null;
    paramMap: Record<string, string> | null;
    repos: string[];
    repo: string;
    baseBranch: string | null;
    executor: string;
    skills: string[];
    model: string | null;
    enabled?: boolean | undefined;
}

/** The API view of a stored agent. `workflow.name` is null when the definition no longer exists. */
export interface AgentView extends Omit<AgentWrite, 'workflowId' | 'enabled'> {
    id: string;
    workflow: { id: string; name: string | null } | null;
    botUserId: string | null;
    enabled: boolean;
    createdBy: string | null;
    createdAt: string;
    updatedAt: string;
}
