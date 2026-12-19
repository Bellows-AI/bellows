import type { AttemptOfGatewayToken } from '../db/attempt-of-gateway-token.js';
import type { AuthStore, Caller } from './store.js';

/** What a task bearer resolves to: the principal, or why not. `pending` is a lease mid-takeover (503), never a refusal. */
export type TaskCallerCheck =
    | { ok: true; caller: Caller }
    | { ok: false; reason: 'unknown' | 'repo-bound' | 'pending' };
export type TaskCallerOf = (token: string) => Promise<TaskCallerCheck>;

/** The scopes a task principal holds: read and write, never more (route-class.ts). */
export const TASK_SCOPES = ['factory:read', 'factory:write'] as const;

/**
 * A repository-free attempt's gwt_ as its execution user in its organization. The attempt lookup already requires the
 * current claim, a running job, no stop request, a live lease and a member execution user; a thread with a repository
 * is refused here so a repo-bound task never drives other tasks.
 */
export function createTaskCallerOf(deps: {
    attemptOf: AttemptOfGatewayToken;
    store: Pick<AuthStore, 'memberCaller'>;
}): TaskCallerOf {
    return async (token) => {
        const attempt = await deps.attemptOf(token);
        if (!attempt.ok) return { ok: false, reason: attempt.pending ? 'pending' : 'unknown' };
        if (attempt.rootRepo !== null) return { ok: false, reason: 'repo-bound' };
        if (attempt.executionUserId === null) return { ok: false, reason: 'unknown' };
        const member = await deps.store.memberCaller(attempt.orgId, attempt.executionUserId);
        if (!member) return { ok: false, reason: 'unknown' };
        return {
            ok: true,
            caller: { ...member, scopes: TASK_SCOPES, task: { jobId: attempt.jobId, rootJobId: attempt.rootJobId } },
        };
    };
}
