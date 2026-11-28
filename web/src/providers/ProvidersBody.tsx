import { RadioGroup, Radio } from '@headlessui/react';
import type { ProviderConnectionMeta } from '@factory-ai/core';
import { useState } from 'react';
import type { WorkspacePayload } from '../api/useWorkspace.js';
import { StateNote } from '../components/StateNote.js';
import { DefaultsStrip } from './DefaultsStrip.js';
import {
    type ExecutorRowView,
    type ModelsById,
    myDefaultId,
    orgDefaultId,
    providerGroups,
    SCOPE_FILTERS,
    type ScopeFilter,
} from './provider-groups.js';
import { type ProviderActions, ProviderCard } from './ProviderCard.js';

/**
 * The page's list once both reads are answered: the unusable-default note, the defaults strip, the All / Organization /
 * Personal filter and one card per provider. The defaults are the member's whatever the filter shows, so they are read
 * off the unfiltered groups.
 */
export function ProvidersBody({
    data,
    connections,
    models,
    admin,
    busy,
    actions,
    onClearMine,
}: {
    data: WorkspacePayload;
    connections: readonly ProviderConnectionMeta[];
    models: ModelsById;
    admin: boolean;
    busy: boolean;
    actions: ProviderActions;
    onClearMine: () => void;
}) {
    const [filter, setFilter] = useState<ScopeFilter>('all');
    const [viewing, setViewing] = useState<string | null>(null);
    const groups = providerGroups(data, connections, filter, models);
    const everyRow = providerGroups(data, connections, 'all', models).flatMap((group) => group.executors);
    const defaultRow = (id: string | null): ExecutorRowView | null => everyRow.find((row) => row.id === id) ?? null;
    const unusable = data.defaultExecutor?.unusable;
    return (
        <>
            {unusable ? (
                <StateNote state="error">
                    The default executor “{data.defaultExecutor?.name}” is{' '}
                    {unusable === 'suspended' ? 'suspended' : 'not available'}: a task that names no executor is refused
                    until you resume it or choose another default.
                </StateNote>
            ) : null}
            <DefaultsStrip
                mine={defaultRow(myDefaultId(data))}
                org={defaultRow(orgDefaultId(data))}
                connections={connections}
                admin={admin}
                busy={busy}
                onClearMine={onClearMine}
            />
            <div className="providers-filter">
                <RadioGroup className="tabs" aria-label="Show" value={filter} onChange={setFilter}>
                    {SCOPE_FILTERS.map((option) => (
                        <Radio key={option.value} as="button" type="button" value={option.value}>
                            {option.label}
                        </Radio>
                    ))}
                </RadioGroup>
                <span className="muted">
                    {admin
                        ? 'You manage organization providers and executors.'
                        : 'Organization providers and executors are managed by your admins.'}
                </span>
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
