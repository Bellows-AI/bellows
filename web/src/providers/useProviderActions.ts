import { useState } from 'react';
import { clearOrgDefaultExecutor, setOrgDefaultExecutor, suspendOrgExecutor } from '../api/orgExecutors.js';
import { setProviderDeactivation } from '../api/providerConnections.js';
import { connectionsChanged } from '../api/useProviderConnections.js';
import type { UseWorkspace, WorkspacePayload } from '../api/useWorkspace.js';
import type { ConfirmRequest } from '../components/org-executor-confirm.js';
import { useOrgRowConfirm } from '../panels/useOrgRowConfirm.js';
import type { ProviderDialog } from './ProviderDialogs.js';
import type { ProviderActions } from './ProviderCard.js';

/**
 * What the providers page does for its cards: each write with its one sentence and the page's one error line, the
 * dialogs it opens, and the removal flows an executor's Remove picks between. The cards only ask (`ProviderActions`).
 */
export function useProviderActions(input: {
    workspace: UseWorkspace;
    data: WorkspacePayload | null;
    openDialog: (dialog: ProviderDialog) => void;
}) {
    const { workspace, data, openDialog } = input;
    const [removing, setRemoving] = useState<ConfirmRequest | null>(null);
    const [refusedDefault, setRefusedDefault] = useState<string | null>(null);
    const [status, setStatus] = useState('');
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const orgRows = useOrgRowConfirm({
        executors: data?.orgExecutors ?? [],
        onError: setProblem,
        onRefresh: workspace.refresh,
    });

    /** One write: the sentence it succeeded with, or the page's one error line. */
    const run = async (write: () => Promise<string | null>, done: string) => {
        setProblem(null);
        setStatus('');
        setBusy(true);
        const message = await write();
        setBusy(false);
        if (message) setProblem(message);
        else setStatus(done);
    };

    /** An org write's answer, re-reading the workspace when it landed: the poll does not re-arm itself. */
    const refreshed = (message: string | null): string | null => {
        if (!message) workspace.refresh();
        return message;
    };

    const actions: ProviderActions = {
        onEditProvider: (connection) => openDialog({ kind: 'edit-provider', connection }),
        onReplaceKey: (connection) => openDialog({ kind: 'replace-key', connection }),
        onRemoveProvider: (connection) => openDialog({ kind: 'remove-provider', connection }),
        onDeactivate: (connection) => openDialog({ kind: 'deactivate-provider', connection }),
        onReactivate: (connection) =>
            void run(async () => {
                const result = await setProviderDeactivation(connection.id, false);
                if (!result.ok) return result.error;
                connectionsChanged();
                workspace.refresh();
                return null;
            }, `Reactivated “${connection.name}”. Its executors can run again.`),
        onAddExecutor: (connection) => openDialog({ kind: 'executor', connectionId: connection.id }),
        onEditExecutor: (row) => openDialog({ kind: 'executor', editing: row }),
        onMakeMine: (row) => void run(() => workspace.setDefaultExecutor(row.id), `${row.name} is now your default.`),
        onMakeOrgDefault: (row) =>
            void run(
                () => setOrgDefaultExecutor(row.id).then(refreshed),
                `${row.name} is now the organization default.`
            ),
        onClearMine: () => void run(() => workspace.clearDefaultExecutor(), 'You now run on the organization default.'),
        onClearOrgDefault: () =>
            void run(() => clearOrgDefaultExecutor().then(refreshed), 'The organization has no default executor now.'),
        onSuspend: (row, suspended) =>
            void run(
                () =>
                    row.scope === 'org'
                        ? suspendOrgExecutor(row.id, suspended).then(refreshed)
                        : workspace.suspendExecutor(row.id, suspended),
                `${row.name} ${suspended ? 'suspended' : 'resumed'}.`
            ),
        onRemoveExecutor: (row) => {
            setProblem(null);
            if (row.mine || row.orgDefault) setRefusedDefault(row.name);
            else if (row.scope === 'org') orgRows.ask({ action: 'delete', name: row.name });
            else setRemoving({ action: 'remove', name: row.name });
        },
    };

    return {
        actions,
        orgDialog: orgRows.dialog,
        run,
        busy,
        status,
        setStatus,
        problem,
        setProblem,
        removing,
        closeRemoving: () => setRemoving(null),
        refusedDefault,
        closeRefusedDefault: () => setRefusedDefault(null),
    };
}
