import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { SCOPE_OF_CLASS, classOf, type Scope } from '../route-class.js';
import type { Caller } from '../auth/store.js';
import type { Bridge, BridgeRequest } from './bridge.js';
import { abortableSleep } from '../abortable-sleep.js';
import { mapResult, refusal, inconclusive, type Tagged, type ToolOutcome } from './result.js';
import { secondsSince } from '../timing.js';
import type { Tool, ToolContext } from './tool.js';
import { getAgentInvocation, invokeAgent, listAgents } from './tools/agents.js';
import { publishArtifact, readArtifact } from './tools/artifacts.js';
import { createAttachmentUpload } from './tools/attachments.js';
import { listAvailableIntegrations, listConnections } from './tools/connections.js';
import { listExecutors, listRepos } from './tools/discovery.js';
import { listJobStreams, readJobLog } from './tools/logs.js';
import { preflightTask } from './tools/preflight.js';
import { investigateJob, jobActivity, listQuestions } from './tools/runs.js';
import { publishPullRequest } from './tools/pull-requests.js';
import { readResult, submitResult } from './tools/results.js';
import { listSkills } from './tools/skills.js';
import { listSubagents } from './tools/subagents.js';
import { listJobs, listTasks } from './tools/tasks.js';
import { getTask, getTaskResult } from './tools/task-detail.js';
import { waitTask } from './tools/task-wait.js';
import { awaitChildren } from './tools/waits.js';
import { TASK_WRITE_TOOLS } from './tools/task-writes.js';
import { whoami } from './tools/whoami.js';

/** Alphabetical by name: `tools/list` is the same on every replica and every call. */
export const TOOLS: readonly Tool[] = [
    whoami,
    listRepos,
    listExecutors,
    listSkills,
    listSubagents,
    listConnections,
    listAvailableIntegrations,
    preflightTask,
    listTasks,
    getTask,
    getTaskResult,
    waitTask,
    awaitChildren,
    listJobs,
    investigateJob,
    jobActivity,
    listJobStreams,
    readJobLog,
    listQuestions,
    ...TASK_WRITE_TOOLS,
    createAttachmentUpload,
    publishArtifact,
    readArtifact,
    publishPullRequest,
    readResult,
    submitResult,
    listAgents,
    invokeAgent,
    getAgentInvocation,
].sort((a, b) => a.name.localeCompare(b.name));

/** In-process cap on one caller's simultaneous tool calls (per replica). */
export const MAX_CONCURRENT_CALLS_PER_CALLER = 8;

export interface McpToolMetrics {
    mcpTool(tool: string, outcome: ToolOutcome, seconds: number): void;
}

export interface ToolRuntime {
    readonly bridge: Bridge;
    /** Wall-clock budget of one tool call, every board call inside it included. */
    readonly deadlineMs: number;
    readonly metrics?: McpToolMetrics | undefined;
    readonly now?: () => number;
    /** Waits `ms`; defaults to a timer that ends early when the client leaves. Tests spend a fake clock here. */
    readonly sleep?: ((ms: number) => Promise<void>) | undefined;
    readonly active: Map<string, number>;
    /** Where a tool's programming error is reported; the caller only ever sees an inconclusive result. */
    readonly log?: { error(fields: object, message: string): void } | undefined;
}

const CONFIRM_FIELD = z
    .boolean()
    .optional()
    .describe('Must be true to perform this destructive action. Omit to be told what it would do.');

const holds = (caller: Caller, scope: Scope): boolean => caller.scopes === 'all' || caller.scopes.includes(scope);

/** The tool's own scope plus the scope of every route it declares: a tool is callable only by a caller who can pass each hop. */
export const requiredScopes = (tool: Tool): readonly Scope[] => {
    const scopes = new Set<Scope>([tool.scope]);
    for (const [method, pattern] of tool.routes) {
        const routeClass = classOf(method, pattern);
        if (routeClass !== undefined && routeClass !== 'none') scopes.add(SCOPE_OF_CLASS[routeClass]);
    }
    return [...scopes];
};

const callerKey = (caller: Caller): string => `${caller.org.id}:${caller.user.id}`;

/** A JSON Schema with every `additionalProperties: false` dropped, at any depth. */
const opened = (schema: unknown): unknown => {
    if (Array.isArray(schema)) return schema.map(opened);
    if (typeof schema !== 'object' || schema === null) return schema;
    return Object.fromEntries(
        Object.entries(schema)
            .filter(([key, value]) => !(key === 'additionalProperties' && value === false))
            .map(([key, value]) => [key, opened(value)])
    );
};

/**
 * The output schema as `tools/list` advertises it: zod still validates, but the JSON Schema admits fields it does not
 * name. A client validates `structuredContent` against the schema it listed, so a closed one would reject every field
 * a later board adds until the client lists the tools again.
 */
const openOutput = <S extends z.ZodType>(schema: S): S => {
    const standard = schema['~standard'];
    const converter = standard.jsonSchema;
    return {
        '~standard': {
            ...standard,
            jsonSchema: {
                input: converter.input,
                output: (options: Parameters<typeof converter.output>[0]) =>
                    opened(converter.output(options)) as Record<string, unknown>,
            },
        },
    } as unknown as S;
};

/** The tools a task principal sees: discover repos, executors and subagents (never saved agents), start, read, wait on, follow up, retry and stop tasks, list and answer the questions of the tasks below it, publish and read artifact versions, submit the result of their own request, and a repository task opens its pull request (docs/mcp.md). */
export const ORCHESTRATION_TOOL_NAMES: readonly string[] = [
    'list_repos',
    'list_executors',
    'list_subagents',
    'preflight_task',
    'create_task',
    'start_subtask',
    'list_tasks',
    'get_task',
    'get_task_result',
    'wait_task',
    'await_children',
    'follow_up_task',
    'retry_task',
    'stop_task',
    'publish_artifact',
    publishPullRequest.name,
    'read_artifact',
    'read_result',
    'submit_result',
    'list_questions',
    'answer_question',
];

/** What only a running task is offered: a person has no volume for a subtask to read. */
const TASK_ONLY_TOOLS: readonly string[] = ['start_subtask', 'await_children', publishPullRequest.name];

/** What only a running repository task is offered: a coordinator has no branch of its own. */
const REPOSITORY_TASK_TOOLS: readonly string[] = [publishPullRequest.name];

/**
 * The tools one caller is offered: a task principal only the orchestration tools its scopes allow, so a replay reads; a
 * task, with or without a repository, the same list.
 */
export const toolsForCaller = (caller: Caller | null): readonly Tool[] =>
    caller?.task
        ? TOOLS.filter(
              (tool) =>
                  ORCHESTRATION_TOOL_NAMES.includes(tool.name) &&
                  (caller?.task?.kind === 'task' || !REPOSITORY_TASK_TOOLS.includes(tool.name)) &&
                  requiredScopes(tool).every((scope) => holds(caller, scope))
          )
        : TOOLS.filter((tool) => !TASK_ONLY_TOOLS.includes(tool.name));

/** Registers every tool on a per-request server. */
export function registerTools(
    server: McpServer,
    caller: Caller | null,
    runtime: ToolRuntime,
    tools: readonly Tool[] = TOOLS
): void {
    const now = runtime.now ?? Date.now;
    for (const tool of tools) {
        const inputSchema = tool.confirm ? tool.input.extend({ confirm: CONFIRM_FIELD }) : tool.input;
        server.registerTool(
            tool.name,
            {
                description: tool.description,
                inputSchema,
                outputSchema: openOutput(tool.output),
                annotations: tool.annotations,
            },
            async (args: Record<string, unknown>, ctx: ServerContext): Promise<CallToolResult> => {
                const started = performance.now();
                const tagged = await execute({ tool, args, ctx, caller, runtime, now });
                runtime.metrics?.mcpTool(tool.name, tagged.outcome, secondsSince(started));
                return tagged.result;
            }
        );
    }
}

const declares = (tool: Tool, request: BridgeRequest): boolean => {
    const path = request.url.split('?')[0] ?? '';
    return tool.routes.some(
        ([method, pattern]) =>
            method === request.method && new RegExp(`^${pattern.replace(/:[^/]+/g, '[^/]+')}$`).test(path)
    );
};

interface Execution {
    readonly tool: Tool;
    readonly args: Record<string, unknown>;
    readonly ctx: ServerContext;
    readonly caller: Caller | null;
    readonly runtime: ToolRuntime;
    readonly now: () => number;
}

async function execute({ tool, args, ctx, caller, runtime, now }: Execution): Promise<Tagged> {
    if (!caller) return { outcome: 'refused', result: refusal('unauthorized', 'No caller was resolved') };
    const needed = requiredScopes(tool);
    if (!needed.every((scope) => holds(caller, scope))) {
        return { outcome: 'refused', result: refusal('insufficient_scope', `This tool needs ${needed.join(' and ')}`) };
    }
    if (tool.confirm && args.confirm !== true) {
        return {
            outcome: 'refused',
            result: refusal('confirmation_required', `${tool.name} is destructive: call it again with confirm: true`),
        };
    }
    const key = callerKey(caller);
    const running = runtime.active.get(key) ?? 0;
    if (running >= MAX_CONCURRENT_CALLS_PER_CALLER) {
        return {
            outcome: 'refused',
            result: refusal('too_many_calls', `At most ${MAX_CONCURRENT_CALLS_PER_CALLER} tool calls at once`),
        };
    }
    runtime.active.set(key, running + 1);
    try {
        const deadlineAt = now() + runtime.deadlineMs;
        const signal = ctx.mcpReq.signal;
        const fetch = (request: BridgeRequest) => {
            // A tool reaches only the routes it declares, so the scope gate above covers every hop.
            if (!declares(tool, request)) {
                runtime.log?.error(
                    {
                        tool: tool.name,
                        method: request.method,
                        path: request.url.split('?')[0],
                        declared: tool.routes.map(([method, pattern]) => `${method} ${pattern}`),
                    },
                    'mcp tool called an undeclared route'
                );
                throw new Error(`${tool.name} called an undeclared route`);
            }
            return runtime.bridge.call(caller, request, { signal, deadlineAt });
        };
        const toolCtx: ToolContext = {
            caller,
            signal,
            now,
            sleep: runtime.sleep ?? ((ms) => abortableSleep(ms, signal)),
            fetch,
            call: async (request, schema, summarize) => mapResult(await fetch(request), schema, summarize),
            progress: async (progress, total, message) => {
                const progressToken = ctx.mcpReq._meta?.progressToken;
                if (progressToken === undefined) return;
                await ctx.mcpReq.notify({
                    method: 'notifications/progress',
                    params: {
                        progressToken,
                        progress,
                        ...(total === undefined ? {} : { total }),
                        ...(message === undefined ? {} : { message }),
                    },
                });
            },
        };
        const { confirm: _confirm, ...rest } = args;
        const tagged = await tool.run(tool.confirm ? rest : args, toolCtx);
        if (tagged.outcome === 'ok' && !tool.output.safeParse(tagged.result.structuredContent).success) {
            return { outcome: 'inconclusive', result: inconclusive('the board answer did not match the tool output') };
        }
        return tagged;
    } catch {
        // A tool that threw reached no verdict about the board; the error text is not a result the caller can act on.
        return { outcome: 'inconclusive', result: inconclusive('the tool failed before it could finish') };
    } finally {
        const left = (runtime.active.get(key) ?? 1) - 1;
        if (left <= 0) runtime.active.delete(key);
        else runtime.active.set(key, left);
    }
}
