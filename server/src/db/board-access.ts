import { ERROR_CODES } from '@factory-ai/core/contract';
import type { GatewayAttempt } from './attempt-of-gateway-token.js';
import { TASK_ROLE_OPEN } from './board-roles.js';

/**
 * What a thread is for, fixed by its root: `coordinator` has no repository and orchestrates other tasks, `task` has one
 * and may start subtasks, `subtask` reads another thread's volume and starts nothing.
 */
export type ThreadRole = 'coordinator' | 'task' | 'subtask' | 'agent';

/** The roles that may call the board. Allowed by name, so a role added later is refused until it is put here. */
const BOARD_ROLES: ReadonlySet<ThreadRole> = new Set(TASK_ROLE_OPEN ? ['coordinator', 'task'] : ['coordinator']);

const REFUSED: Record<ThreadRole | 'review' | 'readOnly', string> = {
    review: 'A review may not call the board',
    readOnly: 'A read-only run may not call the board',
    agent: "A saved agent's task may not call the board",
    subtask: 'A subtask may not call the board',
    task: 'Only a repository-free task may call the board',
    coordinator: 'This task may not call the board',
};

/** Said when an administrator turned delegation off: the refusal names the setting a person can change. */
const DELEGATION_OFF =
    'Task delegation is turned off for this organization. An administrator can allow it under Settings → Organization';

/** A refusal's `code`: `DELEGATION_DISABLED` for the setting, `FORBIDDEN` for the rest. */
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
    attempt: Pick<
        GatewayAttempt,
        'agent' | 'delegation' | 'isReplay' | 'readOnlyRun' | 'review' | 'rootRepo' | 'subtask'
    >
): BoardAccess {
    if (attempt.review) return { ok: false, message: REFUSED.review, code: ERROR_CODES.FORBIDDEN };
    if (attempt.readOnlyRun) return { ok: false, message: REFUSED.readOnly, code: ERROR_CODES.FORBIDDEN };
    const role = threadRoleOf(attempt);
    if (role === 'subtask' || role === 'agent' || !BOARD_ROLES.has(role)) {
        return { ok: false, message: REFUSED[role], code: ERROR_CODES.FORBIDDEN };
    }
    if (!attempt.delegation) return { ok: false, message: DELEGATION_OFF, code: ERROR_CODES.DELEGATION_DISABLED };
    return { ok: true, readOnly: attempt.isReplay, role };
}
