import type { ProviderConnectionMeta } from '@factory-ai/core/contract';
import { useState } from 'react';
import {
    type ConnectionRemoval,
    moveAndRemoveConnection,
    removeProviderConnection,
} from '../api/providerConnections.js';
import { connectionsChanged } from '../api/useProviderConnections.js';
import { StateNote } from '../components/StateNote.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { SearchSelect } from '../components/SearchSelect.js';
import { executorTypeLabel } from '../workspace/executors.js';
import { DialogFrame, SaveFailure } from './DialogFrame.js';
import {
    AGENT_DEFAULT_LABEL,
    type ExecutorRowView,
    moveTargets,
    removeBranchOf,
    SCOPE_LABEL,
} from './provider-groups.js';
import { PROVIDER_META } from './providers.js';

/** The removal refusal's sentence: who still selects the connection, only as far as the caller may see them. */
export function inUseMessage(connection: string, removal: Extract<ConnectionRemoval, { inUse: true }>): string {
    const names = removal.executors.map(
        (executor) => `${executor.name} (${SCOPE_LABEL[executor.scope].toLowerCase()})`
    );
    const visible = names.length > 0 ? ` by ${names.join(', ')}` : '';
    const hidden = removal.otherReferences
        ? ' Executors you cannot see also use it, so ask the owners to switch them first.'
        : '';
    return `“${connection}” is still used${visible}. Move or remove those executors first.${hidden}`;
}

const targetLabel = (target: ProviderConnectionMeta): string =>
    `${target.name} — ${PROVIDER_META[target.provider].label} (${SCOPE_LABEL[target.scope].toLowerCase()})`;

/** One executor in the removal's list: its agent and model, and which default it is, since a default moves with it. */
function MovingRow({ row }: { row: ExecutorRowView }) {
    const defaults = [row.mine && 'your default', row.orgDefault && 'organization default'].filter(Boolean);
    return (
        <li>
            <span>{row.name}</span>{' '}
            <span className="muted">
                · {executorTypeLabel(row.type)} · <span className="mono">{row.model ?? AGENT_DEFAULT_LABEL}</span>
                {defaults.length > 0 ? ` · ${defaults.join(', ')}` : ''}
            </span>
        </li>
    );
}

/**
 * Remove a provider that executors run on: they move to a compatible, available provider in the same step (the server
 * does both in one transaction). A refused move says why and can be tried again — a 503 means the target's models could
 * not be read, so nothing moved and nothing is reset. With no target, only Cancel.
 */
function MoveAndRemove({
    connection,
    connections,
    executors,
    onClose,
    onRemoved,
}: {
    connection: ProviderConnectionMeta;
    connections: readonly ProviderConnectionMeta[];
    executors: readonly ExecutorRowView[];
    onClose: () => void;
    onRemoved: (message: string) => void;
}) {
    const targets = moveTargets(connection, executors, connections);
    const [chosen, setChosen] = useState(targets[0]?.id ?? '');
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<{ message: string; retry: boolean } | null>(null);
    const target = targets.find((candidate) => candidate.id === chosen) ?? null;

    const move = async () => {
        if (target === null) return;
        setBusy(true);
        setFailure(null);
        const result = await moveAndRemoveConnection(connection.id, target.id);
        setBusy(false);
        if (!result.ok) {
            setFailure({ message: result.error, retry: result.retry });
            return;
        }
        connectionsChanged();
        const count = `${result.moved.length} ${result.moved.length === 1 ? 'executor' : 'executors'}`;
        const hidden = result.otherMoved ? ' Executors you cannot see moved too.' : '';
        onRemoved(`Moved ${count} to “${target.name}” and removed “${connection.name}”.${hidden}`);
    };

    return (
        <>
            <ul className="provider-remove-users">
                {executors.map((row) => (
                    <MovingRow key={row.id} row={row} />
                ))}
            </ul>
            {targets.length > 0 ? (
                <div className="picker-field">
                    <span className="model-label">Move them to</span>
                    <SearchSelect
                        field="Move them to"
                        icon="key"
                        valueLabel={target ? targetLabel(target) : 'Choose a provider'}
                        value={chosen}
                        options={targets.map((candidate) => ({ value: candidate.id, label: targetLabel(candidate) }))}
                        variant="form"
                        onChange={setChosen}
                    />
                    <p className="picker-help">
                        Each executor keeps its name and agent. A model the new provider doesn’t list resets to its
                        first model; review them after.
                    </p>
                </div>
            ) : (
                <StateNote state="error">
                    No other provider can run these executors. Add one, or remove the executors first.
                </StateNote>
            )}
            <SaveFailure message={failure?.message ?? null} />
            <div className="picker-actions action-row">
                <button type="button" onClick={onClose} disabled={busy}>
                    Cancel
                </button>
                {target !== null ? (
                    <button type="button" className="chat-remove" disabled={busy} onClick={() => void move()}>
                        {busy ? 'Moving…' : failure?.retry ? 'Retry' : 'Move and remove'}
                    </button>
                ) : null}
            </div>
        </>
    );
}

/** Remove provider: confirm a provider nothing runs on, or move the executors that run on one before it goes. */
export function RemoveProviderDialog({
    connection,
    connections,
    executors,
    onClose,
    onRemoved,
}: {
    connection: ProviderConnectionMeta | null;
    /** Every provider the member may see: the move's candidate targets. */
    connections: readonly ProviderConnectionMeta[];
    /** The executors on this provider, from the page's list. */
    executors: readonly ExecutorRowView[];
    onClose: () => void;
    onRemoved: (message: string) => void;
}) {
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const close = () => {
        setFailure(null);
        onClose();
    };

    if (connection !== null && removeBranchOf(executors) === 'move') {
        return (
            <DialogFrame
                open
                title={`Remove ${connection.name}?`}
                purpose={`${executors.length} ${executors.length === 1 ? 'executor uses' : 'executors use'} it. Every executor needs a provider, so move them first.`}
                onClose={close}
            >
                {() => (
                    <MoveAndRemove
                        connection={connection}
                        connections={connections}
                        executors={executors}
                        onClose={close}
                        onRemoved={onRemoved}
                    />
                )}
            </DialogFrame>
        );
    }

    const remove = async () => {
        if (!connection) return;
        setBusy(true);
        setFailure(null);
        const result = await removeProviderConnection(connection.id);
        setBusy(false);
        if (result.ok) {
            connectionsChanged();
            onRemoved(`Removed “${connection.name}”.`);
            close();
            return;
        }
        setFailure('inUse' in result ? inUseMessage(connection.name, result) : result.error);
    };

    return (
        <ConfirmDialog
            open={connection !== null}
            busy={busy}
            title="Remove this provider?"
            confirmClassName="chat-remove"
            confirmText={busy ? 'Removing…' : 'Remove provider'}
            onClose={close}
            onConfirm={() => void remove()}
        >
            <p>{connection ? `“${connection.name}” and its stored key are deleted.` : ''}</p>
            {failure ? (
                <p className="status" role="alert">
                    {failure}
                </p>
            ) : null}
        </ConfirmDialog>
    );
}
