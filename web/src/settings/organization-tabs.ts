import { ADMIN_ROLE } from '@factory-ai/core/contract';
import type { Session } from '../api/useSession.js';

/** One tab of the Organization page: its address segment under `/settings/organization` and its label. */
export interface OrganizationTab {
    path: 'members' | 'notifications' | 'variables' | 'audit-log';
    label: string;
}

/**
 * The tabs this session may use, in display order. The roster and the audit log are admin reads of a
 * GitHub board (a member's request is refused, and `AUTH_MODE=none` has no roster at all); notifications
 * and variables show for everyone. ONE answer for the links, the index redirect and the forbidden-tab redirect.
 */
export function organizationTabs(session: Session): OrganizationTab[] {
    const manages = session.mode === 'github' && session.role === ADMIN_ROLE;
    return [
        ...(manages ? [{ path: 'members', label: 'Members' } as const] : []),
        { path: 'notifications', label: 'Notifications' },
        { path: 'variables', label: 'Variables' },
        ...(manages ? [{ path: 'audit-log', label: 'Audit log' } as const] : []),
    ];
}
