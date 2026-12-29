import { AGENT_ACCESSES, INVOCATION_STATUSES } from '@factory-ai/core/contract';
import { z } from 'zod';
import { judge, success } from '../result.js';
import { defineTool, READ_ONLY, WRITES } from '../tool.js';
import { MAX_NAME_CHARS, pageOf, PAGING_INPUT } from './paging.js';
import { bodyOf } from './task-writes.js';

/** The board's `dedupe_key` bound (agents invoke): 1 to 256 characters, no control characters (the board checks the rest). */
const MAX_DEDUPE_KEY_CHARS = 256;

const agentPath = (agent: string): string => `/api/agents/${encodeURIComponent(agent)}`;

const agentRef = z.string().min(1).max(MAX_NAME_CHARS).describe('The agent: its uuid or its slug (list_agents).');

const AgentRow = z.object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    description: z.string(),
    enabled: z.boolean(),
    access: z
        .enum(AGENT_ACCESSES)
        .describe('`read`: the task can write nothing outside its own checkout and publishes nothing.'),
    repo: z.string().describe('The default repository, owner/name.'),
    repos: z.array(z.string()).describe('The repositories the agent may run on.'),
    baseBranch: z.string().nullable(),
    executor: z.string(),
    model: z.string().nullable(),
    skills: z.array(z.string()),
    workflow: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
    params: z.array(
        z.object({
            name: z.string(),
            type: z.string(),
            required: z.boolean(),
            description: z.string().optional(),
            untrusted: z.boolean().optional(),
            values: z.array(z.string()).optional(),
        })
    ),
});
const AgentsSchema = z.object({ agents: z.array(AgentRow) });

/** The saved agents, without their prompt templates: the declared `params` are what `invoke_agent` fills. */
export const listAgents = defineTool({
    name: 'list_agents',
    description:
        'List the saved agents, sorted by slug: what each is for, the repositories and executor it runs on, and the `params` it declares (name, type, `required`; a param marked `untrusted` takes outside text such as a pull request body). Pass a slug or id as `agent` to invoke_agent. A disabled agent is listed with `enabled: false` and refuses an invocation. The prompt template is not returned.',
    scope: 'factory:read',
    routes: [['GET', '/api/agents']],
    annotations: READ_ONLY,
    input: z.object(PAGING_INPUT),
    output: z.object({ agents: z.array(AgentRow), cursor: z.string().nullable() }),
    async run(args, ctx) {
        const judged = judge(await ctx.fetch({ method: 'GET', url: '/api/agents' }), AgentsSchema);
        if (!judged.ok) return judged.tagged;
        const { page, cursor } = pageOf(judged.data.agents, (agent) => agent.slug, args);
        return {
            outcome: 'ok',
            result: success({ agents: page, cursor }, `${page.length} agents${cursor ? ', more available' : ''}`),
        };
    },
});

const AcceptedSchema = z.object({
    invocation_id: z.string(),
    task_id: z.string(),
    url: z.string().nullable(),
    replayed: z.boolean().optional(),
    ignored_keys: z.array(z.string()).optional(),
});

export const invokeAgent = defineTool({
    name: 'invoke_agent',
    description:
        'Start a task from a saved agent (list_agents), as you. `input` fills the parameters the agent declares; the board ignores undeclared keys and names them in `ignored_keys`. Pass dedupeKey (1 to 256 characters) and, if the answer is lost or the call times out, retry with the SAME key: a repeat of the same request returns the invocation the first attempt made (`replayed: true`) and a changed request under the key is refused with DEDUPE_KEY_REUSED. Without a key every call starts a new task. Returns `invocation_id` and `task_id`; read the outcome with get_agent_invocation, or wait on the task with wait_task.',
    scope: 'factory:write',
    routes: [['POST', '/api/agents/:id/invoke']],
    annotations: WRITES,
    input: z.object({
        agent: agentRef,
        input: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
            .optional()
            .describe("Values for the agent's declared params, by name."),
        repo: z
            .string()
            .min(1)
            .max(MAX_NAME_CHARS)
            .optional()
            .describe("owner/name; default: the agent's default repository."),
        baseBranch: z
            .string()
            .min(1)
            .max(MAX_NAME_CHARS)
            .optional()
            .describe("Default: the agent's base branch, else the repository's default branch."),
        revision: z
            .string()
            .regex(/^[0-9a-f]{40}$/)
            .optional()
            .describe(
                'The full commit SHA to start from; an agent with `access: read` only. Default: the tip of the base branch.'
            ),
        dedupeKey: z
            .string()
            .min(1)
            .max(MAX_DEDUPE_KEY_CHARS)
            .optional()
            .describe('Names this logical invocation. Reuse the same key when retrying after a lost answer.'),
    }),
    output: AcceptedSchema,
    run: ({ agent, input, repo, baseBranch, revision, dedupeKey }, ctx) =>
        ctx.call(
            {
                method: 'POST',
                url: `${agentPath(agent)}/invoke`,
                body: bodyOf({ input, repo, base_branch: baseBranch, revision, dedupe_key: dedupeKey }),
            },
            AcceptedSchema,
            (data) => `${data.replayed ? 'replayed' : 'invoked'} ${agent}: task ${data.task_id}`
        ),
});

const InvocationSchema = z.object({
    invocation_id: z.string(),
    agent_id: z.string(),
    status: z.enum(INVOCATION_STATUSES),
    source: z.string(),
    task_id: z.string().nullable(),
    url: z.string().nullable(),
    summary: z.string().nullable(),
    pr_url: z.string().nullable(),
    reply: z
        .object({
            state: z.enum(['pending', 'delivered', 'failed']),
            comment_url: z.string().nullable(),
            error: z.string().nullable(),
            version: z.number(),
            posted_version: z.number(),
            updated_at: z.string(),
        })
        .nullable(),
    created_at: z.string(),
});

export const getAgentInvocation = defineTool({
    name: 'get_agent_invocation',
    description:
        'Read one invocation of an agent: `status` (`queued`, `running`, `succeeded`, `failed`, `blocked`, `question` — an agent question waits for a person — or `canceled`), the task and its link, the summary, the pull request and the reply comment state. `queued` and `running` are not final: read again, or wait on `task_id` with wait_task.',
    scope: 'factory:read',
    routes: [['GET', '/api/agents/:id/invocations/:invocationId']],
    annotations: READ_ONLY,
    input: z.object({
        agent: agentRef,
        invocationId: z.string().min(1).max(MAX_NAME_CHARS).describe('The invocation_id invoke_agent returned.'),
    }),
    output: InvocationSchema,
    run: ({ agent, invocationId }, ctx) =>
        ctx.call(
            { method: 'GET', url: `${agentPath(agent)}/invocations/${encodeURIComponent(invocationId)}` },
            InvocationSchema,
            (data) => `${data.invocation_id}: ${data.status}`
        ),
});
