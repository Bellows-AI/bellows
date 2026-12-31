import { ERROR_CODES } from '@factory-ai/core/contract';
import type { GatewayAttempt } from './attempt-of-gateway-token.js';

/**
 * What a thread is for, fixed by its root: `coordinator` has no repository and orchestrates other tasks, `task` has one
 * and starts tasks and subtasks in that repository only, `subtask` reads another thread's volume and starts nothing.
 */
export type ThreadRole = 'coordinator' | 'task' | 'subtask' | 'agent';

/** The roles that may call the board. Allowed by name, so a role added later is refused until it is put here. */
const BOARD_ROLES: ReadonlySet<ThreadRole> = new Set(['coordinator', 'task']);

const NOT_ADMITTED = 'This task may not call the board';

const REFUSED: Record<'review' | 'readOnly' | 'agent' | 'subtask', string> = {
    review: 'A review may not call the board',
    readOnly: 'A read-only run may not call the board',
    agent: "A saved agent's task may not call the board",
    subtask: 'A subtask may not call the board',
};

/**
 * Said when an administrator turned delegation off and a task asks to start or steer another task: the
 * refusal names the setting a person can change.
 */
export const DELEGATION_OFF =
    'Task delegation is turned off for this organization. An administrator can allow it under Settings → Organization. Until then you can still start read-only subtasks (start_subtask) and read or stop the tasks you started; do the rest yourself.';

/** A refusal's `code`; the delegation setting is judged at the calls it covers, not here (`DELEGATION_OFF`). */
export type BoardAccess =
    | { ok: true; readOnly: boolean; role: 'coordinator' | 'task' }
    | { ok: false; message: string; code: string };

/** A subtask's and an agent's thread is that whether or not it has a repository. */
export function threadRoleOf(attempt: Pick<GatewayAttempt, 'agent' | 'rootRepo' | 'subtask'>): ThreadRole {
    if (attempt.subtask) return 'subtask';
    if (attempt.agent) return 'agent';
    return attempt.rootRepo === null ? 'coordinator' : 'task';
}

/**
 * Whether a live attempt may call the board, and whether only to read: the one rule of the gateway's bellows route
 * and of the board's MCP gate. A review and a read-only run never may, on any thread; a replay reads and changes nothing.
 */
export function boardAccessOf(
    attempt: Pick<GatewayAttempt, 'agent' | 'isReplay' | 'readOnlyRun' | 'review' | 'rootRepo' | 'subtask'>
): BoardAccess {
    if (attempt.review) return { ok: false, message: REFUSED.review, code: ERROR_CODES.FORBIDDEN };
    if (attempt.readOnlyRun) return { ok: false, message: REFUSED.readOnly, code: ERROR_CODES.FORBIDDEN };
    const role = threadRoleOf(attempt);
    if (role === 'subtask' || role === 'agent') {
        return { ok: false, message: REFUSED[role], code: ERROR_CODES.FORBIDDEN };
    }
    if (!BOARD_ROLES.has(role)) return { ok: false, message: NOT_ADMITTED, code: ERROR_CODES.FORBIDDEN };
    return { ok: true, readOnly: attempt.isReplay, role };
}
