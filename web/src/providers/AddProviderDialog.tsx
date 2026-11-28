import { useState } from 'react';
import { createProviderConnection } from '../api/providerConnections.js';
import { connectionsChanged } from '../api/useProviderConnections.js';
import type { Session } from '../api/useSession.js';
import { SetupPart } from '../onboarding/SetupPart.js';
import { DialogActions, DialogFrame, SaveFailure } from './DialogFrame.js';
import { ExecutorCard, executorWait, useExecutorDraft } from './ExecutorCard.js';
import { ProviderConnectionPart, useProviderConnection } from './ProviderConnectionPart.js';
import { useSetupSubmit } from './useSetupSubmit.js';

/**
 * Add provider: the two parts onboarding runs — the connection, then an executor on it — in a dialog, with the
 * executor optional and "Make it the default" beside it. The connection and executor are saved by the one setup
 * command (`useSetupSubmit`); a connection alone is the plain create.
 */
export function AddProviderDialog({
    open,
    session,
    hasDefault,
    onClose,
    onSaved,
}: {
    open: boolean;
    session: Session | null;
    /** Whether the member already resolves to a default executor: the new one then is not made the default unasked. */
    hasDefault: boolean;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    return (
        <DialogFrame
            open={open}
            title="Add provider"
            purpose="The same two parts as onboarding: the connection, then an executor on it."
            onClose={onClose}
        >
            {(ids) => (
                <AddProviderForm
                    ids={ids}
                    session={session}
                    hasDefault={hasDefault}
                    onClose={onClose}
                    onSaved={onSaved}
                />
            )}
        </DialogFrame>
    );
}

function AddProviderForm({
    ids,
    session,
    hasDefault,
    onClose,
    onSaved,
}: {
    ids: string;
    session: Session | null;
    hasDefault: boolean;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    const connection = useProviderConnection(session);
    const executor = useExecutorDraft(connection.provider, connection.check.models);
    const setup = useSetupSubmit();
    const [withExecutor, setWithExecutor] = useState(true);
    const [makeDefault, setMakeDefault] = useState(!hasDefault);
    const [plain, setPlain] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });

    const reason =
        connection.reason ??
        (withExecutor
            ? ((executor.name.trim() === '' ? 'Give the executor a name.' : null) ??
              (executor.model.trim() === '' ? 'Choose a model to continue.' : null))
            : null);
    const busy = setup.busy || plain.busy;

    const save = async () => {
        if (reason !== null || busy) return;
        const name = connection.name.trim();
        if (withExecutor) {
            const saved = await setup.submit({
                scope: connection.scope,
                connection: connection.create(),
                executor: { name: executor.name.trim(), agentType: executor.agent, model: executor.model },
                makeDefault,
            });
            if (!saved) return;
            onSaved(`Added “${name}” and ${executor.name.trim()}${makeDefault ? ', now the default' : ''}.`);
            onClose();
            return;
        }
        const created = connection.create();
        if (created.intent !== 'create') return;
        setPlain({ busy: true, error: null });
        const { intent: _intent, ...fields } = created;
        const result = await createProviderConnection({ scope: connection.scope, ...fields });
        if (!result.ok) {
            setPlain({ busy: false, error: result.error });
            return;
        }
        connectionsChanged();
        onSaved(`Added “${name}”.`);
        onClose();
    };

    return (
        <>
            <SetupPart number={1} title="Provider connection">
                <ProviderConnectionPart draft={connection} orgName={session?.organization.name ?? ''} />
            </SetupPart>
            <SetupPart number={2} title="Executor">
                <label className="settings-toggle">
                    <input
                        type="checkbox"
                        checked={withExecutor}
                        onChange={(event) => setWithExecutor(event.target.checked)}
                    />
                    Also create an executor on it
                </label>
                {withExecutor ? (
                    <>
                        <ExecutorCard
                            draft={executor}
                            scope={connection.scope}
                            wait={executorWait(connection.check.kind)}
                            isDefault={makeDefault}
                        />
                        <label className="settings-toggle">
                            <input
                                type="checkbox"
                                checked={makeDefault}
                                onChange={(event) => setMakeDefault(event.target.checked)}
                            />
                            Make it the default
                        </label>
                    </>
                ) : null}
            </SetupPart>
            <SaveFailure message={setup.error ?? plain.error} />
            <DialogActions
                ids={ids}
                reason={reason}
                busy={busy}
                primary="Create"
                busyLabel="Saving…"
                onCancel={onClose}
                onPrimary={() => void save()}
            />
        </>
    );
}
