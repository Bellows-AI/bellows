import type { ProviderConnectionMeta, ProviderConnectionScope } from '@factory-ai/core';
import type { OrgExecutor, WorkspaceExecutor, WorkspacePayload } from '../api/useWorkspace.js';

/**
 * The providers page's view model, derived from `/api/workspace` and `/api/provider-connections`: the list grouped by
 * provider, the All / Organization / Personal filter, the defaults and who may change what. Pure, so every decision the
 * page makes about a row is testable without a DOM. Names, ids and metadata only — never a key.
 */

export type ScopeFilter = 'all' | ProviderConnectionScope;

export const SCOPE_FILTERS: readonly { value: ScopeFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'org', label: 'Organization' },
    { value: 'personal', label: 'Personal' },
];

export const SCOPE_LABEL: Record<ProviderConnectionScope, string> = { org: 'Organization', personal: 'Personal' };

/** One executor as a row of the page: the poll's metadata, its scope, the default flags and its model. */
export interface ExecutorRowView {
    id: string;
    name: string;
    type: string;
    scope: ProviderConnectionScope;
    suspended: boolean;
    suspendedReason: string | null;
    providerConnectionId: string | null;
    /** The configured model; null when the profile names none (it then runs on the agent's own default). */
    model: string | null;
    mine: boolean;
    orgDefault: boolean;
}

/** A provider card and the executors on it. The unattached group has no connection. */
export interface ProviderGroup {
    connection: ProviderConnectionMeta | null;
    executors: ExecutorRowView[];
}

/** The member's own configured default, the organization's included: the poll's `defaults`, never the resolved fallback. */
export const myDefaultId = (workspace: WorkspacePayload): string | null => workspace.defaults.userExecutorId;

export const orgDefaultId = (workspace: WorkspacePayload): string | null => workspace.defaults.orgExecutorId;

function personalView(row: WorkspaceExecutor, mine: string | null): ExecutorRowView {
    return {
        id: row.id,
        name: row.name,
        type: row.type,
        scope: 'personal',
        suspended: row.suspended,
        suspendedReason: row.suspendedReason ?? null,
        providerConnectionId: row.providerConnectionId ?? null,
        model: row.model ?? null,
        mine: row.id === mine,
        orgDefault: false,
    };
}

function orgView(row: OrgExecutor, mine: string | null, org: string | null): ExecutorRowView {
    return {
        id: row.id,
        name: row.name,
        type: row.type,
        scope: 'org',
        suspended: row.suspended,
        suspendedReason: row.suspendedReason ?? null,
        providerConnectionId: row.providerConnectionId ?? null,
        model: row.model ?? null,
        mine: row.id === mine,
        orgDefault: row.id === org,
    };
}

const inScope = (filter: ScopeFilter, scope: ProviderConnectionScope): boolean => filter === 'all' || filter === scope;

/**
 * Every provider the member may see, each with its executors in the filter. A provider shows when its own scope is in
 * the filter or one of its executors is, so an organization executor on a personal provider is never hidden. Executors
 * whose provider is not in the list — a migration-suspended row with no connection — land in one trailing group.
 */
export function providerGroups(
    workspace: WorkspacePayload,
    connections: readonly ProviderConnectionMeta[],
    filter: ScopeFilter
): ProviderGroup[] {
    const mine = myDefaultId(workspace);
    const org = orgDefaultId(workspace);
    const rows = [
        ...workspace.orgExecutors.map((row) => orgView(row, mine, org)),
        ...workspace.executors.map((row) => personalView(row, mine)),
    ].filter((row) => inScope(filter, row.scope));
    const known = new Set(connections.map((connection) => connection.id));
    const groups: ProviderGroup[] = [];
    for (const connection of connections) {
        const executors = rows.filter((row) => row.providerConnectionId === connection.id);
        if (inScope(filter, connection.scope) || executors.length > 0) groups.push({ connection, executors });
    }
    const unattached = rows.filter((row) => row.providerConnectionId === null || !known.has(row.providerConnectionId));
    if (unattached.length > 0) groups.push({ connection: null, executors: unattached });
    return groups;
}

/** The empty state's condition: two confirmed lists, both empty. An absent list is a read in flight or a failed one. */
export const isEmptySetup = (workspace: WorkspacePayload | null, connections: readonly unknown[] | null): boolean =>
    workspace !== null &&
    connections !== null &&
    connections.length === 0 &&
    workspace.executors.length === 0 &&
    workspace.orgExecutors.length === 0;

/** Whether the member may change a row or provider of this scope: their own, or the organization's as an admin. */
export const canManage = (scope: ProviderConnectionScope, admin: boolean): boolean => scope === 'personal' || admin;

/**
 * The state pills of a provider card. Today none: a provider that cannot run (deactivated, not allowed) is the next
 * slice's, and this is the one place its pills are decided.
 */
export function providerStatePills(_connection: ProviderConnectionMeta): readonly string[] {
    return [];
}

/** What a row without a configured model says: it runs on the agent's own default. */
export const AGENT_DEFAULT_LABEL = 'Agent default';

/** How the endpoint reads on a card: the connection's base URL, else the provider's own endpoint. */
export const endpointLabel = (connection: ProviderConnectionMeta): string => connection.baseUrl ?? 'default endpoint';

/**
 * How removing a provider goes: a plain confirmation when no executor runs on it, a refusal naming them when some do.
 * The one place that decides it — the move-and-remove branch for a provider in use extends it.
 */
export type RemoveBranch = 'confirm' | 'blocked';
export const removeBranchOf = (executors: readonly unknown[]): RemoveBranch =>
    executors.length === 0 ? 'confirm' : 'blocked';

const UNUSABLE_DEFAULT_CAUSE = {
    suspended: 'suspended',
    missing: 'not available',
    provider_deactivated: 'unavailable: its provider is deactivated',
    provider_not_allowed: 'unavailable: its provider is not allowed for this organization',
} as const;
const UNUSABLE_DEFAULT_FIX = {
    suspended: 'you resume it or choose another default',
    missing: 'you choose another default',
    provider_deactivated: 'the provider is reactivated or you choose another default',
    provider_not_allowed: 'you choose another default',
} as const;

/** Why a configured default cannot run, in words: the executor's own state or its provider's, and what fixes it. */
export const unusableDefaultNote = (name: string, unusable: keyof typeof UNUSABLE_DEFAULT_CAUSE): string =>
    `The default executor “${name}” is ${UNUSABLE_DEFAULT_CAUSE[unusable]}: a task that names no executor is refused until ${UNUSABLE_DEFAULT_FIX[unusable]}.`;
