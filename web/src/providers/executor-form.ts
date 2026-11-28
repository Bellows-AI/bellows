import {
    DEFAULT_GATE_FIX_ROUNDS,
    type ExecutorScope,
    type ExecutorType,
    ORG_SCOPE,
    type ProviderConnectionMeta,
    type ProviderConnectionScope,
    USER_SCOPE,
} from '@factory-ai/core';
import { createOrgExecutor, type OrgExecutorFull, updateOrgExecutor } from '../api/orgExecutors.js';
import type { UseWorkspace, WorkspaceExecutorFull } from '../api/useWorkspace.js';
import type { SearchRow } from '../components/SearchSelect.js';
import { connectionRefusal } from '../workspace/executor-connections.js';
import { mergeExecutors, validateExecutorName, type ValidExecutor, withModel } from '../workspace/executors.js';
import type { ExecutorDraft } from './ExecutorCard.js';
import { SCOPE_LABEL } from './provider-groups.js';
import type { ProviderCantRunReason } from '@factory-ai/core';
import { PROVIDER_META, providerAgents } from './providers.js';

/**
 * The executor dialog's pure half: why Save waits, which providers the select offers, the row a save writes and the
 * write each scope makes. UX only — the server re-validates, and its own refusals reach the dialog as the save's answer.
 */

/** The executor scope the shared selection rule judges: personal is the `user` scope. */
export const executorScopeOf = (scope: ProviderConnectionScope): ExecutorScope =>
    scope === 'org' ? ORG_SCOPE : USER_SCOPE;

export interface SaveFacts {
    name: string;
    existing: readonly { name: string }[];
    editingName: string | null;
    connection: ProviderConnectionMeta | null;
    scope: ProviderConnectionScope;
    agent: ExecutorType;
    jsonOk: boolean;
    model: string;
}

/** Why Save waits on a provider that cannot run; also the word under it in the select. */
export const CANT_RUN_CHOICE = 'Pick a provider that can run.';

const CANT_RUN_WORD: Record<ProviderCantRunReason, string> = {
    deactivated: 'deactivated',
    not_allowed: 'not allowed',
};

/** Said beside the Provider select when the chosen provider cannot run: why, and that another provider fixes it. */
export const cantRunExplanation = (connection: ProviderConnectionMeta): string | null =>
    connection.cantRun
        ? `${connection.name} is ${connection.cantRun.reason === 'deactivated' ? 'deactivated' : 'not allowed on this deployment'}, so this executor can’t run. Pick another provider to make it runnable again; its queued tasks then start.`
        : null;

/** Why Save waits, in the order the fields read; null once the draft may be saved. */
export function saveReason(facts: SaveFacts): string | null {
    const nameError = validateExecutorName(facts.name, facts.existing, facts.editingName);
    if (nameError) return nameError;
    if (facts.connection === null) return 'Choose a provider.';
    if (facts.scope === 'org' && facts.connection.scope !== 'org') {
        return 'An organization executor needs an organization provider.';
    }
    if (facts.connection.cantRun) return CANT_RUN_CHOICE;
    const refusal = connectionRefusal(facts.connection, executorScopeOf(facts.scope), facts.agent);
    if (refusal) return refusal;
    if (!facts.jsonOk) return 'Fix the JSON in Advanced to save.';
    return facts.model.trim() === '' ? 'Choose a model.' : null;
}

/** The provider select's rows: each connection with its scope, greyed out where this executor's scope may not use it or the provider cannot run. */
export function connectionRows(
    connections: readonly ProviderConnectionMeta[],
    scope: ProviderConnectionScope,
    fallbackAgent: ExecutorType
): SearchRow[] {
    return connections.map((candidate) => {
        const why = connectionRefusal(
            candidate,
            executorScopeOf(scope),
            providerAgents(candidate.provider)[0] ?? fallbackAgent
        );
        const label = `${candidate.name} — ${PROVIDER_META[candidate.provider].label} (${SCOPE_LABEL[candidate.scope].toLowerCase()})`;
        if (candidate.cantRun) {
            return {
                value: candidate.id,
                label: `${label} · ${CANT_RUN_WORD[candidate.cantRun.reason]}`,
                disabled: true,
            };
        }
        return { value: candidate.id, label: why ? `${label} · not for this executor` : label, disabled: why !== null };
    });
}

/**
 * The row a save writes: the card's name and agent, the configuration as edited with the card's model, and — never shown
 * here — the row's own gate repair and runner class, which the whole-entry writes would otherwise reset.
 */
export function validExecutor(input: {
    draft: ExecutorDraft;
    config: Record<string, unknown>;
    row: WorkspaceExecutorFull | OrgExecutorFull | null;
    scope: ProviderConnectionScope;
    connection: ProviderConnectionMeta;
}): ValidExecutor {
    const { draft, config, row, scope, connection } = input;
    return {
        name: draft.name.trim(),
        type: draft.agent,
        config: withModel(config, draft.model),
        gateFixRounds: row?.gateFixRounds ?? DEFAULT_GATE_FIX_ROUNDS,
        runnerClass: scope === 'org' && row && 'runnerClass' in row ? row.runnerClass : null,
        providerConnectionId: connection.id,
    };
}

/** The save's write: the organization's CRUD route for its scope, or the personal whole-list PUT. A failure is its sentence. */
export async function writeExecutor(input: {
    scope: ProviderConnectionScope;
    row: WorkspaceExecutorFull | OrgExecutorFull | null;
    lists: { personal: WorkspaceExecutorFull[] };
    valid: ValidExecutor;
    saveExecutors: UseWorkspace['saveExecutors'];
}): Promise<string | null> {
    const { scope, row, lists, valid, saveExecutors } = input;
    if (scope === 'org') return row ? updateOrgExecutor(row.id, valid) : createOrgExecutor(valid);
    const merged = mergeExecutors(lists.personal, row?.name ?? null, valid);
    return merged.ok ? saveExecutors(merged.value) : merged.error;
}
