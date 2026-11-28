import type { ProviderConnectionMeta } from '@factory-ai/core';
import type { Session } from '../api/useSession.js';
import type { UseWorkspace, WorkspacePayload } from '../api/useWorkspace.js';
import type { ExecutorRowView } from './provider-groups.js';

/** The one dialog open on the page, or none: which it is, and what it is about. */
export type ProviderDialog =
    | { kind: 'add-provider' }
    | { kind: 'edit-provider'; connection: ProviderConnectionMeta }
    | { kind: 'replace-key'; connection: ProviderConnectionMeta }
    | { kind: 'remove-provider'; connection: ProviderConnectionMeta }
    | { kind: 'executor'; connectionId?: string; editing?: ExecutorRowView };

export function ProviderDialogs(_props: {
    dialog: ProviderDialog | null;
    data: WorkspacePayload | null;
    connections: readonly ProviderConnectionMeta[];
    session: Session | null;
    workspace: UseWorkspace;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    return null;
}
