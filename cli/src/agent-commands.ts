import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import type { AgentInvocationView, AgentInvokeAccepted, AgentInvokeBody, AgentView } from './agent.js';
import type { BoardClient } from './board.js';
import { parseOrUsage, parseWaitTimeout, UsageError } from './input.js';
import { OUTCOME } from './outcome.js';
import type { CommandResult } from './outcome.js';
import {
    BoardError,
    MALFORMED_RESPONSE_CODE,
    NO_RESPONSE_STATUS,
    realClock,
    recoverNoVerdict,
    WAIT_NO_VERDICT_PAUSE_MS,
} from './transport.js';
import type { BoardClock } from './transport.js';
import { USAGE } from './usage.js';

/**
 * `bellows agent …`: an HTTP client of the board's agent routes. The board owns the invocation and
 * its task — a wait that ends, an interrupt or a closed terminal never stops either. Every command
 * returns a `CommandResult` for `run` to print, exactly like the job commands.
 */

export interface AgentIo {
    now?: (() => number) | undefined;
    sleep?: BoardClock['sleep'] | undefined;
    signal?: AbortSignal | undefined;
}

/** A client for one command; a wait passes the end of its budget so no retry outlives it. */
type BoardFor = (deadlineAt?: number) => BoardClient;

const JSON_OPTION = { json: { type: 'boolean', default: false } } as const;
/** How often a wait re-reads the invocation, as the GitHub Action does. */
const WAIT_POLL_MS = 10_000;
const MS_PER_SECOND = 1000;
/** The board's page bounds for the invocation list. */
const LIST_LIMIT_MIN = 1;
const LIST_LIMIT_MAX = 50;
const SERVER_ERROR_STATUS = 500;
/** The same bounds as the board's `Idempotency-Key`, because the key rides in that header too. */
const DEDUPE_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

const ok = (data: unknown, text: string): CommandResult => ({ outcome: OUTCOME.ok, data, stdout: text });

/** The positionals a verb takes, exactly: anything else is usage, with the help text. */
function argsOf(
    args: readonly string[],
    verb: { name: string; shape: string; min: number; max: number },
    options: Record<string, { type: 'string' | 'boolean'; default?: boolean }>
) {
    const parsed = parseOrUsage(() =>
        parseArgs({ args: [...args], allowPositionals: true, options: { ...JSON_OPTION, ...options } })
    );
    if (parsed.positionals.length < verb.min || parsed.positionals.length > verb.max) {
        throw new UsageError(`agent ${verb.name} needs ${verb.shape}\n\n${USAGE}`);
    }
    return { positionals: parsed.positionals, values: parsed.values as Record<string, string | boolean | undefined> };
}

const paramText = (param: AgentView['params'][number]): string =>
    `${param.name}${param.required ? '*' : ''}:${param.type}`;

/** One block per agent: a head line, then the inputs it declares (`*` marks a required one). */
export function renderAgents(agents: readonly AgentView[]): string {
    if (agents.length === 0) return 'no agents\n';
    return agents
        .map((agent) => {
            const workflow = agent.workflow ? `  workflow ${agent.workflow.name ?? agent.workflow.id}` : '';
            const head = `${agent.slug}  ${agent.enabled ? 'enabled' : 'disabled'}  ${agent.repo}  ${agent.executor}${workflow}${agent.access === 'read' ? '  read-only' : ''}  ${agent.name}\n`;
            return agent.params.length === 0 ? head : `${head}  input: ${agent.params.map(paramText).join(', ')}\n`;
        })
        .join('');
}

/** One invocation in full. */
export function renderInvocation(view: AgentInvocationView): string {
    const reply = view.reply;
    const lines = [
        `invocation ${view.invocation_id}`,
        `status: ${view.status}`,
        `source: ${view.source}`,
        `task: ${view.task_id ?? 'none yet'}${view.url ? ` (${view.url})` : ''}`,
    ];
    if (view.summary) lines.push(`summary: ${view.summary}`);
    if (view.pr_url) lines.push(`pull request: ${view.pr_url}`);
    if (reply)
        lines.push(
            `reply: ${reply.state}${reply.comment_url ? ` ${reply.comment_url}` : ''}${reply.error ? ` (${reply.error})` : ''}`
        );
    lines.push(`created: ${view.created_at}`);
    return `${lines.join('\n')}\n`;
}

const invocationLine = (view: AgentInvocationView): string =>
    `${view.invocation_id}  ${view.status}  ${view.source}  ${view.task_id ?? '-'}  ${view.created_at}\n`;

async function runList(args: readonly string[], _io: AgentIo, boardFor: BoardFor): Promise<CommandResult> {
    argsOf(args, { name: 'list', shape: 'no arguments', min: 0, max: 0 }, {});
    const agents = await boardFor().listAgents();
    return ok({ agents }, renderAgents(agents));
}

/** The `--input` document: a JSON object, sent whole; the board validates its keys against the agent. */
function inputOf(raw: string | boolean | undefined): Record<string, unknown> | undefined {
    if (raw === undefined) return undefined;
    let value: unknown;
    try {
        value = JSON.parse(String(raw));
    } catch {
        throw new UsageError('--input must be a JSON object');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new UsageError('--input must be a JSON object');
    }
    return value as Record<string, unknown>;
}

function dedupeKeyOf(raw: string | boolean | undefined): string {
    if (raw === undefined) return `bellows-cli-${randomUUID()}`;
    if (typeof raw !== 'string' || !DEDUPE_KEY.test(raw)) {
        throw new UsageError('--dedupe-key must be 8-128 characters of letters, digits, ".", "_", ":" or "-"');
    }
    return raw;
}

/** A write the board may or may not have applied: say so, and how to recover under the key. */
function uncertainWrite(error: unknown, key: string): unknown {
    const uncertain =
        error instanceof BoardError &&
        (error.status === NO_RESPONSE_STATUS ||
            error.status >= SERVER_ERROR_STATUS ||
            error.code === MALFORMED_RESPONSE_CODE);
    if (!uncertain) return error;
    return new BoardError(
        `${error.message} (the agent may already have been invoked — repeat the same command with --dedupe-key ${key} to recover its result)`,
        error.status,
        error.code
    );
}

const noteLines = (accepted: AgentInvokeAccepted): string =>
    (accepted.replayed ? 'replayed: the board already started this invocation for this dedupe key\n' : '') +
    (accepted.ignored_keys && accepted.ignored_keys.length > 0
        ? `ignored input keys (the agent does not declare them): ${accepted.ignored_keys.join(', ')}\n`
        : '');

/** How each settled status ends the command; `queued`, `running` and any other word are absent: they keep the wait going. */
const SETTLED: Record<string, CommandResult['outcome']> = {
    succeeded: OUTCOME.succeeded,
    failed: OUTCOME.failed,
    canceled: OUTCOME.cancelled,
    blocked: OUTCOME.needsAttention,
    question: OUTCOME.needsAttention,
};

function endNote(view: AgentInvocationView): string {
    switch (view.status) {
        case 'failed':
            return `the agent task ended failed: ${view.summary ?? 'no summary'}\n`;
        case 'canceled':
            return 'the agent task was canceled\n';
        case 'blocked':
            return `the agent task is blocked: ${view.summary ?? 'no summary'}\n`;
        case 'question':
            return `the agent asked a question only a person can answer: bellows job questions ${view.task_id ?? 'the task'}\n`;
        default:
            return '';
    }
}

function settledResult(view: AgentInvocationView, total: number): CommandResult {
    const note = endNote(view);
    return {
        outcome: SETTLED[view.status] as CommandResult['outcome'],
        data: { ...view, budgetSeconds: total },
        stdout: renderInvocation(view),
        ...(note === '' ? {} : { stderr: note }),
    };
}

/**
 * A poll that failed: no verdict (`recoverNoVerdict`), a malformed answer and any 5xx (coded or not, e.g. 503 `UNAVAILABLE`
 * when the board could not confirm the invocation, 500 `INTERNAL`) are asked again after the same pause;
 * a coded refusal and an interrupt end the wait at once, because the error is rethrown.
 */
async function recoverAgentPoll(
    error: unknown,
    deadline: number,
    now: () => number,
    pause: { sleep: BoardClock['sleep']; signal: AbortSignal | undefined }
): Promise<BoardError> {
    const { sleep, signal } = pause;
    const again =
        error instanceof BoardError && (error.code === MALFORMED_RESPONSE_CODE || error.status >= SERVER_ERROR_STATUS);
    if (!again) {
        return recoverNoVerdict(error, deadline, now, pause);
    }
    if (signal?.aborted) throw error;
    const pauseMs = Math.min(WAIT_NO_VERDICT_PAUSE_MS, deadline - now());
    if (pauseMs > 0) await sleep(pauseMs, signal);
    if (signal?.aborted) throw error;
    return error;
}

/**
 * Re-reads the invocation until it settles or the budget ends. The board owns the task: this only
 * watches. An answer that is no verdict or malformed is asked again within the budget; a coded refusal ends the wait.
 */
async function waitFor(
    { ref, invocationId }: { ref: string; invocationId: string },
    total: number,
    io: AgentIo,
    boardFor: BoardFor
): Promise<CommandResult> {
    const now = io.now ?? Date.now;
    const sleep = io.sleep ?? realClock.sleep;
    const deadline = now() + total * MS_PER_SECOND;
    const client = boardFor(deadline);
    let last: AgentInvocationView | null = null;
    let noVerdict: BoardError | null = null;
    for (;;) {
        try {
            last = await client.getAgentInvocation(ref, invocationId);
            noVerdict = null;
            if (Object.hasOwn(SETTLED, last.status)) return settledResult(last, total);
            const remaining = deadline - now();
            if (remaining <= 0) break;
            await sleep(Math.min(WAIT_POLL_MS, remaining), io.signal);
        } catch (error) {
            noVerdict = await recoverAgentPoll(error, deadline, now, { sleep, signal: io.signal });
            if (deadline - now() <= 0) break;
        }
    }
    if (noVerdict) throw noVerdict;
    return {
        outcome: OUTCOME.timeout,
        data: { ...last, budgetSeconds: total },
        stderr: `still ${last?.status ?? 'unsettled'} after ${total}s: ${invocationId} (the agent task keeps running on the board; read it with bellows agent invocations ${ref} ${invocationId})\n`,
    };
}

async function runInvoke(args: readonly string[], io: AgentIo, boardFor: BoardFor): Promise<CommandResult> {
    const { positionals, values } = argsOf(
        args,
        { name: 'invoke', shape: '<id|slug>', min: 1, max: 1 },
        {
            input: { type: 'string' },
            repo: { type: 'string' },
            'base-branch': { type: 'string' },
            'dedupe-key': { type: 'string' },
            wait: { type: 'boolean', default: false },
            timeout: { type: 'string' },
        }
    );
    const ref = positionals[0] as string;
    if (values.timeout !== undefined && values.wait !== true) throw new UsageError('--timeout needs --wait');
    const total = values.wait === true ? parseWaitTimeout(values.timeout as string | undefined) : 0;
    const input = inputOf(values.input);
    const key = dedupeKeyOf(values['dedupe-key']);
    const body: AgentInvokeBody = {
        ...(input === undefined ? {} : { input }),
        ...(typeof values.repo === 'string' ? { repo: values.repo } : {}),
        ...(typeof values['base-branch'] === 'string' ? { base_branch: values['base-branch'] } : {}),
        dedupe_key: key,
    };
    let accepted: AgentInvokeAccepted;
    try {
        accepted = await boardFor().invokeAgent(ref, body);
    } catch (error) {
        throw uncertainWrite(error, key);
    }
    const text = `invoked ${ref}: invocation ${accepted.invocation_id}, task ${accepted.task_id}\n${accepted.url ? `${accepted.url}\n` : ''}`;
    const notes = noteLines(accepted);
    if (values.wait !== true) return { ...ok(accepted, text), ...(notes === '' ? {} : { stderr: notes }) };
    const ended = await waitFor({ ref, invocationId: accepted.invocation_id }, total, io, boardFor);
    return { ...ended, stderr: `${notes}${ended.stderr ?? ''}` };
}

function limitOf(raw: string | boolean | undefined): number | undefined {
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (typeof raw !== 'string' || !Number.isInteger(value) || value < LIST_LIMIT_MIN || value > LIST_LIMIT_MAX) {
        throw new UsageError(`--limit must be an integer ${LIST_LIMIT_MIN}..${LIST_LIMIT_MAX}, got "${String(raw)}"`);
    }
    return value;
}

async function runInvocations(args: readonly string[], _io: AgentIo, boardFor: BoardFor): Promise<CommandResult> {
    const { positionals, values } = argsOf(
        args,
        { name: 'invocations', shape: '<id|slug> [<invocation-id>]', min: 1, max: 2 },
        { limit: { type: 'string' }, before: { type: 'string' } }
    );
    const ref = positionals[0] as string;
    const one = positionals[1];
    if (one !== undefined) {
        if (values.limit !== undefined || values.before !== undefined) {
            throw new UsageError('--limit and --before read a page; give them without an invocation id');
        }
        const view = await boardFor().getAgentInvocation(ref, one);
        return ok(view, renderInvocation(view));
    }
    const limit = limitOf(values.limit);
    const before = typeof values.before === 'string' ? values.before : undefined;
    const page = await boardFor().listAgentInvocations(ref, { limit, before });
    const more =
        page.next_before === null ? '' : `more: bellows agent invocations ${ref} --before ${page.next_before}\n`;
    return ok(page, `${page.invocations.map(invocationLine).join('')}${more}`);
}

type AgentCommand = (args: readonly string[], io: AgentIo, boardFor: BoardFor) => Promise<CommandResult>;

/**
 * A 5xx (coded or not, e.g. 503 `UNAVAILABLE`) says the board could not confirm the invocation: that is no
 * verdict, so the command ends `unreachable` (exit 7) with the board's code kept, never `refused`.
 */
function unconfirmedAsUnreachable(command: AgentCommand): AgentCommand {
    return async (args, io, boardFor) => {
        try {
            return await command(args, io, boardFor);
        } catch (error) {
            if (!(error instanceof BoardError) || error.status < SERVER_ERROR_STATUS || io.signal?.aborted) throw error;
            const code = error.code ? ` [${error.code}]` : '';
            return {
                outcome: OUTCOME.unreachable,
                error: { message: error.message, code: error.code, status: error.status },
                stderr: `error: ${error.message}${code}\n`,
            };
        }
    };
}

const AGENT_HANDLERS: Record<string, AgentCommand> = {
    'agent list': runList,
    'agent invoke': unconfirmedAsUnreachable(runInvoke),
    'agent invocations': unconfirmedAsUnreachable(runInvocations),
};

/** The `agent <verb>` handlers keyed by the full command name `run.ts` dispatches on, bound to its client factory. */
export function agentCommands<Io extends AgentIo>(boardFor: (io: Io, deadlineAt?: number) => BoardClient) {
    return Object.fromEntries(
        Object.entries(AGENT_HANDLERS).map(([name, command]) => [
            name,
            (args: readonly string[], io: Io) => command(args, io, (deadlineAt) => boardFor(io, deadlineAt)),
        ])
    ) as Record<string, (args: readonly string[], io: Io) => Promise<CommandResult>>;
}
