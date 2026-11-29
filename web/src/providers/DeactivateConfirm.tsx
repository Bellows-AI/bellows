import type { ProviderConnectionMeta, ProviderConnectionScope } from '@factory-ai/core/contract';
import { useState } from 'react';
import { setProviderDeactivation } from '../api/providerConnections.js';
import { connectionsChanged } from '../api/useProviderConnections.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import type { ExecutorRowView } from './provider-groups.js';

/** The sentence that says which executors stop, and what happens to the tasks that name them. */
export function deactivationEffect(executors: readonly ExecutorRowView[], scope: ProviderConnectionScope): string {
    if (executors.length === 0) {
        return 'The key is kept. No executor you can see uses it. New tasks naming an executor on it are refused, queued ones wait, and running ones finish.';
    }
    const them = executors.length === 1 ? 'it' : 'them';
    const hidden =
        scope === 'org' ? ' Executors you cannot see stop too, including any that are someone’s default.' : '';
    return `The key is kept, but ${executors.map((row) => row.name).join(', ')} can’t run until you reactivate it. New tasks naming ${them} are refused, queued ones wait, and running ones finish.${hidden}`;
}

/** Deactivate provider: names the executors that stop, and warns when a default is among them. */
export function DeactivateConfirm({
    connection,
    executors,
    onClose,
    onDone,
}: {
    connection: ProviderConnectionMeta | null;
    /** The executors on this provider, from the page's list. */
    executors: readonly ExecutorRowView[];
    onClose: () => void;
    onDone: (message: string) => void;
}) {
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const close = () => {
        setFailure(null);
        onClose();
    };
    const hasDefault = executors.some((row) => row.mine || row.orgDefault);

    const deactivate = async () => {
        if (!connection) return;
        setBusy(true);
        setFailure(null);
        const result = await setProviderDeactivation(connection.id, true);
        setBusy(false);
        if (!result.ok) {
            setFailure(result.error);
            return;
        }
        connectionsChanged();
        onDone(`Deactivated “${connection.name}”.`);
        close();
    };

    return (
        <ConfirmDialog
            open={connection !== null}
            busy={busy}
            title={connection ? `Deactivate ${connection.name}?` : 'Deactivate this provider?'}
            confirmClassName="chat-remove"
            confirmText={busy ? 'Deactivating…' : 'Deactivate'}
            onClose={close}
            onConfirm={() => void deactivate()}
        >
            <p>{connection ? deactivationEffect(executors, connection.scope) : null}</p>
            {hasDefault ? (
                <p>
                    <b>A default executor is on it:</b> tasks that name no executor are refused until you pick another
                    default.
                </p>
            ) : null}
            {failure ? (
                <p className="status" role="alert">
                    {failure}
                </p>
            ) : null}
        </ConfirmDialog>
    );
}
