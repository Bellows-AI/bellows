import type { ProviderConnectionScope } from '@factory-ai/core/contract';
import { useState } from 'react';
import { createProviderConnection } from '../api/providerConnections.js';
import { connectionsChanged } from '../api/useProviderConnections.js';
import type { Session } from '../api/useSession.js';
import { DialogFrame } from './DialogFrame.js';
import { type ExecutorDraft, ExecutorCard, executorWait, useExecutorDraft } from './ExecutorCard.js';
import { useProviderConnection } from './ProviderConnectionPart.js';
import { ProviderWizard } from './ProviderWizard.js';
import { useSetupSubmit } from './useSetupSubmit.js';

/** Whether a scope already has an executor that can be its default. */
export type ScopeHasExecutor = (scope: ProviderConnectionScope) => boolean;

/** The box's label: whose default it makes, and that it must, because that scope has none yet. */
export function defaultLabel(scope: ProviderConnectionScope, first: boolean): string {
    const label = scope === 'org' ? 'Make it the organization default' : 'Make it my default';
    if (!first) return label;
    return `${label} (${scope === 'org' ? 'the organization has' : 'you have'} none yet)`;
}

/**
 * Add provider: the shared three-step `ProviderWizard` — Provider, Connection, then an optional
 * executor on it — in a dialog, with the executor's default box beside it ("Make it my default" /
 * "Make it the organization default", forced on, with "(you have none yet)" / "(the organization has
 * none yet)", while that scope has no executor and no configured default). The connection and
 * executor are saved by the one setup command (`useSetupSubmit`); a connection alone is the plain create.
 */
export function AddProviderDialog({
    open,
    session,
    scopeHasExecutor,
    onClose,
    onSaved,
}: {
    open: boolean;
    session: Session | null;
    /** Whether the scope the connection is created in already has a (not suspended) executor: the first one is the default. */
    scopeHasExecutor: ScopeHasExecutor;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    return (
        <DialogFrame
            open={open}
            title="Add provider"
            purpose="The connection, then an executor on it."
            onClose={onClose}
        >
            {() => (
                <AddProviderForm
                    session={session}
                    scopeHasExecutor={scopeHasExecutor}
                    onClose={onClose}
                    onSaved={onSaved}
                />
            )}
        </DialogFrame>
    );
}

/** Why the executor step's primary waits: the executor's name, then its model. Null with an executor, or once named. */
function executorWaitReason(withExecutor: boolean, executor: ExecutorDraft): string | null {
    if (!withExecutor) return null;
    return (
        (executor.name.trim() === '' ? 'Give the executor a name.' : null) ??
        (executor.model.trim() === '' ? 'Choose a model to continue.' : null)
    );
}

function AddProviderForm({
    session,
    scopeHasExecutor,
    onClose,
    onSaved,
}: {
    session: Session | null;
    scopeHasExecutor: ScopeHasExecutor;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    const connection = useProviderConnection(session);
    const executor = useExecutorDraft(connection.provider, connection.check.models);
    const setup = useSetupSubmit();
    const [withExecutor, setWithExecutor] = useState(true);
    const [wantDefault, setWantDefault] = useState(false);
    // The first executor of the chosen scope is its default, whatever the box said; it follows the scope radio.
    const first = !scopeHasExecutor(connection.scope);
    const makeDefault = first || wantDefault;
    const [plain, setPlain] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });

    const reason = connection.reason ?? executorWaitReason(withExecutor, executor);
    const executorReason = executorWaitReason(withExecutor, executor);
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
        <ProviderWizard
            showSteps
            connection={connection}
            orgName={session?.organization.name ?? ''}
            executorTitle="Executor"
            executor={
                <>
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
                                    disabled={first}
                                    onChange={(event) => setWantDefault(event.target.checked)}
                                />
                                {defaultLabel(connection.scope, first)}
                            </label>
                        </>
                    ) : null}
                </>
            }
            leading={
                <button type="button" onClick={onClose} disabled={busy}>
                    Cancel
                </button>
            }
            firstBack={null}
            error={setup.error ?? plain.error}
            finish={{
                primary: withExecutor ? 'Create' : 'Create connection',
                reason: executorReason,
                busy,
                busyLabel: 'Saving…',
                onFinish: () => void save(),
            }}
        />
    );
}
