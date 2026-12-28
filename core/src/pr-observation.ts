/**
 * What the PR follower and the board's GitHub reads share: the facts a PR read returns, why a read
 * failed, and when to look again. No I/O — the board reads the provider outside any lock and commits
 * the answer only if the thread is still bound to what was read.
 */

/** Backoff before the next look after a failed read: doubles from the base, capped. */
const READ_BACKOFF_BASE_MS = 60_000;
const READ_BACKOFF_MAX_MS = 900_000;
const readBackoffMs = (n: number): number =>
    Math.min(READ_BACKOFF_BASE_MS * 2 ** Math.max(0, n - 1), READ_BACKOFF_MAX_MS);

export const PR_OPEN = 'open';
export const PR_CLOSED = 'closed';

/** A check's state; `unknown` is "the board cannot say", never a pass. */
export const CHECKS_PENDING = 'pending';
export const CHECKS_FAILING = 'failing';
export const CHECKS_PASSING = 'passing';
export const CHECKS_UNKNOWN = 'unknown';
export type ChecksState =
    | typeof CHECKS_PENDING
    | typeof CHECKS_FAILING
    | typeof CHECKS_PASSING
    | typeof CHECKS_UNKNOWN;

/** Why a read produced no facts. */
export const READ_NOT_FOUND = 'not_found';
export const READ_FORBIDDEN = 'forbidden';
export const READ_RATE_LIMITED = 'rate_limited';
export const READ_TRANSPORT = 'transport';
export const READ_BINDING = 'binding';
export type ReadErrorKind =
    | typeof READ_NOT_FOUND
    | typeof READ_FORBIDDEN
    | typeof READ_RATE_LIMITED
    | typeof READ_TRANSPORT
    | typeof READ_BINDING;

/** The refresh cadence of a followed PR. */
export const OBSERVE_INTERVAL_MS = READ_BACKOFF_BASE_MS;

export interface CheckItem {
    name: string;
    state: ChecksState;
    url: string | null;
    detail: string | null;
}

/** The provider's answer, normalized by the client: facts only, no judgement. */
export interface PrFacts {
    /** The repository the PR belongs to (the base repository), `owner/name`. */
    repo: string;
    number: number;
    url: string;
    state: typeof PR_OPEN | typeof PR_CLOSED;
    merged: boolean;
    mergedAt: string | null;
    mergeCommitSha: string | null;
    /** When GitHub last stamped activity on the PR (push, review, comment); null when it sent none. */
    updatedAt: string | null;
    baseBranch: string;
    headSha: string;
    /** The target branch's tip, or null when it could not be read. */
    targetSha: string | null;
    /** `true` clean, `false` conflicting, null while GitHub computes it. */
    mergeable: boolean | null;
    /** Required status contexts; null when protection could not be read, empty when none are required. */
    requiredContexts: readonly string[] | null;
    /** Approving reviews the target requires; null when unreadable. */
    requiredApprovals: number | null;
    approvals: number | null;
    checks: readonly CheckItem[];
}

/**
 * Milliseconds until the next look after a failed read: exponential backoff from the base to the
 * cap, and never sooner than the provider's Retry-After asks.
 */
export const nextReadDelayMs = (failures: number, retryAfterMs: number | null): number =>
    Math.max(readBackoffMs(failures), retryAfterMs ?? 0);

/** Whether `a` and `b` name one repository: GitHub owner/name is case-insensitive. */
export const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
