import { READ_RATE_LIMITED } from '@factory-ai/core/pr';
import { CONTENT_TYPE_HEADER, JSON_CONTENT_TYPE, type PrPublishAction } from '@factory-ai/core/contract';
import { GitHubAppError } from './app-token.js';
import { classifyReadFailure } from './pr-read.js';
import type { TokenProvider } from './token.js';

/**
 * The pull-request writes a task's `publish_pull_request` makes through the org's installation token
 * (docs/gateway-github.md). Every failure is a `GitHubPullRequestError` naming one kind, and a read that did not
 * answer is never "no pull request": the service above creates nothing after a lookup that failed.
 */

export const PR_ERROR_KINDS = [
    'branch_not_pushed',
    'nothing_to_compare',
    'already_exists',
    'permission',
    'rate_limited',
    'not_found',
    'credential',
    'refused',
    'unavailable',
    'lost',
] as const;
export type PrErrorKind = (typeof PR_ERROR_KINDS)[number];

export class GitHubPullRequestError extends GitHubAppError {
    constructor(
        message: string,
        readonly kind: PrErrorKind,
        readonly retryAfterMs: number | null = null
    ) {
        super(message);
    }
}

export interface OpenPullRequest {
    number: number;
    url: string;
    base: string;
}

export interface PullRequestClient {
    /** The open pull requests whose head is `branch` of `repo`; rejects when the answer is not confirmed. */
    listOpen(repo: string, branch: string, signal?: AbortSignal): Promise<OpenPullRequest[]>;
    /** The repository's default branch; rejects when the answer is not confirmed. */
    defaultBranch(repo: string, signal?: AbortSignal): Promise<string>;
    create(
        repo: string,
        fields: { title: string; body: string; head: string; base: string; draft: boolean },
        signal?: AbortSignal
    ): Promise<OpenPullRequest>;
    update(
        repo: string,
        number: number,
        fields: { title: string; body: string },
        signal?: AbortSignal
    ): Promise<OpenPullRequest>;
}

export interface PublishedPullRequest {
    number: number;
    url: string;
    action: PrPublishAction;
}

/** Five sequential calls at most (list, default branch, create, list, update) stay inside the MCP tool's 55 s deadline. */
const REQUEST_TIMEOUT_MS = 10_000;
const LIST_PAGE_SIZE = 100;
const DETAIL_LIMIT = 600;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_UNPROCESSABLE = 422;
const HTTP_SERVER_ERROR = 500;

const NOTHING_TO_COMPARE = /no commits between/i;
const ALREADY_EXISTS = /pull request already exists/i;
const HEAD_INVALID = /"field"\s*:\s*"head"/i;

/** A non-2xx answer as a kind. 422 is told apart by what GitHub says of it; 403 is a rate limit or a missing permission. */
export function classifyPullRequestFailure(
    method: string,
    path: string,
    response: { status: number; headers: Headers; detail: string },
    nowMs: number
): GitHubPullRequestError {
    const { status, detail } = response;
    const message = `${method} ${path} failed with ${status}`;
    if (status === HTTP_UNAUTHORIZED) return new GitHubPullRequestError(message, 'credential');
    const read = classifyReadFailure(path, response, nowMs);
    if (read.kind === READ_RATE_LIMITED) return new GitHubPullRequestError(message, 'rate_limited', read.retryAfterMs);
    if (status === HTTP_FORBIDDEN) return new GitHubPullRequestError(message, 'permission');
    if (status === HTTP_NOT_FOUND) return new GitHubPullRequestError(message, 'not_found');
    if (status === HTTP_UNPROCESSABLE) {
        if (ALREADY_EXISTS.test(detail)) return new GitHubPullRequestError(message, 'already_exists');
        if (NOTHING_TO_COMPARE.test(detail)) return new GitHubPullRequestError(message, 'nothing_to_compare');
        if (HEAD_INVALID.test(detail)) return new GitHubPullRequestError(message, 'branch_not_pushed');
        return new GitHubPullRequestError(message, 'refused');
    }
    return new GitHubPullRequestError(message, status >= HTTP_SERVER_ERROR ? 'unavailable' : 'refused');
}

interface PullPayload {
    number?: unknown;
    html_url?: unknown;
    state?: unknown;
    base?: { ref?: unknown } | null;
    head?: { ref?: unknown } | null;
}

const malformed = (what: string) => new GitHubPullRequestError(`GitHub answered ${what} that is not usable`, 'lost');

function toPull(payload: unknown): OpenPullRequest {
    const pull = (typeof payload === 'object' && payload !== null ? payload : {}) as PullPayload;
    const base = pull.base?.ref;
    if (!Number.isSafeInteger(pull.number) || typeof pull.html_url !== 'string' || typeof base !== 'string') {
        throw malformed('a pull request');
    }
    return { number: pull.number as number, url: pull.html_url, base };
}

export function createPullRequestClient({
    apiUrl,
    tokens,
    fetchFn = fetch,
    now = Date.now,
}: {
    apiUrl: string;
    tokens: Pick<TokenProvider, 'get'>;
    fetchFn?: typeof fetch;
    now?: () => number;
}): PullRequestClient {
    async function request(method: string, path: string, signal?: AbortSignal, body?: unknown): Promise<unknown> {
        const token = await tokens.get().catch(() => {
            throw new GitHubPullRequestError('installation token unavailable', 'credential');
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
        } catch {
            // A timeout or a dropped connection: the request may or may not have landed.
            throw new GitHubPullRequestError(`${method} ${path} got no answer`, 'lost');
        }
        if (!response.ok) {
            let detail: string;
            try {
                detail = (await response.text()).slice(0, DETAIL_LIMIT);
            } catch {
                throw new GitHubPullRequestError(`${method} ${path} answer was cut short`, 'lost');
            }
            throw classifyPullRequestFailure(
                method,
                path,
                { status: response.status, headers: response.headers, detail },
                now()
            );
        }
        return response.json().catch(() => {
            throw malformed('a body');
        });
    }

    return {
        async listOpen(repo, branch, signal) {
            const owner = repo.split('/')[0] ?? '';
            const head = encodeURIComponent(`${owner}:${branch}`);
            const list = await request(
                'GET',
                `/repos/${repo}/pulls?state=open&head=${head}&per_page=${LIST_PAGE_SIZE}`,
                signal
            );
            if (!Array.isArray(list)) throw malformed('a pull request list');
            // GitHub ignores a head filter it cannot parse and lists everything: keep only the branch's own.
            const own = list.filter((item: PullPayload) => item?.head?.ref === branch && item.state === 'open');
            if (own.length !== list.length) throw malformed('a pull request list with other heads');
            return own.map(toPull);
        },

        async defaultBranch(repo, signal) {
            const found = (await request('GET', `/repos/${repo}`, signal)) as { default_branch?: unknown } | null;
            const branch = found?.default_branch;
            if (typeof branch !== 'string' || branch === '') throw malformed('a repository');
            return branch;
        },

        async create(repo, fields, signal) {
            return toPull(await request('POST', `/repos/${repo}/pulls`, signal, fields));
        },

        async update(repo, number, fields, signal) {
            return toPull(await request('PATCH', `/repos/${repo}/pulls/${number}`, signal, fields));
        },
    };
}

/** The open pull request a publish should rewrite: the one on the task's base, else the first. */
const pickOpen = (open: readonly OpenPullRequest[], base: string | null): OpenPullRequest | undefined =>
    open.find((pull) => pull.base === base) ?? open[0];

/**
 * Opens the task branch's pull request, or rewrites the one already open; never a second.
 * A create whose answer is lost or unavailable, or that GitHub refuses because one exists, looks the branch up again.
 */
export async function publishPullRequest(
    client: PullRequestClient,
    target: { repo: string; branch: string; base: string | null },
    text: { title: string; body: string; draft: boolean },
    signal?: AbortSignal
): Promise<PublishedPullRequest> {
    const { repo, branch } = target;
    const { title, body, draft } = text;
    // A cancelled call writes nothing more. What a write already sent is unknown: the same "nothing confirmed" as a lost answer.
    const live = (): void => {
        if (signal?.aborted) throw new GitHubPullRequestError('the call was cancelled', 'lost');
    };
    const rewrite = async (
        pull: OpenPullRequest,
        action: PrPublishAction = 'updated'
    ): Promise<PublishedPullRequest> => {
        live();
        const updated = await client.update(repo, pull.number, { title, body }, signal);
        return { number: updated.number, url: updated.url, action };
    };
    live();
    const open = pickOpen(await client.listOpen(repo, branch, signal), target.base);
    if (open) return rewrite(open);
    live();
    const base = target.base ?? (await client.defaultBranch(repo, signal));
    live();
    try {
        const created = await client.create(repo, { title, body, head: branch, base, draft }, signal);
        return { number: created.number, url: created.url, action: 'created' };
    } catch (e) {
        // A cancelled call is not a lost answer: it looks nothing up again.
        if (signal?.aborted) throw e;
        if (
            !(e instanceof GitHubPullRequestError) ||
            (e.kind !== 'lost' && e.kind !== 'unavailable' && e.kind !== 'already_exists')
        )
            throw e;
        live();
        const found = pickOpen(await client.listOpen(repo, branch, signal), base);
        if (!found) throw e;
        // A create whose answer was lost landed: the pull request is the one this call opened.
        return rewrite(found, e.kind === 'already_exists' ? 'updated' : 'created');
    }
}
