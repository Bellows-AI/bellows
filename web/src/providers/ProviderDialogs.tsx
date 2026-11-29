import type { ProviderConnectionMeta } from '@factory-ai/core/contract';
import type { Session } from '../api/useSession.js';
import type { UseWorkspace, WorkspacePayload } from '../api/useWorkspace.js';
import { AddProviderDialog } from './AddProviderDialog.js';
import { DeactivateConfirm } from './DeactivateConfirm.js';
import { EditProviderDialog } from './EditProviderDialog.js';
import { ExecutorDialog } from './ExecutorDialog.js';
import { type ExecutorRowView, providerGroups } from './provider-groups.js';
import { RemoveProviderDialog } from './RemoveProviderDialog.js';

/** The one dialog open on the page, or none: which it is, and what it is about. */
export type ProviderDialog =
    | { kind: 'add-provider' }
    | { kind: 'edit-provider'; connection: ProviderConnectionMeta }
    | { kind: 'replace-key'; connection: ProviderConnectionMeta }
    | { kind: 'remove-provider'; connection: ProviderConnectionMeta }
    | { kind: 'deactivate-provider'; connection: ProviderConnectionMeta }
    | { kind: 'executor'; connectionId?: string; editing?: ExecutorRowView };

/**
 * Whether a scope already has a default to keep: a (not suspended) executor, or a configured default — a member may have
 * pinned the organization's executor as their own, which leaves their personal scope with none of its own.
 */
function scopeHasDefault(data: WorkspacePayload | null, scope: 'org' | 'personal'): boolean {
    if (data === null) return false;
    const rows = scope === 'org' ? data.orgExecutors : data.executors;
    const configured = scope === 'org' ? data.defaults.orgExecutorId : data.defaults.userExecutorId;
    return configured !== null || rows.some((row) => !row.suspended);
}

/** Every dialog the page opens, each mounted open or closed from the single `dialog` state. */
export function ProviderDialogs({
    dialog,
    data,
    connections,
    session,
    workspace,
    onClose,
    onSaved,
}: {
    dialog: ProviderDialog | null;
    data: WorkspacePayload | null;
    connections: readonly ProviderConnectionMeta[];
    session: Session | null;
    workspace: UseWorkspace;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    const removal = dialog?.kind === 'remove-provider' ? dialog.connection : null;
    const deactivation = dialog?.kind === 'deactivate-provider' ? dialog.connection : null;
    const onRemoved = (message: string) => {
        onSaved(message);
        onClose();
    };
    const executorsOn = (id: string): ExecutorRowView[] =>
        data === null
            ? []
            : (providerGroups(data, connections, 'all').find((group) => group.connection?.id === id)?.executors ?? []);
    const editable = dialog?.kind === 'edit-provider' || dialog?.kind === 'replace-key' ? dialog : null;
    return (
        <>
            <AddProviderDialog
                open={dialog?.kind === 'add-provider'}
                session={session}
                scopeHasExecutor={(scope) => scopeHasDefault(data, scope)}
                onClose={onClose}
                onSaved={onSaved}
            />
            <ExecutorDialog
                open={dialog?.kind === 'executor'}
                connectionId={dialog?.kind === 'executor' ? dialog.connectionId : undefined}
                editing={dialog?.kind === 'executor' ? dialog.editing : undefined}
                connections={connections}
                session={session}
                workspace={workspace}
                onClose={onClose}
                onSaved={onSaved}
            />
            <EditProviderDialog
                connection={editable?.connection ?? null}
                mode={editable?.kind === 'replace-key' ? 'rotate' : 'edit'}
                session={session}
                onClose={onClose}
                onSaved={onSaved}
            />
            <DeactivateConfirm
                connection={deactivation}
                executors={deactivation ? executorsOn(deactivation.id) : []}
                onClose={onClose}
                onDone={onSaved}
            />
            <RemoveProviderDialog
                connection={removal}
                connections={connections}
                executors={removal ? executorsOn(removal.id) : []}
                onClose={onClose}
                onRemoved={onRemoved}
            />
        </>
    );
}
