/**
 * The reply sink's shared vocabulary (docs/agent-replies.md): where an invocation answers, the invocation's status
 * derived from its thread, and the comment it leaves. No I/O; the board and its tests import it from core.
 */

export const REPLY_TARGET_KINDS = ['github_pr', 'github_issue'] as const;
export type ReplyTargetKind = (typeof REPLY_TARGET_KINDS)[number];
export type ReplyTarget = { github_pr: string } | { github_issue: string };

const GITHUB_THREAD_REF = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,8})$/;

export interface GitHubThreadRef {
    repo: string;
    number: number;
}

export type ReplyTargetParse =
    | { ok: true; kind: ReplyTargetKind; ref: string; target: ReplyTarget }
    | { ok: false; message: string };

/** The one validator of `agent_invocation.reply_target`: exactly one known key holding `owner/name#number`. */
export function parseReplyTarget(value: unknown): ReplyTargetParse {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { ok: false, message: 'reply must be an object' };
    }
    const entries = Object.entries(value);
    const kind = entries.length === 1 ? REPLY_TARGET_KINDS.find((k) => k === entries[0]![0]) : undefined;
    if (kind === undefined) return { ok: false, message: 'reply must name exactly one of github_pr or github_issue' };
    const ref = entries[0]![1];
    if (typeof ref !== 'string' || !GITHUB_THREAD_REF.test(ref)) {
        return { ok: false, message: `reply.${kind} must be owner/name#number` };
    }
    return { ok: true, kind, ref, target: kind === 'github_pr' ? { github_pr: ref } : { github_issue: ref } };
}

/** `owner/name#7` as a repo and an issue number; null for any other text. */
export function githubThreadOf(ref: string): GitHubThreadRef | null {
    const m = GITHUB_THREAD_REF.exec(ref);
    return m === null ? null : { repo: `${m[1]}/${m[2]}`, number: Number(m[3]) };
}

export const INVOCATION_STATUSES = [
    'queued',
    'running',
    'succeeded',
    'failed',
    'blocked',
    'question',
    'canceled',
] as const;
export type InvocationStatus = (typeof INVOCATION_STATUSES)[number];
/** The statuses that end an Action's wait; `queued` and `running` keep it going. */
export const SETTLED_INVOCATION_STATUSES = ['succeeded', 'failed', 'blocked', 'question', 'canceled'] as const;

/** What an invocation's status is derived from: the thread's head job and two thread-wide reads. */
export interface InvocationThreadFacts {
    /** The newest non-review job of the thread; null while the invocation has no task. */
    head: {
        status: 'queued' | 'running' | 'succeeded' | 'failed' | 'dead' | 'stopped';
        failureKind: string | null;
    } | null;
    /** A pending question a member can still answer is open on a running run of the thread. */
    questionOpen: boolean;
    /** A parked workflow round under an open wait continues a failed head. */
    continues: boolean;
}

/** The canonical invocation status of a thread; the invocation reads and the reply comment both use it. */
export function invocationStatusOf({ head, questionOpen, continues }: InvocationThreadFacts): InvocationStatus {
    if (head === null) return 'queued';
    if (head.status === 'stopped') return 'canceled';
    if (questionOpen) return 'question';
    switch (head.status) {
        case 'queued':
            return 'queued';
        case 'running':
            return 'running';
        case 'succeeded':
            return 'succeeded';
        case 'failed':
        case 'dead':
            if (continues) return 'running';
            return head.failureKind === 'blocked' ? 'blocked' : 'failed';
    }
}

export const REPLY_RETRYABLE_REASONS = [
    'transport',
    'rate-limited',
    'upstream-error',
    'aborted',
    'credential-unavailable',
    'scan-incomplete',
] as const;
export const REPLY_PERMANENT_REASONS = [
    'target-not-found',
    'target-forbidden',
    'payload-refused',
    'target-invalid',
] as const;
/** A permanent reason that parks a reply only when the previous delivery recorded the same one. */
export const REPLY_CONFIRM_REASONS = ['target-not-found', 'target-forbidden'] as const;
export const REPLY_ERRORS = [...REPLY_RETRYABLE_REASONS, ...REPLY_PERMANENT_REASONS] as const;
export type ReplyRetryableReason = (typeof REPLY_RETRYABLE_REASONS)[number];
export type ReplyPermanentReason = (typeof REPLY_PERMANENT_REASONS)[number];
export type ReplyError = (typeof REPLY_ERRORS)[number];

/** What one delivery came to; closed reasons only, so a result is safe to log and store. */
export type ReplyResult =
    | { status: 'delivered'; commentId: string; commentUrl: string; postedVersion: number }
    | { status: 'retryable'; reason: ReplyRetryableReason; retryAfterMs?: number }
    | { status: 'permanent'; reason: ReplyPermanentReason };

/** An invocation's reply as the UI and the invocation reads show it. */
export interface AgentReplyState {
    invocationId: string;
    state: 'pending' | 'delivered' | 'failed';
    version: number;
    postedVersion: number;
    commentUrl: string | null;
    error: ReplyError | null;
    updatedAt: string;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const REPLY_MARKER = new RegExp(`^<!-- bellows:invocation:(${UUID}) v=([1-9][0-9]{0,14}) -->`);

export const replyMarker = (invocationId: string, version: number): string =>
    `<!-- bellows:invocation:${invocationId} v=${version} -->`;

/** The marker on a comment's first line; null for any other body. */
export function parseReplyMarker(body: string): { invocationId: string; version: number } | null {
    const m = REPLY_MARKER.exec(body);
    return m === null ? null : { invocationId: m[1]!, version: Number(m[2]) };
}

export const REPLY_SUMMARY_LIMIT = 4000;
export const REPLY_QUESTION_LIMIT = 500;
export const REPLY_NAME_LIMIT = 100;
export const REPLY_MAX_QUESTIONS = 3;

export interface AgentReplyView {
    invocationId: string;
    version: number;
    agentName: string;
    status: InvocationStatus;
    summary: string | null;
    questions: readonly string[];
    prUrl: string | null;
    taskUrl: string;
}

const STATUS_LABELS: Record<InvocationStatus, string> = {
    queued: 'Queued',
    running: 'Working',
    succeeded: 'Done',
    failed: 'Failed',
    blocked: 'Blocked',
    question: 'Needs your answer',
    canceled: 'Canceled',
};
const SUMMARY_STATUSES: readonly InvocationStatus[] = ['succeeded', 'failed', 'blocked', 'canceled'];

/** Text an agent wrote: no comment markers, no live mentions, bounded in code points. */
function defuse(text: string, limit: number): string {
    const clean = text
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<!--|-->/g, '')
        .replace(/@(?=[A-Za-z0-9_])/g, '@​')
        .trim();
    const chars = Array.from(clean);
    return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : clean;
}

/** The comment body: marker, status line, summary or quoted questions, then the links. */
export function renderAgentReply(view: AgentReplyView): string {
    const lines = [
        replyMarker(view.invocationId, view.version),
        `**${defuse(view.agentName, REPLY_NAME_LIMIT)}** · ${STATUS_LABELS[view.status]}`,
    ];
    const summary = view.summary === null ? '' : defuse(view.summary, REPLY_SUMMARY_LIMIT);
    const questions = view.questions.slice(0, REPLY_MAX_QUESTIONS).map((q) => defuse(q, REPLY_QUESTION_LIMIT));
    if (view.status === 'question' && questions.length > 0) {
        lines.push('', 'The agent asked:');
        questions.forEach((q, i) => {
            if (i > 0) lines.push('>');
            for (const line of q.split('\n')) lines.push(`> ${line}`);
        });
    } else if (SUMMARY_STATUSES.includes(view.status) && summary !== '') {
        lines.push('', summary);
    }
    const links = [`[Open the task](${view.taskUrl})`];
    if (view.prUrl !== null) links.push(`[Pull request](${view.prUrl})`);
    lines.push('', links.join(' · '));
    return lines.join('\n');
}
