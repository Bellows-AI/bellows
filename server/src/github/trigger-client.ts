import {
    ADMIN_ROLE,
    AGENT_TRIGGER_PERMISSIONS,
    CONTENT_TYPE_HEADER,
    JSON_CONTENT_TYPE,
} from '@factory-ai/core/contract';
import { READ_NOT_FOUND, READ_RATE_LIMITED } from '@factory-ai/core/batch';
import { classifyReadFailure } from './pr-read.js';

/**
 * The three GitHub calls of the comment trigger (docs/agent-triggers.md), through the org's installation token.
 * A read answers `known`, `absent` (a confirmed 404) or `unconfirmed`: an unfinished answer is never a verdict.
 */

export type Unconfirmed = { kind: 'unconfirmed'; reason: string; retryAfterMs: number | null };
export type PermissionRead = { kind: 'known'; permission: string } | { kind: 'absent' } | Unconfirmed;
export type PullRead = { kind: 'known'; head: string; base: string } | { kind: 'absent' } | Unconfirmed;

export interface CommentTriggerGitHub {
    /** The commenter's repository permission: a label of `AGENT_TRIGGER_PERMISSIONS` or `none`. */
    permissionOf(repo: string, login: string, signal?: AbortSignal): Promise<PermissionRead>;
    /** A pull request's head and base branch names. */
    pullOf(repo: string, number: number, signal?: AbortSignal): Promise<PullRead>;
    /** An `eyes` reaction on a comment; false on any failure. */
    acknowledge(repo: string, commentId: number, signal?: AbortSignal): Promise<boolean>;
}

const REQUEST_TIMEOUT_MS = 20_000;
const DETAIL_LIMIT = 200;
const HTTP_SERVER_ERROR = 500;
/** The labels of the legacy `permission` field (`lint/no-shared-literals.grit` keeps the admin spelling in core). */
const LEGACY: readonly string[] = [ADMIN_ROLE, 'write', 'read', 'none'];

const unconfirmed = (reason: string, retryAfterMs: number | null = null): Unconfirmed => ({
    kind: 'unconfirmed',
    reason,
    retryAfterMs,
});

type Outcome = { ok: unknown } | { absent: true } | { unconfirmed: Unconfirmed };

/** A non-2xx answer: a 404 is the only confirmed one, everything else is unconfirmed with its reason. */
async function failureOf(path: string, response: Response, nowMs: number): Promise<Outcome> {
    const detail = await response.text().then(
        (t) => t.slice(0, DETAIL_LIMIT),
        () => ''
    );
    const failure = classifyReadFailure(path, { status: response.status, headers: response.headers, detail }, nowMs);
    if (failure.kind === READ_NOT_FOUND) return { absent: true };
    const reason = failure.kind === READ_RATE_LIMITED ? 'rate-limited' : reasonOf(response.status, failure.kind);
    return { unconfirmed: unconfirmed(reason, failure.retryAfterMs) };
}

const reasonOf = (status: number, kind: string): string => (status >= HTTP_SERVER_ERROR ? 'upstream-error' : kind);

export function createCommentTriggerClient({
    apiUrl,
    tokens,
    fetchFn = fetch,
    now = Date.now,
}: {
    apiUrl: string;
    tokens: { get(): Promise<string> };
    fetchFn?: typeof fetch;
    now?: () => number;
}): CommentTriggerGitHub {
    /** One request: the installation token, then the fetch; a throw of either is an unfinished read. */
    async function send(
        method: string,
        path: string,
        signal: AbortSignal | undefined,
        body: unknown
    ): Promise<Response | { unconfirmed: Unconfirmed }> {
        let token: string;
        try {
            token = await tokens.get();
        } catch {
            return { unconfirmed: unconfirmed('credential-unavailable') };
        }
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        try {
            return await fetchFn(`${apiUrl}${path}`, {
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
            return { unconfirmed: unconfirmed(signal?.aborted ? 'aborted' : 'transport') };
        }
    }

    /** The parsed body, `absent` for a 404, or `unconfirmed` for everything else that is not a 2xx body. */
    async function call(
        method: string,
        path: string,
        signal: AbortSignal | undefined,
        body?: unknown
    ): Promise<Outcome> {
        const response = await send(method, path, signal, body);
        if (!(response instanceof Response)) return response;
        if (!response.ok) return failureOf(path, response, now());
        try {
            return { ok: await response.json() };
        } catch {
            return { unconfirmed: unconfirmed('malformed') };
        }
    }

    return {
        async permissionOf(repo, login, signal) {
            const r = await call('GET', `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, signal);
            if ('absent' in r) return { kind: 'absent' };
            if ('unconfirmed' in r) return r.unconfirmed;
            const body = (r.ok ?? {}) as { permission?: unknown; role_name?: unknown };
            const role = typeof body.role_name === 'string' ? body.role_name.toLowerCase() : null;
            if (role !== null && (AGENT_TRIGGER_PERMISSIONS as readonly string[]).includes(role)) {
                return { kind: 'known', permission: role };
            }
            if (typeof body.permission === 'string' && LEGACY.includes(body.permission)) {
                return { kind: 'known', permission: body.permission };
            }
            return unconfirmed('malformed');
        },

        async pullOf(repo, number, signal) {
            const r = await call('GET', `/repos/${repo}/pulls/${number}`, signal);
            if ('absent' in r) return { kind: 'absent' };
            if ('unconfirmed' in r) return r.unconfirmed;
            const body = (r.ok ?? {}) as { head?: { ref?: unknown }; base?: { ref?: unknown } };
            const head = body.head?.ref;
            const base = body.base?.ref;
            if (typeof head !== 'string' || head === '' || typeof base !== 'string' || base === '') {
                return unconfirmed('malformed');
            }
            return { kind: 'known', head, base };
        },

        async acknowledge(repo, commentId, signal) {
            const r = await call('POST', `/repos/${repo}/issues/comments/${commentId}/reactions`, signal, {
                content: 'eyes',
            });
            return 'ok' in r;
        },
    };
}
