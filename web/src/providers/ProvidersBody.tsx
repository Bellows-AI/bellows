import { RadioGroup, Radio } from '@headlessui/react';
import type { ProviderConnectionMeta } from '@factory-ai/core/contract';
import { useState } from 'react';
import type { WorkspacePayload } from '../api/useWorkspace.js';
import { StateNote } from '../components/StateNote.js';
import {
    cantRunDefaultNote,
    NO_DEFAULT_NOTE,
    providerGroups,
    SCOPE_FILTERS,
    unusableDefaultNote,
    type ScopeFilter,
} from './provider-groups.js';
import { type ProviderActions, ProviderCard } from './ProviderCard.js';

/**
 * The page's list once both reads are answered: the warning when no default can run, the All / Organization / Personal
 * filter and one card per provider. The default is the member's whatever the filter shows, so it is read off the
 * unfiltered groups.
 */
export function ProvidersBody({
    data,
    connections,
    admin,
    busy,
    actions,
}: {
    data: WorkspacePayload;
    connections: readonly ProviderConnectionMeta[];
    admin: boolean;
    busy: boolean;
    actions: ProviderActions;
}) {
    const [filter, setFilter] = useState<ScopeFilter>('all');
    const [viewing, setViewing] = useState<string | null>(null);
    const groups = providerGroups(data, connections, filter);
    const everyRow = providerGroups(data, connections, 'all').flatMap((group) => group.executors);
    const unusable = data.defaultExecutor?.unusable;
    const ownState = unusable === 'suspended' || unusable === 'missing' ? unusable : null;
    // The default tasks run on: the member's own, else the organization's. Its provider's state is told here, once.
    const defaultRow = everyRow.find((row) => row.mine) ?? everyRow.find((row) => row.orgDefault);
    const warning = ownState
        ? unusableDefaultNote(data.defaultExecutor?.name ?? '', ownState)
        : defaultRow?.cantRun
          ? cantRunDefaultNote(
                connections.find((connection) => connection.id === defaultRow.providerConnectionId)?.name ??
                    defaultRow.providerName,
                defaultRow.cantRun.reason
            )
          : data.defaultExecutor === null
            ? NO_DEFAULT_NOTE
            : null;
    return (
        <>
            {warning ? <StateNote state="error">{warning}</StateNote> : null}
            <div className="providers-filter">
                <RadioGroup className="tabs" aria-label="Show" value={filter} onChange={setFilter}>
                    {SCOPE_FILTERS.map((option) => (
                        <Radio key={option.value} as="button" type="button" value={option.value}>
                            {option.label}
                        </Radio>
                    ))}
                </RadioGroup>
            </div>
            <div className="provider-list">
                {groups.map((group) => {
                    const id = group.connection?.id ?? null;
                    return (
                        <ProviderCard
                            key={id ?? 'unattached'}
                            group={group}
                            admin={admin}
                            busy={busy}
                            viewing={id !== null && viewing === id}
                            onToggleModels={() => setViewing((current) => (current === id ? null : id))}
                            actions={actions}
                        />
                    );
                })}
            </div>
        </>
    );
}
