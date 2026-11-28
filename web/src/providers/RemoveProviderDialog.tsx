import type { ProviderConnectionMeta } from '@factory-ai/core';
import { useState } from 'react';
import { type ConnectionRemoval, removeProviderConnection } from '../api/providerConnections.js';
import { connectionsChanged } from '../api/useProviderConnections.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import type { ExecutorRowView } from './provider-groups.js';
import { SCOPE_LABEL } from './provider-groups.js';
import { DialogFrame } from './DialogFrame.js';

/**
 * How removing a provider goes: a plain confirmation when no executor runs on it, a refusal naming them when some do.
 * The one place that decides it — the move-and-remove branch for a provider in use extends it.
 */
export type RemoveBranch = 'confirm' | 'blocked';
export const removeBranch = (executors: readonly ExecutorRowView[]): RemoveBranch =>
    executors.length === 0 ? 'confirm' : 'blocked';

/** The removal refusal's sentence: who still selects the connection, only as far as the caller may see them. */
export function inUseMessage(connection: string, removal: Extract<ConnectionRemoval, { inUse: true }>): string {
    const names = removal.executors.map((executor) => `${executor.name} (${SCOPE_LABEL[executor.scope].toLowerCase()})`);
    const visible = names.length > 0 ? ` by ${names.join(', ')}` : '';
    const hidden = removal.otherReferences
        ? ' Executors you cannot see also use it, so ask the owners to switch them first.'
        : '';
    return `“${connection}” is still used${visible}. Move or remove those executors first.${hidden}`;
}

/** Remove provider: confirm a provider nothing runs on, or name the executors that keep one in use. */
export function RemoveProviderDialog({
    connection,
    executors,
    onClose,
    onRemoved,
}: {
    connection: ProviderConnectionMeta | null;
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

    if (connection !== null && removeBranch(executors) === 'blocked') {
        return (
            <DialogFrame
                open
                title={`Remove ${connection.name}?`}
                purpose={`${executors.length} ${executors.length === 1 ? 'executor uses' : 'executors use'} it. Move or remove those executors first.`}
                onClose={close}
            >
                {() => (
                    <>
                        <ul className="provider-remove-users">
                            {executors.map((row) => (
                                <li key={row.id}>{row.name}</li>
                            ))}
                        </ul>
                        <div className="picker-actions">
                            <button type="button" className="primary" onClick={close}>
                                OK
                            </button>
                        </div>
                    </>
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
