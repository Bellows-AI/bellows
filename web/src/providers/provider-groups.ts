import type {
    CantRun,
    ExecutorType,
    ProviderCantRunReason,
    ProviderConnectionMeta,
    ProviderConnectionScope,
} from '@factory-ai/core/contract';
import type { OrgExecutor, WorkspaceExecutor, WorkspacePayload } from '../api/useWorkspace.js';
import { timestamp } from '../format.js';
import { PROVIDER_META, providerAgents } from './providers.js';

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
    /** Why its provider cannot run a task, or null; the poll's own answer. */
    cantRun: CantRun | null;
    /** The provider's name as the poll carries it, for a sentence about it; null when the member cannot see it. */
    providerName: string | null;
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
        cantRun: row.cantRun ?? null,
        providerName: row.providerConnectionName ?? null,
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
        cantRun: row.cantRun ?? null,
        providerName: row.providerConnectionName ?? null,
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

const CANT_RUN_PILL: Record<ProviderCantRunReason, string> = {
    deactivated: 'Deactivated',
    not_allowed: 'Not allowed',
    key_rejected: 'Key rejected',
    budget_exhausted: 'Out of budget',
};

/** The pill an executor row of a provider that cannot run wears. */
export const CANT_RUN_EXECUTOR_PILL = 'Can’t run';

/** The state pills of a provider card: why it cannot run, the one place that is decided. A missing `cantRun` can run. */
export function providerStatePills(connection: ProviderConnectionMeta): readonly string[] {
    return connection.cantRun ? [CANT_RUN_PILL[connection.cantRun.reason]] : [];
}

/** What a card says under a provider that cannot run, before the executors table. */
export function cantRunSentence(connection: ProviderConnectionMeta, reason: ProviderCantRunReason): string {
    if (reason === 'key_rejected') return keyRejectedSentence(connection);
    if (reason === 'budget_exhausted') return budgetExhaustedSentence(connection);
    if (reason === 'not_allowed') return 'Not allowed on this deployment for your organization.';
    return connection.scope === 'org' ? 'Deactivated by an admin. The key is kept.' : 'Deactivated. The key is kept.';
}

/** "<provider> refused this key on <when>: <message>.", the one sentence a rejected key says. */
export function keyRejectedSentence(connection: ProviderConnectionMeta): string {
    const { rejectedAt, message } = connection.cantRun ?? {};
    const label = PROVIDER_META[connection.provider].label;
    const when = rejectedAt ? ` on ${timestamp(rejectedAt)} UTC` : '';
    const why = message ? `: ${message.replace(/[.\s]+$/, '')}` : '';
    return `${label} refused this key${when}${why}.`;
}

/** "<provider> reported this key out of budget on <when>: <message>.", the one sentence a used-up budget says. */
export function budgetExhaustedSentence(connection: ProviderConnectionMeta): string {
    const { rejectedAt, message } = connection.cantRun ?? {};
    const label = PROVIDER_META[connection.provider].label;
    const when = rejectedAt ? ` on ${timestamp(rejectedAt)} UTC` : '';
    const why = message ? `: ${message.replace(/[.\s]+$/, '')}` : '';
    return `${label} reported this key out of budget${when}${why}.`;
}

/** What a rejected key does to its executors, said under its sentence: a running task is handed back, never failed. */
export const KEY_REJECTED_EFFECT =
    'Its executors can’t run: a new task naming one is refused, and a queued one waits until the key is replaced.';

/** What a used-up budget does to its executors, and the way out: a check that passes, or a new key. */
export const BUDGET_EXHAUSTED_EFFECT =
    'Its executors can’t run: a new task naming one is refused, and a queued one waits. Check the key again once the provider’s budget resets: a passing check, or a replaced key, starts it.';

/** What a provider that cannot run does to its executors, said under its sentence. */
export const CANT_RUN_EFFECT =
    'Its executors can’t run: a new task naming one is refused, a queued one waits until the provider is back or its executor moves to another provider, and a running one finishes.';
export const NOT_ALLOWED_FIX = 'Move its executors to an API-key provider.';

/** The one reason-to-words map: every sentence, label and menu reason says a provider is this. */
export const CANT_RUN_WORD: Record<ProviderCantRunReason, string> = {
    deactivated: 'deactivated',
    not_allowed: 'not allowed',
    key_rejected: 'refusing its key',
    budget_exhausted: 'out of budget',
};

/** "provider X is deactivated": the cause a refusal, a disabled action and a default card each say. */
export const cantRunCause = (name: string | null, reason: ProviderCantRunReason): string =>
    `${name === null ? 'its provider' : `provider ${name}`} is ${CANT_RUN_WORD[reason]}`;

/** The amber default card's sentence. */
export const cantRunDefaultNote = (name: string | null, reason: ProviderCantRunReason): string =>
    `Can’t run: ${cantRunCause(name, reason)}. Tasks that name no executor are refused until you fix it or pick another default.`;

/** Whether a provider's own owner (or an admin, for an org row) may deactivate it: not one the deployment refuses. */
export const canDeactivate = (connection: ProviderConnectionMeta, admin: boolean): boolean =>
    canManage(connection.scope, admin) && connection.cantRun?.reason !== 'not_allowed';

/** What a row without a configured model says: it runs on the agent's own default. */
export const AGENT_DEFAULT_LABEL = 'Agent default';

/** How the endpoint reads on a card: the connection's base URL, else the provider's own endpoint. */
export const endpointLabel = (connection: ProviderConnectionMeta): string => connection.baseUrl ?? 'default endpoint';

/**
 * How removing a provider goes: a plain confirmation when no executor runs on it, a move of them to another provider
 * when some do. The one place that decides it.
 */
export type RemoveBranch = 'confirm' | 'move';
export const removeBranchOf = (executors: readonly unknown[]): RemoveBranch =>
    executors.length === 0 ? 'confirm' : 'move';

/**
 * The providers a removed provider's executors may move to: another provider that can run, an organization one when any
 * executor is the organization's, and one that runs every executor's agent. The server judges the same and answers 409.
 */
export function moveTargets(
    source: ProviderConnectionMeta,
    executors: readonly ExecutorRowView[],
    connections: readonly ProviderConnectionMeta[]
): ProviderConnectionMeta[] {
    const needsOrg = executors.some((row) => row.scope === 'org');
    return connections.filter(
        (target) =>
            target.id !== source.id &&
            !target.cantRun &&
            (!needsOrg || target.scope === 'org') &&
            executors.every((row) => providerAgents(target.provider).includes(row.type as ExecutorType))
    );
}

const UNUSABLE_DEFAULT_CAUSE = {
    suspended: 'suspended',
    missing: 'not available',
} as const;
const UNUSABLE_DEFAULT_FIX = {
    suspended: 'you resume it or choose another default',
    missing: 'you choose another default',
} as const;

/** Why a configured default cannot run, in words: the executor's own state or its provider's, and what fixes it. */
export const unusableDefaultNote = (name: string, unusable: keyof typeof UNUSABLE_DEFAULT_CAUSE): string =>
    `The default executor “${name}” is ${UNUSABLE_DEFAULT_CAUSE[unusable]}: a task that names no executor is refused until ${UNUSABLE_DEFAULT_FIX[unusable]}.`;
