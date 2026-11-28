import { ORG_SCOPE, type ProviderConnectionMeta, type ProviderConnectionScope } from '@factory-ai/core';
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

/** One executor as a row of the page: the poll's metadata, its scope, the default flags and the model when it is known. */
export interface ExecutorRowView {
    id: string;
    name: string;
    type: string;
    scope: ProviderConnectionScope;
    suspended: boolean;
    suspendedReason: string | null;
    providerConnectionId: string | null;
    /** The configured model; null where the member may not read the configuration, or it names none. */
    model: string | null;
    mine: boolean;
    orgDefault: boolean;
}

/** A provider card and the executors on it. The unattached group has no connection. */
export interface ProviderGroup {
    connection: ProviderConnectionMeta | null;
    executors: ExecutorRowView[];
}

/** The models the page knows, by executor id. An executor missing from it has an unknown model, never an empty one. */
export type ModelsById = ReadonlyMap<string, string | null>;

/** The member's own default as a row of the poll: the resolved default when it is theirs, not the organization's fallback. */
export function myDefaultId(workspace: WorkspacePayload): string | null {
    const resolved = workspace.defaultExecutor;
    if (!resolved) return null;
    if (resolved.scope === ORG_SCOPE) {
        const row = workspace.orgExecutors.find((candidate) => candidate.name === resolved.name);
        // The poll resolves the organization's default for a member with none, so the same row cannot be told apart
        // from a member's own pick of it: it reads as the fallback.
        return row && !row.orgDefault ? row.id : null;
    }
    return workspace.executors.find((candidate) => candidate.name === resolved.name)?.id ?? null;
}

export const orgDefaultId = (workspace: WorkspacePayload): string | null =>
    workspace.orgExecutors.find((row) => row.orgDefault)?.id ?? null;

function personalView(row: WorkspaceExecutor, mine: string | null, models: ModelsById): ExecutorRowView {
    return {
        id: row.id,
        name: row.name,
        type: row.type,
        scope: 'personal',
        suspended: row.suspended,
        suspendedReason: row.suspendedReason ?? null,
        providerConnectionId: row.providerConnectionId ?? null,
        model: models.get(row.id) ?? null,
        mine: row.id === mine,
        orgDefault: false,
    };
}

function orgView(row: OrgExecutor, mine: string | null, models: ModelsById): ExecutorRowView {
    return {
        id: row.id,
        name: row.name,
        type: row.type,
        scope: 'org',
        suspended: row.suspended,
        suspendedReason: row.suspendedReason ?? null,
        providerConnectionId: row.providerConnectionId ?? null,
        model: models.get(row.id) ?? null,
        mine: row.id === mine,
        orgDefault: row.orgDefault === true,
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
    filter: ScopeFilter,
    models: ModelsById
): ProviderGroup[] {
    const mine = myDefaultId(workspace);
    const rows = [
        ...workspace.orgExecutors.map((row) => orgView(row, mine, models)),
        ...workspace.executors.map((row) => personalView(row, mine, models)),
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

/** How the endpoint reads on a card: the connection's base URL, else the provider's own endpoint. */
export const endpointLabel = (connection: ProviderConnectionMeta): string => connection.baseUrl ?? 'default endpoint';

/**
 * How removing a provider goes: a plain confirmation when no executor runs on it, a refusal naming them when some do.
 * The one place that decides it — the move-and-remove branch for a provider in use extends it.
 */
export type RemoveBranch = 'confirm' | 'blocked';
export const removeBranchOf = (executors: readonly unknown[]): RemoveBranch =>
    executors.length === 0 ? 'confirm' : 'blocked';
