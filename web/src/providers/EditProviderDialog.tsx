import { type ProviderConnectionMeta, providerRequiresBaseUrl } from '@factory-ai/core/contract';
import { useState } from 'react';
import { updateProviderConnection } from '../api/providerConnections.js';
import { connectionsChanged } from '../api/useProviderConnections.js';
import type { Session } from '../api/useSession.js';
import { ProviderMark } from '../components/ProviderMark.js';
import { DialogActions, DialogFrame, SaveFailure } from './DialogFrame.js';
import { ReplaceKey, useReplaceKey } from './ReplaceKey.js';
import { PROVIDER_META } from './providers.js';
import { SCOPE_LABEL } from './provider-groups.js';

/** Which view the dialog opens on: the name and endpoint with "Key stored · Replace key", or the key replacement. */
export type EditProviderMode = 'edit' | 'rotate';

/** What an edit sends: only what changed, and never a key. */
function editBody(connection: ProviderConnectionMeta, name: string, endpoint: string) {
    return {
        ...(name !== connection.name ? { name } : {}),
        ...(endpoint !== (connection.baseUrl ?? '') ? { baseUrl: endpoint === '' ? null : endpoint } : {}),
    };
}

/**
 * Edit provider: rename it or change its endpoint, and replace its key on its own (Key stored · Replace key). A
 * connection's provider and scope never change here. The write carries no key unless the key is being replaced, so a
 * rename never resends the stored credential.
 */
export function EditProviderDialog({
    connection,
    mode,
    session,
    onClose,
    onSaved,
}: {
    /** The connection being edited, or null while closed. */
    connection: ProviderConnectionMeta | null;
    mode: EditProviderMode;
    session: Session | null;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    return (
        <DialogFrame
            open={connection !== null}
            title={connection ? (mode === 'rotate' ? 'Replace key' : `Edit ${connection.name}`) : ''}
            onClose={onClose}
        >
            {(ids) =>
                connection ? (
                    <EditProviderForm
                        // Another connection or view is another form: nothing typed carries across.
                        key={`${mode}:${connection.id}`}
                        ids={ids}
                        connection={connection}
                        mode={mode}
                        session={session}
                        onClose={onClose}
                        onSaved={onSaved}
                    />
                ) : null
            }
        </DialogFrame>
    );
}

/** Why Save waits: the key replacement's own reason, or the name and endpoint the edit needs. */
function editReason(input: {
    mode: EditProviderMode;
    replaceReason: string | null;
    connection: ProviderConnectionMeta;
    name: string;
    endpoint: string;
}): string | null {
    const { mode, replaceReason, connection, name, endpoint } = input;
    if (mode === 'rotate') return replaceReason;
    if (name.trim() === '') return 'Give the provider a name.';
    if (providerRequiresBaseUrl(connection.provider) && endpoint.trim() === '') {
        return `Enter the ${connection.provider === 'litellm' ? 'proxy' : 'endpoint'} URL.`;
    }
    return null;
}

/** The edit view's fields: the name, the endpoint where the provider takes one, and "Key stored · Replace key". */
function EditFields({
    ids,
    connection,
    name,
    endpoint,
    onName,
    onEndpoint,
    onReplaceKey,
}: {
    ids: string;
    connection: ProviderConnectionMeta;
    name: string;
    endpoint: string;
    onName: (name: string) => void;
    onEndpoint: (endpoint: string) => void;
    onReplaceKey: () => void;
}) {
    return (
        <>
            <div className="picker-field">
                <label htmlFor={`${ids}-name`}>Name</label>
                <input
                    id={`${ids}-name`}
                    className="field"
                    type="text"
                    value={name}
                    onChange={(event) => onName(event.target.value)}
                />
            </div>
            {connection.provider === 'subscription' ? null : (
                <div className="picker-field">
                    <label htmlFor={`${ids}-endpoint`}>
                        {providerRequiresBaseUrl(connection.provider) ? 'Endpoint URL' : 'Base URL (optional)'}
                    </label>
                    <input
                        id={`${ids}-endpoint`}
                        className="field mono"
                        type="url"
                        value={endpoint}
                        onChange={(event) => onEndpoint(event.target.value)}
                    />
                </div>
            )}
            <div className="picker-field">
                <label htmlFor={`${ids}-key`}>Key</label>
                <div className="model-key">
                    <input
                        id={`${ids}-key`}
                        className="field mono"
                        value={connection.hasKey ? 'Key stored' : 'No key stored'}
                        disabled
                    />
                    <button type="button" onClick={onReplaceKey}>
                        Replace key
                    </button>
                </div>
            </div>
        </>
    );
}

function EditProviderForm({
    ids,
    connection,
    mode: start,
    session,
    onClose,
    onSaved,
}: {
    ids: string;
    connection: ProviderConnectionMeta;
    mode: EditProviderMode;
    session: Session | null;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    const [mode, setMode] = useState(start);
    const [name, setName] = useState(connection.name);
    const [endpoint, setEndpoint] = useState(connection.baseUrl ?? '');
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const replace = useReplaceKey(session, connection);
    const reason = editReason({ mode, replaceReason: replace.reason, connection, name, endpoint });

    const save = async () => {
        if (reason !== null || busy) return;
        setBusy(true);
        setFailure(null);
        const result = await updateProviderConnection(
            connection.id,
            mode === 'rotate' ? { key: replace.key.trim() } : editBody(connection, name.trim(), endpoint.trim())
        );
        setBusy(false);
        if (!result.ok) {
            setFailure(result.error);
            return;
        }
        connectionsChanged();
        const done = mode === 'rotate' ? 'Replaced the key for' : 'Saved changes to';
        onSaved(`${done} “${result.connection.name}”.`);
        onClose();
    };

    return (
        <>
            <p className="muted provider-edit-identity">
                <ProviderMark provider={connection.provider} decorative /> {PROVIDER_META[connection.provider].label} ·{' '}
                {SCOPE_LABEL[connection.scope]}. A provider’s type and scope cannot change; add another provider
                instead.
            </p>
            {mode === 'rotate' ? (
                <ReplaceKey
                    ids={ids}
                    connection={connection}
                    draft={replace}
                    onCancel={start === 'rotate' ? onClose : () => setMode('edit')}
                />
            ) : (
                <EditFields
                    ids={ids}
                    connection={connection}
                    name={name}
                    endpoint={endpoint}
                    onName={setName}
                    onEndpoint={setEndpoint}
                    onReplaceKey={() => setMode('rotate')}
                />
            )}
            <SaveFailure message={failure} />
            <DialogActions
                ids={ids}
                reason={reason}
                busy={busy}
                primary={mode === 'rotate' ? 'Replace key' : 'Save'}
                busyLabel="Saving…"
                onCancel={onClose}
                onPrimary={() => void save()}
            />
        </>
    );
}
