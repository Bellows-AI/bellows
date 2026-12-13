import {
    githubThreadOf,
    parseReplyMarker,
    type GitHubThreadRef,
    type ReplyResult,
    type ReplyTargetKind,
} from '@factory-ai/core/contract';
import {
    GitHubCommentError,
    type CommentErrorKind,
    type IssueComment,
    type IssueCommentClient,
} from '../github/issue-comment.js';
import type { AgentReplyItem } from './reply-store.js';

/**
 * Where a reply goes, by target kind (docs/agent-replies.md). A new kind is one entry of `REPLY_TARGET_KINDS` in core
 * and one entry here: the Record makes a missing sink a compile error.
 */

export interface ReplyDelivery {
    /** The target's reference as `parseReplyTarget` returned it. */
    ref: string;
    item: AgentReplyItem;
    /** The comment body rendered for `item.version`. */
    body: string;
    signal: AbortSignal;
    /** Asked right before every create or update: false while the lease is too close to its end to write. */
    canWrite: () => Promise<boolean>;
}
export type ReplySink = (delivery: ReplyDelivery) => Promise<ReplyResult>;

/** Clock skew between the board and GitHub: the marker scan starts this long before the invocation existed. */
export const SINCE_SLACK_MS = 300_000;

const ERROR_RESULTS: Record<CommentErrorKind, (retryAfterMs: number | null) => ReplyResult> = {
    not_found: () => ({ status: 'permanent', reason: 'target-not-found' }),
    forbidden: () => ({ status: 'permanent', reason: 'target-forbidden' }),
    refused: () => ({ status: 'permanent', reason: 'payload-refused' }),
    rate_limited: (retryAfterMs) =>
        retryAfterMs === null
            ? { status: 'retryable', reason: 'rate-limited' }
            : { status: 'retryable', reason: 'rate-limited', retryAfterMs },
    upstream: () => ({ status: 'retryable', reason: 'upstream-error' }),
    transport: () => ({ status: 'retryable', reason: 'transport' }),
    credential: () => ({ status: 'retryable', reason: 'credential-unavailable' }),
    incomplete: () => ({ status: 'retryable', reason: 'scan-incomplete' }),
    aborted: () => ({ status: 'retryable', reason: 'aborted' }),
};

/** Any throw is a verdict that settles the row: only a classified 404/403/422 is permanent, the rest retries. */
export function replyResultOfError(e: unknown): ReplyResult {
    if (e instanceof GitHubCommentError) return ERROR_RESULTS[e.kind](e.retryAfterMs);
    return { status: 'retryable', reason: 'transport' };
}

const delivered = (comment: IssueComment, postedVersion: number): ReplyResult => ({
    status: 'delivered',
    commentId: comment.id,
    commentUrl: comment.url,
    postedVersion,
});

async function existingComment(
    api: IssueCommentClient,
    thread: GitHubThreadRef,
    item: AgentReplyItem,
    signal: AbortSignal
): Promise<IssueComment | null> {
    const stored = item.commentId === null ? null : await api.read(thread.repo, item.commentId, signal);
    return (
        stored ??
        api.findMarked(thread.repo, thread.number, {
            invocationId: item.invocationId,
            since: new Date(item.invocationCreatedAt.getTime() - SINCE_SLACK_MS).toISOString(),
            signal,
        })
    );
}

/** PR conversations and issues share the issue-comments API, so one sink serves both kinds. */
export function githubReplySink(api: IssueCommentClient): ReplySink {
    return async ({ ref, item, body, signal, canWrite }) => {
        const thread = githubThreadOf(ref);
        if (thread === null) return { status: 'permanent', reason: 'target-invalid' };
        try {
            const existing = await existingComment(api, thread, item, signal);
            const remote = existing === null ? null : parseReplyMarker(existing.body);
            // A delivery that is not newer than the comment changes nothing: the newer one already shows the thread.
            if (existing !== null && remote !== null && remote.version >= item.version) {
                return delivered(existing, remote.version);
            }
            if (!(await canWrite())) return { status: 'retryable', reason: 'aborted' };
            const written =
                existing === null
                    ? await api.create(thread.repo, thread.number, body, signal)
                    : await api.update(thread.repo, existing.id, body, signal);
            return delivered(written, item.version);
        } catch (e) {
            return replyResultOfError(e);
        }
    };
}

export function replySinks(api: IssueCommentClient): Record<ReplyTargetKind, ReplySink> {
    const github = githubReplySink(api);
    return { github_pr: github, github_issue: github };
}
