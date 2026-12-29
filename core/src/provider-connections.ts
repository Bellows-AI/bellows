import type { ExecutorType } from './executors.js';
import { type SubscriptionTokenPolicy, subscriptionTokenAllowed } from './deployment-mode.js';
import { type ModelProvider, modelFitsProvider, providerAvailable, providerSupportsAgent } from './model-providers.js';

/**
 * Provider connections (docs/api.md): a model-provider credential as a first-class, named row an
 * executor profile can reference. This file is the shared contract — safe metadata, the per-scope
 * cap and the discovery answer — that the routes, the store and the later slices read.
 */

/** Whose rows a list answers: the organization's (`org`) or the member's own (`personal`). */
export type ProviderConnectionScope = 'org' | 'personal';

/**
 * Safe metadata: never a credential and never a secret reference. The base URL is a plain column
 * (the same rule as the env base URL today), so it travels; the key never does.
 */
export interface ProviderConnectionMeta {
    readonly id: string;
    readonly name: string;
    readonly provider: ModelProvider;
    readonly scope: ProviderConnectionScope;
    /** The plain endpoint the connection reaches, or null when the provider needs none. */
    readonly baseUrl: string | null;
    /** Whether a key is sealed for the connection; the key itself never travels. */
    readonly hasKey: boolean;
    /** Why tasks on this connection cannot start, or null when they can (`providerCantRunReason`). */
    readonly cantRun: CantRun | null;
}

/**
 * Why a provider connection cannot run a task: its owner deactivated it (the key is kept), the deployment refuses
 * the provider for this org (a subscription token in a non-exempt cloud org), or the provider refused its key on
 * evidence (`key_rejected`: a run's auth refusal or a live check, cleared by a replacement or a passing check), or
 * the provider reported its budget used up (`budget_exhausted`, cleared by a replacement or a passing check).
 * Deactivation and the policy are computed; the rejection is the one stored fact.
 */
export type ProviderCantRunReason = 'deactivated' | 'not_allowed' | 'key_rejected' | 'budget_exhausted';

/**
 * The payload shape of a reason: `cantRun: { reason }` on a connection or an executor row, null when it can run. A
 * `key_rejected` connection also carries when the provider refused the key and its message (an executor row does not);
 * so does a `budget_exhausted` one (the provider reported its budget used up, cleared by a replacement or a passing check).
 */
export interface CantRun {
    readonly reason: ProviderCantRunReason;
    readonly rejectedAt?: string;
    readonly message?: string;
}

/** The sentence a refusal or a wait says for each reason. */
export const PROVIDER_CANT_RUN_MESSAGE: Readonly<Record<ProviderCantRunReason, string>> = {
    deactivated: 'The provider connection is deactivated.',
    not_allowed: 'This deployment does not allow this provider for the organization.',
    key_rejected: "The provider refused this connection's key. Replace the key.",
    budget_exhausted:
        "The provider reports this connection's budget is used up. Check the key again once the budget resets, or replace the key.",
};

/**
 * Why a queued task that has never started is held by its executor's provider (docs/jobs.md): carried on the task
 * beside, never inside, the workflow wait fields. `message` is the sentence a header, a status line or the CLI shows.
 */
export interface ProviderHold {
    readonly reason: ProviderCantRunReason;
    readonly message: string;
}

const HOLD_CAUSE: Readonly<Record<ProviderCantRunReason, string>> = {
    deactivated: 'is deactivated',
    not_allowed: 'is not allowed',
    key_rejected: 'refused its key',
    budget_exhausted: 'is out of budget',
};

export const providerHoldOf = (provider: string, reason: ProviderCantRunReason): ProviderHold => ({
    reason,
    message: `Waiting: provider ${provider} ${HOLD_CAUSE[reason]}`,
});

/** The longest provider message a rejection keeps. */
export const KEY_REJECTED_MESSAGE_MAX = 200;
const REDACTED = '[redacted]';
/** A run of text that opens with a known key prefix (`sk-`, `ghp_`, …). */
export const KEY_PREFIXED_RUN = /\b(?:sk|pk|rk|key|tok|gh[pousr]|xox[a-z])[-_][^\s"',;)]{3,}/i;
/** The sentence a refusal falls back to when the provider's own message holds nothing safe to show. */
export const KEY_REJECTED_FALLBACK_MESSAGE = 'The provider refused the key.';

/**
 * A provider's refusal text as the board stores and shows it (docs/workspace.md): one line, capped, with anything that
 * could name a person, an organization or a credential redacted. A provider sometimes echoes part of the key it refused
 * (`sk-…***abc`), so a key-like run, an email and an `org-…` id never survive. Never the key itself.
 */
export function keyRejectedMessageOf(raw: string): string {
    const cleaned = raw
        .replace(/\s+/g, ' ')
        .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, REDACTED)
        .replace(/\b(?:org|proj|user|acct)[-_][\w-]+/gi, REDACTED)
        .replace(new RegExp(KEY_PREFIXED_RUN, 'gi'), REDACTED)
        .replace(/[A-Za-z0-9_-]{24,}/g, REDACTED)
        .trim();
    if (cleaned === '' || cleaned === REDACTED) return KEY_REJECTED_FALLBACK_MESSAGE;
    return cleaned.length > KEY_REJECTED_MESSAGE_MAX ? `${cleaned.slice(0, KEY_REJECTED_MESSAGE_MAX - 1)}…` : cleaned;
}

/** What the cant-run rule reads of a connection. `keyRejectedAt` absent reads as not rejected. */
export interface CantRunSubject {
    readonly deactivatedAt: Date | string | null;
    readonly provider: ModelProvider;
    readonly keyRejectedAt?: Date | string | null;
    readonly budgetExhaustedAt?: Date | string | null;
}

/** The one rule submission, listing and the claim's wait share. Deactivation outranks the policy, the policy a rejection. */
export function providerCantRunReason(
    connection: CantRunSubject,
    policy: SubscriptionTokenPolicy,
    orgId: string
): ProviderCantRunReason | null {
    return cantRunUnder(connection, subscriptionTokenAllowed(policy, orgId));
}

/** `providerCantRunReason` for a caller that already holds the org's `subscriptionTokenAllowed` answer. */
export function cantRunUnder(connection: CantRunSubject, subscriptionAllowed: boolean): ProviderCantRunReason | null {
    if (connection.deactivatedAt !== null) return 'deactivated';
    if (!providerAvailable(connection.provider, subscriptionAllowed)) return 'not_allowed';
    if ((connection.keyRejectedAt ?? null) !== null) return 'key_rejected';
    return (connection.budgetExhaustedAt ?? null) === null ? null : 'budget_exhausted';
}

/** A bound on one scope's list (a ceiling, not a policy), enforced by the store under the write. */
export const MAX_PROVIDER_CONNECTIONS_PER_SCOPE = 20;

/**
 * What model discovery on a stored connection answers: a provider catalog (`listed`, possibly
 * empty), a provider with no catalog to list (`unsupported`, carrying the credit read OpenRouter's
 * verification yields), or a failed check (`failed` — an upstream or credential outcome, never an
 * authoritative empty list; a board-side outage is a thrown 503, not a state).
 */
export type ProviderConnectionModels =
    | { readonly state: 'listed'; readonly models: readonly string[] }
    | {
          readonly state: 'unsupported';
          readonly creditUsd?: number;
          readonly budget?: { readonly limitUsd: number; readonly usedUsd: number };
      }
    | { readonly state: 'failed'; readonly code: string; readonly message: string };

/** Why a selection of a connection by an executor is refused. */
export type ConnectionRefusalReason = 'missing' | 'scope' | 'incompatible' | 'model';

export interface ConnectionSelectionRefusal {
    readonly reason: ConnectionRefusalReason;
    readonly message: string;
}

/** The connection a selection names, as the shared rules read it: provider, scope and the personal owner. */
export interface SelectedConnection {
    readonly provider: ModelProvider;
    readonly scope: ProviderConnectionScope;
    readonly ownerId: string | null;
}

/**
 * The one rule save, preflight and claim share (docs/workspace.md): whether an executor may use a connection. `owner` is the
 * profile's owner — a member's id, or null for an organization profile. An organization profile uses organization
 * connections only; a personal one its owner's own or the organization's; another member's row is not visible at all,
 * so it reads as missing. Visibility alone is not enough: the provider must run the executor's type.
 */
export function connectionSelectionRefusal(input: {
    connection: SelectedConnection | null;
    owner: string | null;
    agentType: ExecutorType;
}): ConnectionSelectionRefusal | null {
    const { connection, owner, agentType } = input;
    if (connection === null || (connection.scope === 'personal' && owner !== null && connection.ownerId !== owner)) {
        return { reason: 'missing', message: 'The provider connection does not exist or is not available to you.' };
    }
    if (connection.scope === 'personal' && owner === null) {
        return {
            reason: 'scope',
            message: 'An organization executor can only use an organization provider connection.',
        };
    }
    if (!providerSupportsAgent(connection.provider, agentType)) {
        return {
            reason: 'incompatible',
            message: `A ${connection.provider} connection cannot run a ${agentType} executor.`,
        };
    }
    return null;
}

/**
 * The model transition rule: a model the board knows belongs to another provider is refused when the connection
 * changes, leaving the member to reselect. Local prefix knowledge only — a discovery failure never invalidates one.
 */
export function connectionModelRefusal(
    provider: ModelProvider,
    agentType: ExecutorType,
    model: unknown
): ConnectionSelectionRefusal | null {
    if (typeof model !== 'string' || model === '' || modelFitsProvider(provider, agentType, model)) return null;
    return {
        reason: 'model',
        message: `The model "${model}" does not belong to a ${provider} connection; choose a model for it.`,
    };
}

/**
 * The safe connection fields an executor row carries beside its `providerConnectionId`: the name, provider and scope
 * the caller may see, so a client can show the choice without a second read. Null when the row selects none — or when
 * the caller cannot see the row it names (never the reason: a hidden connection reads as absent).
 */
export interface ExecutorConnectionFields {
    readonly providerConnectionId: string | null;
    readonly providerConnectionName: string | null;
    readonly providerConnectionProvider: ModelProvider | null;
    readonly providerConnectionScope: ProviderConnectionScope | null;
    /** Why the selected connection cannot run a task; null when it can, or when the caller cannot see it. */
    readonly cantRun: CantRun | null;
}

/** An executor row's connection fields, read from the connections the caller may see. */
export function executorConnectionFields(
    id: string | null,
    visible: ReadonlyMap<string, ProviderConnectionMeta>
): ExecutorConnectionFields {
    const connection = id === null ? undefined : visible.get(id);
    return {
        providerConnectionId: id,
        providerConnectionName: connection?.name ?? null,
        providerConnectionProvider: connection?.provider ?? null,
        providerConnectionScope: connection?.scope ?? null,
        cantRun: connection?.cantRun ?? null,
    };
}
