import type { GatewayAttempt } from './attempt-of-gateway-token.js';

/** What a thread is for, fixed by its root: `coordinator` has no repository and orchestrates other tasks. */
type ThreadRole = 'coordinator' | 'task' | 'agent';

/** The roles that may call the board. Allowed by name, so a role added later is refused until it is put here. */
const BOARD_ROLES: ReadonlySet<ThreadRole> = new Set(['coordinator']);

const REFUSED: Record<ThreadRole | 'review' | 'readOnly', string> = {
    review: 'A review may not call the board',
    readOnly: 'A read-only run may not call the board',
    agent: "A saved agent's task may not call the board",
    task: 'Only a repository-free task may call the board',
    coordinator: 'This task may not call the board',
};

export type BoardAccess = { ok: true; readOnly: boolean } | { ok: false; message: string };

/** An agent's thread is an agent's whether or not it has a repository. */
function threadRoleOf(attempt: Pick<GatewayAttempt, 'agent' | 'rootRepo'>): ThreadRole {
    if (attempt.agent) return 'agent';
    return attempt.rootRepo === null ? 'coordinator' : 'task';
}

/**
 * Whether a live attempt may call the board, and whether only to read: the one rule of the gateway's bellows route
 * and of the board's MCP gate. A review and a read-only run never may, on any thread; a replay reads and changes nothing.
 */
export function boardAccessOf(
    attempt: Pick<GatewayAttempt, 'agent' | 'isReplay' | 'readOnlyRun' | 'review' | 'rootRepo'>
): BoardAccess {
    if (attempt.review) return { ok: false, message: REFUSED.review };
    if (attempt.readOnlyRun) return { ok: false, message: REFUSED.readOnly };
    const role = threadRoleOf(attempt);
    if (!BOARD_ROLES.has(role)) return { ok: false, message: REFUSED[role] };
    return { ok: true, readOnly: attempt.isReplay };
}
