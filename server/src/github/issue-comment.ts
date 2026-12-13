import { READ_RATE_LIMITED } from '@factory-ai/core/batch';
import { CONTENT_TYPE_HEADER, JSON_CONTENT_TYPE, parseReplyMarker } from '@factory-ai/core/contract';
import { GitHubAppError } from './app-token.js';
import { classifyReadFailure } from './pr-read.js';
import type { TokenProvider } from './token.js';

/**
 * The issue-comments API through the org's installation token (docs/agent-replies.md). A PR's conversation is the
 * same API as an issue's, so one client serves `github_pr` and `github_issue` targets. Every failure is classified;
 * a caller never has to read a status code.
 */

export const COMMENT_ERROR_KINDS = [
    'not_found',
    'forbidden',
    'rate_limited',
    'transport',
    'upstream',
    'credential',
    'refused',
    'incomplete',
    'aborted',
] as const;
export type CommentErrorKind = (typeof COMMENT_ERROR_KINDS)[number];

export class GitHubCommentError extends GitHubAppError {
    constructor(
        message: string,
        readonly kind: CommentErrorKind,
        readonly retryAfterMs: number | null = null
    ) {
        super(message);
    }
}

export interface IssueComment {
    id: string;
    url: string;
    body: string;
    /** The author is a GitHub App or bot account (`user.type` is `Bot`). */
    botAuthored: boolean;
}

export interface IssueCommentClient {
    /** One comment, or null when GitHub answers 404 for it. */
    read(repo: string, commentId: string, signal?: AbortSignal): Promise<IssueComment | null>;
    create(repo: string, number: number, body: string, signal?: AbortSignal): Promise<IssueComment>;
    update(repo: string, commentId: string, body: string, signal?: AbortSignal): Promise<IssueComment>;
    /**
     * The bot comment of `invocationId` among the thread's comments updated since `since`, or null once the last
     * page has been read. Rejects with kind `incomplete` when the pages run out first: never "none found".
     */
    findMarked(
        repo: string,
        number: number,
        request: { invocationId: string; since: string; signal?: AbortSignal }
    ): Promise<IssueComment | null>;
}

const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
export const MAX_COMMENT_PAGES = 10;
const ERROR_DETAIL_LIMIT = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_GONE = 410;
const HTTP_UNPROCESSABLE = 422;
const HTTP_SERVER_ERROR = 500;

/** A non-2xx answer: 401 is our credential, 422 our payload, 404/410/403 the target, 429 and limits the rate. */
export function classifyCommentFailure(
    method: string,
    path: string,
    response: { status: number; headers: Headers; detail: string },
    nowMs: number
): GitHubCommentError {
    const { status, detail } = response;
    const message = `${method} ${path} failed with ${status}${detail ? `: ${detail}` : ''}`;
    if (status === HTTP_UNAUTHORIZED) return new GitHubCommentError(message, 'credential');
    if (status === HTTP_UNPROCESSABLE) return new GitHubCommentError(message, 'refused');
    const read = classifyReadFailure(path, response, nowMs);
    if (read.kind === READ_RATE_LIMITED) return new GitHubCommentError(message, 'rate_limited', read.retryAfterMs);
    if (status === HTTP_NOT_FOUND || status === HTTP_GONE) return new GitHubCommentError(message, 'not_found');
    if (status === HTTP_FORBIDDEN) return new GitHubCommentError(message, 'forbidden');
    return new GitHubCommentError(message, status >= HTTP_SERVER_ERROR ? 'upstream' : 'transport');
}

interface CommentPayload {
    id?: unknown;
    html_url?: unknown;
    body?: unknown;
    user?: { type?: unknown } | null;
}

function toComment(payload: CommentPayload): IssueComment {
    if (typeof payload.id !== 'number' || typeof payload.html_url !== 'string') {
        throw new GitHubCommentError('GitHub answered a comment without an id or url', 'transport');
    }
    return {
        id: String(payload.id),
        url: payload.html_url,
        body: typeof payload.body === 'string' ? payload.body : '',
        botAuthored: payload.user?.type === 'Bot',
    };
}

/** A transport-level failure: a request our own signal cut short is `aborted`, any other is `transport`. */
const interrupted = (message: string, signal?: AbortSignal) =>
    new GitHubCommentError(message, signal?.aborted ? 'aborted' : 'transport');

function markedIn(batch: CommentPayload[], invocationId: string): IssueComment | null {
    for (const payload of batch) {
        const comment = toComment(payload);
        if (comment.botAuthored && parseReplyMarker(comment.body)?.invocationId === invocationId) return comment;
    }
    return null;
}

export function createIssueCommentClient({
    apiUrl,
    tokens,
    fetchFn = fetch,
    now = Date.now,
}: {
    apiUrl: string;
    tokens: Pick<TokenProvider, 'get'>;
    fetchFn?: typeof fetch;
    now?: () => number;
}): IssueCommentClient {
    async function request(method: string, path: string, signal?: AbortSignal, body?: unknown): Promise<unknown> {
        const token = await tokens.get().catch(() => {
            throw new GitHubCommentError('installation token unavailable', 'credential');
        });
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        let response: Response;
        try {
            response = await fetchFn(`${apiUrl}${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${token}`,
                    accept: 'application/vnd.github+json',
                    'user-agent': 'factory-ai',
                    ...(body === undefined ? {} : { [CONTENT_TYPE_HEADER]: JSON_CONTENT_TYPE }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
        } catch (e) {
            throw interrupted((e as Error).message, signal);
        }
        if (!response.ok) {
            let detail: string;
            try {
                detail = (await response.text()).slice(0, ERROR_DETAIL_LIMIT);
            } catch (e) {
                // A body that never finished says nothing about the target: never a 403 or 404 verdict.
                throw interrupted((e as Error).message, signal);
            }
            throw classifyCommentFailure(
                method,
                path,
                { status: response.status, headers: response.headers, detail },
                now()
            );
        }
        return response.json().catch(() => {
            throw interrupted('GitHub answered an unreadable body', signal);
        });
    }

    return {
        async read(repo, commentId, signal) {
            try {
                return toComment(
                    (await request('GET', `/repos/${repo}/issues/comments/${commentId}`, signal)) as CommentPayload
                );
            } catch (e) {
                if (e instanceof GitHubCommentError && e.kind === 'not_found') return null;
                throw e;
            }
        },

        async create(repo, number, body, signal) {
            return toComment(
                (await request('POST', `/repos/${repo}/issues/${number}/comments`, signal, { body })) as CommentPayload
            );
        },

        async update(repo, commentId, body, signal) {
            return toComment(
                (await request('PATCH', `/repos/${repo}/issues/comments/${commentId}`, signal, {
                    body,
                })) as CommentPayload
            );
        },

        async findMarked(repo, number, { invocationId, since, signal }) {
            for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
                const path = `/repos/${repo}/issues/${number}/comments?per_page=${PAGE_SIZE}&page=${page}&since=${encodeURIComponent(since)}`;
                const batch = await request('GET', path, signal);
                if (!Array.isArray(batch)) {
                    throw new GitHubCommentError('GitHub answered a comment list that is not a list', 'transport');
                }
                const marked = markedIn(batch as CommentPayload[], invocationId);
                if (marked !== null) return marked;
                if (batch.length < PAGE_SIZE) return null;
            }
            throw new GitHubCommentError('the comment scan did not reach the last page', 'incomplete');
        },
    };
}
