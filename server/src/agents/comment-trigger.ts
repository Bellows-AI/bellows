import {
    isBotAuthor,
    parseAgentComment,
    parseAgentFollowUp,
    untrustedInputGaps,
    type AgentView,
} from '@factory-ai/core/contract';
import type { CommentCommand, PendingCommand } from '../db/agents/agent-trigger-store.js';
import { PlanLimitError } from '../db/plan-limits.js';
import { OrgInactiveError } from '../db/org-status.js';
import { startIntervalLoop } from '../interval-loop.js';
import { logger } from '../log.js';
import { LEASE_MS, NOTIFICATION_INTERVAL_MS, PASS_BUDGET_MS } from '../notifications/delivery-loop.js';
import type { OrgRegistry, OrgRuntime } from '../orgs.js';
import type { ServerMetrics } from '../metrics.js';
import type { Track } from '../shutdown.js';
import {
    PENDING_MAX_AGE_MS,
    SOURCE,
    done,
    refusedAsUnauthorized,
    retry,
    warnRefused,
    type CommandOutcome,
    type CommentTriggerDeps,
} from './comment-outcome.js';
import { BUSY_REPLY_FAILED, finishBusyReply, planFollowUp, processFollowUp } from './follow-up.js';
import { invokeAgent, invokeDepsOf, type InvokeChecks, type InvokeDeps } from './invoke-agent.js';

/**
 * The `@bellows` comment trigger (docs/agent-triggers.md): a signed `issue_comment` is parsed, matched to a trigger,
 * the commenter's permission is confirmed through the App installation, and `invokeAgent` starts the task. A command
 * GitHub cannot confirm stays in `agent_trigger_pending` and the loop `agent-trigger-retry` finishes it.
 */

/** The webhook's own attempt; GitHub's delivery timeout is 10 s. */
export const INLINE_BUDGET_MS = 8_000;
export const AGENT_TRIGGER_INTERVAL_MS = NOTIFICATION_INTERVAL_MS;
const ITEM_TIMEOUT_MS = 30_000;
const BATCH_SIZE = 25;
const HTTP_UNAVAILABLE = 503;

/** The fields of an `issue_comment` delivery this path reads. */
export interface CommentPayload {
    action?: unknown;
    installation?: { id?: unknown } | null;
    repository?: { full_name?: unknown } | null;
    issue?: {
        number?: unknown;
        title?: unknown;
        body?: unknown;
        pull_request?: unknown;
        labels?: { name?: unknown }[] | null;
    } | null;
    comment?: {
        id?: unknown;
        html_url?: unknown;
        body?: unknown;
        user?: { login?: unknown; id?: unknown; type?: unknown } | null;
    } | null;
}

/** A comment as the webhook understood it, before the command is parsed. */
export interface CommentEvent {
    installation: string;
    repo: string;
    number: number;
    target: 'pr' | 'issue';
    commentId: number;
    commentUrl: string;
    body: string;
    author: { login: string; id: number | null; type: string | null };
    title: string;
    issueBody: string;
    labels: string[];
}

const isPositive = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Null for a delivery that is not a created comment with an installation, repository, number, comment id and author. */
export function parseCommentEvent(payload: CommentPayload): CommentEvent | null {
    if (payload.action !== 'created') return null;
    const installation = payload.installation?.id;
    const repo = payload.repository?.full_name;
    const number = payload.issue?.number;
    const comment = payload.comment;
    const login = comment?.user?.login;
    if (!isPositive(installation) || typeof repo !== 'string' || repo === '') return null;
    if (!isPositive(number) || !isPositive(comment?.id) || typeof login !== 'string' || login === '') return null;
    const commentUrl = comment.html_url;
    if (
        typeof commentUrl !== 'string' ||
        !commentUrl.startsWith('https://') ||
        !commentUrl.endsWith(`#issuecomment-${comment.id}`)
    )
        return null;
    return {
        installation: String(installation),
        repo,
        number,
        target: payload.issue?.pull_request === undefined ? 'issue' : 'pr',
        commentId: comment.id,
        commentUrl,
        body: text(comment.body),
        author: {
            login,
            id: isPositive(comment.user?.id) ? comment.user.id : null,
            type: typeof comment.user?.type === 'string' ? comment.user.type : null,
        },
        title: text(payload.issue?.title),
        issueBody: text(payload.issue?.body),
        labels: (payload.issue?.labels ?? []).map((l) => text(l.name)).filter((n) => n !== ''),
    };
}

/** The deps of an org's runtime; null when the board lacks the agents, triggers, GitHub client or job store. */
export function commentTriggerDepsOf(
    rt:
        | Pick<
              OrgRuntime,
              'agents' | 'agentTriggers' | 'agentTriggerGitHub' | 'agentReplyComments' | 'jobs' | 'workflows' | 'repos'
          >
        | null
        | undefined,
    checks: InvokeChecks
): CommentTriggerDeps | null {
    const invoke = invokeDepsOf(rt ?? null, checks);
    if (!rt?.agents || !rt.agentTriggers || !rt.agentTriggerGitHub || invoke === null) return null;
    return {
        triggers: rt.agentTriggers,
        agents: rt.agents,
        github: rt.agentTriggerGitHub,
        invoke,
        threads: rt.jobs ?? null,
        comments: rt.agentReplyComments ?? null,
    };
}

/** The command the queue keeps for a comment: what the loop needs to repeat the routing without reading the comment. */
function commandOf(event: CommentEvent, command: string, rest: string): CommentCommand {
    return {
        repo: event.repo,
        number: event.number,
        target: event.target,
        commentId: event.commentId,
        commentUrl: event.commentUrl,
        command,
        rest,
        author: { login: event.author.login, id: event.author.id },
        title: event.title,
        body: event.issueBody,
        labels: event.labels,
    };
}

/** Claims the comment and schedules it for the loop at once; a comment already claimed stays with its claimant. */
async function claimForRetry(deps: CommentTriggerDeps, command: CommentCommand, reason: string): Promise<void> {
    const claim = await deps.triggers.enqueue(command, LEASE_MS);
    if (claim !== null) await finish(deps, claim, retry(reason));
}

/**
 * The linked-follow-up hook (docs/agent-follow-ups.md). It runs after the bot check and before the command is parsed or a
 * trigger matched: a comment on a thread that already has an open agent link is a follow-up, not a new invocation.
 * `handled` stops the comment here; `not_linked` leaves it to the new-invocation path.
 */
export interface LinkedFollowUpRequest {
    deps: CommentTriggerDeps;
    event: CommentEvent;
    inlineBudgetMs?: number;
}
export type LinkedFollowUpOutcome = { kind: 'not_linked' } | { kind: 'handled' };
export async function routeLinkedFollowUp({
    deps,
    event,
    inlineBudgetMs = INLINE_BUDGET_MS,
}: LinkedFollowUpRequest): Promise<LinkedFollowUpOutcome> {
    if (deps.threads === null) return { kind: 'not_linked' };
    const parsed = parseAgentFollowUp(event.body);
    if (parsed === null) return { kind: 'not_linked' };
    let plan: Awaited<ReturnType<typeof planFollowUp>>;
    try {
        plan = await planFollowUp(deps, deps.threads, {
            repo: event.repo,
            number: event.number,
            target: event.target,
            word: parsed.word,
            rest: parsed.rest,
            text: parsed.text,
        });
    } catch (e) {
        // An unconfirmed read: keep the comment for the loop, which repeats the routing from the start.
        logger('agent-triggers').warn({ err: e }, 'follow-up routing unconfirmed');
        await claimForRetry(deps, commandOf(event, parsed.word ?? '', parsed.rest), 'routing-unconfirmed');
        return { kind: 'handled' };
    }
    if (plan.kind === 'none') return { kind: 'not_linked' };
    if (plan.kind === 'silent') return { kind: 'handled' };
    // The same claim, attempt and settle as a new command: the pending row keeps an unconfirmed read for the loop.
    await attemptClaimed(
        deps,
        commandOf(event, plan.viaWord ? (parsed.word as string) : '', plan.text),
        inlineBudgetMs
    );
    return { kind: 'handled' };
}

/** The input of R7/R8: strings only, keys per target kind. */
export function commentInput(
    command: CommentCommand,
    pull: { head: string; base: string } | null
): Record<string, string> {
    const common = { title: command.title, body: command.body, comment: command.rest, author: command.author.login };
    return command.target === 'pr'
        ? { pr: String(command.number), ...common, head: pull?.head ?? '', base: pull?.base ?? '' }
        : { issue: String(command.number), ...common, labels: command.labels.join(',') };
}

type Pull = { head: string; base: string };

/** A pull request's head and base, or the outcome of a read that did not confirm them; an issue has neither. */
async function pullOf(
    deps: CommentTriggerDeps,
    command: CommentCommand,
    signal: AbortSignal | undefined
): Promise<{ pull: Pull | null } | { outcome: CommandOutcome }> {
    if (command.target !== 'pr') return { pull: null };
    const read = await deps.github.pullOf(command.repo, command.number, signal);
    if (read.kind === 'unconfirmed') return { outcome: retry(read.reason, read.retryAfterMs) };
    if (read.kind === 'absent') return { outcome: done('thread-gone') };
    return { pull: { head: read.head, base: read.base } };
}

/** The funnel call, then the reaction for a created invocation only. */
async function start({
    deps,
    invoke,
    agent,
    command,
    pull,
    signal,
}: {
    deps: CommentTriggerDeps;
    invoke: InvokeDeps;
    agent: AgentView;
    command: CommentCommand;
    pull: Pull | null;
    signal: AbortSignal | undefined;
}): Promise<CommandOutcome> {
    const thread = `${command.repo}#${command.number}`;
    const result = await invokeAgent(invoke, {
        agent,
        source: SOURCE,
        sourceRef: command.commentUrl,
        actor: { kind: 'github', login: command.author.login, id: command.author.id },
        createdBy: null,
        dedupeKey: `comment-${command.commentId}`,
        input: commentInput(command, pull),
        repo: command.repo,
        baseBranch: null,
        reply: command.target === 'pr' ? { github_pr: thread } : { github_issue: thread },
        link: {
            kind: command.target === 'pr' ? 'github_pr' : 'github_issue',
            repo: command.repo,
            number: command.number,
        },
    });
    if (result.kind === 'refused') {
        if (result.status === HTTP_UNAVAILABLE) return retry(result.code);
        warnRefused(agent, result.code);
        return done('refused');
    }
    if (result.kind === 'created' && !(await deps.github.acknowledge(command.repo, command.commentId, signal))) {
        logger('agent-triggers').debug({ agentId: agent.id }, 'agent command not acknowledged');
    }
    return done('invoked');
}

/**
 * One attempt for one command: re-resolve the trigger and agent, read the permission (and the pull request), start
 * the task. `done` for every conclusive outcome (including a denial, which is silent), `retry` for anything GitHub
 * or the board could not confirm; an agent that cannot be read is unconfirmed, never gone. Never throws.
 */
export async function processCommand(
    deps: CommentTriggerDeps,
    command: CommentCommand,
    signal?: AbortSignal,
    previous: string | null = null
): Promise<CommandOutcome> {
    const attempt = attemptCommand(deps, command, signal, previous);
    const outcome = await (signal ? withinBudget(attempt, signal) : attempt);
    // A cut-off busy reply stays a busy reply: the next attempt must not re-decide the comment as a follow-up.
    return previous?.startsWith(BUSY_REPLY_FAILED) && outcome.kind === 'retry' && outcome.reason === BUDGET_EXCEEDED
        ? retry(previous)
        : outcome;
}

/** The reason of an outcome cut short by the signal: the attempt may still finish, the dedupe key makes a repeat converge. */
export const BUDGET_EXCEEDED = 'budget-exceeded';

/** The attempt's outcome, or a retry once `signal` aborts; calls that take no signal (the funnel) cannot outlast it. */
function withinBudget(attempt: Promise<CommandOutcome>, signal: AbortSignal): Promise<CommandOutcome> {
    return new Promise((resolve) => {
        const expire = () => resolve(retry(BUDGET_EXCEEDED));
        if (signal.aborted) return expire();
        signal.addEventListener('abort', expire, { once: true });
        void attempt.then((outcome) => {
            signal.removeEventListener('abort', expire);
            resolve(outcome);
        });
    });
}

async function attemptCommand(
    deps: CommentTriggerDeps,
    command: CommentCommand,
    signal: AbortSignal | undefined,
    previous: string | null
): Promise<CommandOutcome> {
    try {
        const finished = await finishBusyReply(deps, command, previous, signal);
        if (finished !== null) return finished;
        const followed = await processFollowUp(deps, command, signal);
        if (followed !== null) return followed;
        const trigger = await deps.triggers.match({
            kind: SOURCE,
            command: command.command,
            on: command.target,
            repo: command.repo,
        });
        if (trigger === null) return done('no-trigger');
        const agent = await deps.agents.get(trigger.agentId);
        if (agent === null || deps.invoke === null) return retry('agent-unreadable');
        const stored = await deps.invoke.jobs.invocationByKey(agent.id, SOURCE, `comment-${command.commentId}`);
        if (stored !== null) return done('already-handled');

        const unauthorized = await refusedAsUnauthorized(deps, trigger.minPermission, command, signal);
        if (unauthorized !== null) return unauthorized;
        const read = await pullOf(deps, command, signal);
        if ('outcome' in read) return read.outcome;
        if (untrustedInputGaps(agent.params).length > 0) {
            warnRefused(agent, 'untrusted-input');
            return done('untrusted-input');
        }
        return await start({ deps, invoke: deps.invoke, agent, command, pull: read.pull, signal });
    } catch (e) {
        if (e instanceof PlanLimitError || e instanceof OrgInactiveError) {
            logger('agent-triggers').warn({ code: e.name }, 'agent command refused');
            return done('refused');
        }
        return retry('error');
    }
}

/** Settles one claimed command: a conclusive outcome deletes the row, an unconfirmed one reschedules it. */
async function finish(
    deps: CommentTriggerDeps,
    claim: { token: string; id: string },
    outcome: CommandOutcome
): Promise<void> {
    await deps.triggers.settle(
        claim.token,
        claim.id,
        outcome.kind === 'done'
            ? { kind: 'done' }
            : { kind: 'retry', reason: outcome.reason, retryAfterMs: outcome.retryAfterMs }
    );
}

/** Claims the comment id, makes one bounded attempt and settles it; a comment already claimed is left to its claimant. */
async function attemptClaimed(
    deps: CommentTriggerDeps,
    command: CommentCommand,
    inlineBudgetMs: number
): Promise<void> {
    const claim = await deps.triggers.enqueue(command, LEASE_MS);
    if (claim === null) return;
    const outcome = await processCommand(deps, command, AbortSignal.timeout(inlineBudgetMs));
    // An exhausted budget leaves the claim unsettled: its lease lapses and the retry loop takes the command.
    if (!(outcome.kind === 'retry' && outcome.reason === BUDGET_EXCEEDED)) await finish(deps, claim, outcome);
}

/**
 * The webhook entry: bots out, the linked-follow-up hook, the grammar, a matching trigger, the claim of the comment
 * id and one bounded attempt. Never throws; the caller's answer and the PR-wait folding do not depend on it.
 */
export async function handleCommentEvent({
    orgs,
    payload,
    checks,
    followUp = routeLinkedFollowUp,
    inlineBudgetMs = INLINE_BUDGET_MS,
}: {
    orgs: Pick<OrgRegistry, 'for'>;
    payload: CommentPayload;
    checks: InvokeChecks;
    followUp?: typeof routeLinkedFollowUp;
    inlineBudgetMs?: number;
}): Promise<void> {
    try {
        const event = parseCommentEvent(payload);
        if (event === null || isBotAuthor(event.author.login, event.author.type)) return;
        const deps = commentTriggerDepsOf(await orgs.for(event.installation), checks);
        if (deps === null) return;
        if ((await followUp({ deps, event, inlineBudgetMs })).kind === 'handled') return;
        const parsed = parseAgentComment(event.body);
        if (parsed === null) return;
        const command = commandOf(event, parsed.command, parsed.rest);
        let matched: Awaited<ReturnType<typeof deps.triggers.match>>;
        try {
            matched = await deps.triggers.match({
                kind: SOURCE,
                command: command.command,
                on: command.target,
                repo: command.repo,
            });
        } catch (e) {
            logger('agent-triggers').warn({ err: e }, 'trigger match unconfirmed');
            await claimForRetry(deps, command, 'routing-unconfirmed');
            return;
        }
        if (matched === null) return;
        await attemptClaimed(deps, command, inlineBudgetMs);
    } catch (e) {
        logger('agent-triggers').warn({ err: e }, 'comment trigger failed');
    }
}

interface PassClock {
    now: () => number;
    deadlineAt: number;
    itemTimeoutMs: number;
}

/** One leased command: dropped when six hours old (checked before any read), else processed and settled. */
async function runItem(deps: CommentTriggerDeps, token: string, item: PendingCommand, clock: PassClock): Promise<void> {
    const claim = { token, id: item.id };
    if (clock.now() - item.createdAt.getTime() >= PENDING_MAX_AGE_MS) {
        logger('agent-triggers').warn(
            { commentId: item.command.commentId, reason: item.lastError ?? 'none' },
            'agent command expired'
        );
        await deps.triggers.settle(claim.token, claim.id, { kind: 'done' });
        return;
    }
    const signal = AbortSignal.timeout(Math.max(1, Math.min(clock.itemTimeoutMs, clock.deadlineAt - clock.now())));
    await finish(deps, claim, await processCommand(deps, item.command, signal, item.lastError));
}

/** Leases and runs one organization's due commands until none is due or the pass budget is spent. */
async function passOrg(deps: CommentTriggerDeps, clock: PassClock): Promise<void> {
    while (clock.now() < clock.deadlineAt) {
        const lease = await deps.triggers.lease(BATCH_SIZE, LEASE_MS);
        if (!lease) return;
        try {
            for (const item of lease.items) {
                if (clock.now() >= clock.deadlineAt) break;
                await runItem(deps, lease.token, item, clock);
            }
        } finally {
            await deps.triggers.release(lease.token);
        }
    }
}

/** One pass over every org: lease, process, settle. One org's failure is logged, not thrown. */
export function createAgentTriggerRetry({
    orgs,
    checks,
    now = Date.now,
    passBudgetMs = PASS_BUDGET_MS,
    itemTimeoutMs = ITEM_TIMEOUT_MS,
}: {
    orgs: Pick<OrgRegistry, 'list' | 'for'>;
    checks: InvokeChecks;
    now?: () => number;
    passBudgetMs?: number;
    itemTimeoutMs?: number;
}): () => Promise<void> {
    return async () => {
        for (const org of await orgs.list()) {
            try {
                const deps = commentTriggerDepsOf(await orgs.for(org.id), checks);
                if (deps !== null) await passOrg(deps, { now, deadlineAt: now() + passBudgetMs, itemTimeoutMs });
            } catch (e) {
                logger('agent-triggers').error({ orgId: org.id, err: e }, 'agent trigger pass failed');
            }
        }
    };
}

/** Starts the retry loop on this replica after the migrations; safe on every replica (rows are leased under a token). */
export function startAgentTriggerRetry({
    orgs,
    checks,
    metrics,
    ready,
    track,
}: {
    orgs: OrgRegistry;
    checks: InvokeChecks;
    metrics: Pick<ServerMetrics, 'timedPass'>;
    ready: Promise<unknown>;
    track: Track;
}): void {
    const pass = createAgentTriggerRetry({ orgs, checks });
    void ready.then(() =>
        track(() =>
            startIntervalLoop(
                'agent-trigger-retry',
                () => metrics.timedPass('agent_trigger_retry', pass),
                AGENT_TRIGGER_INTERVAL_MS
            )
        )
    );
}
