import { permissionRank, type AgentView } from '@factory-ai/core/contract';
import type { AgentStore } from '../db/agents/agent-store.js';
import type { AgentThreadStore } from '../db/agents/agent-thread.js';
import type { AgentTriggerStore, CommentCommand } from '../db/agents/agent-trigger-store.js';
import type { IssueCommentClient } from '../github/issue-comment.js';
import type { CommentTriggerGitHub } from '../github/trigger-client.js';
import { logger } from '../log.js';
import type { InvokeDeps } from './invoke-agent.js';

/** What every step of one comment attempt shares (docs/agent-follow-ups.md, docs/agent-triggers.md). */

/** A command older than this is dropped instead of run: a task must not start on yesterday's comment. */
export const PENDING_MAX_AGE_MS = 21_600_000;
/** The trigger kind and the invocation source share this spelling. */
export const SOURCE = 'github_comment' as const;

export interface CommentTriggerDeps {
    triggers: AgentTriggerStore;
    agents: Pick<AgentStore, 'get' | 'getBySlug'>;
    github: CommentTriggerGitHub;
    invoke: InvokeDeps | null;
    /** The linked-follow-up store (the job store); null when the board has none. */
    threads: AgentThreadStore | null;
    /** Posts and finds the busy reply; null offline. */
    comments: Pick<IssueCommentClient, 'create' | 'findMarked'> | null;
}

export type CommandOutcome =
    | { kind: 'done'; reason: string }
    | { kind: 'retry'; reason: string; retryAfterMs: number | null };

export const done = (reason: string): CommandOutcome => ({ kind: 'done', reason });
export const retry = (reason: string, retryAfterMs: number | null = null): CommandOutcome => ({
    kind: 'retry',
    reason,
    retryAfterMs,
});

export const warnRefused = (agent: AgentView, code: string) =>
    logger('agent-triggers').warn({ agentId: agent.id, code }, 'agent command refused');

/** Null when the commenter may start the agent; otherwise the outcome that ends or reschedules the command. */
export async function refusedAsUnauthorized(
    deps: CommentTriggerDeps,
    minPermission: string,
    command: CommentCommand,
    signal: AbortSignal | undefined
): Promise<CommandOutcome | null> {
    const permission = await deps.github.permissionOf(command.repo, command.author.login, signal);
    if (permission.kind === 'unconfirmed') return retry(permission.reason, permission.retryAfterMs);
    if (permission.kind === 'absent') return done('denied');
    const rank = permissionRank(permission.permission);
    if (rank === null) return retry('malformed');
    const minimum = permissionRank(minPermission);
    if (minimum === null) return retry('malformed');
    return rank < minimum ? done('denied') : null;
}
