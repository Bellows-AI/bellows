import { canConnect, integrationProvider, LISTED_PROVIDERS } from '@factory-ai/core/integrations';
import { Link } from 'react-router-dom';
import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { useState } from 'react';
import {
    type ConnectionView,
    createOrgConnection,
    deleteConnection,
    type OrgConnectionInput,
    rotateOrgConnection,
} from '../api/connections.js';
import { useConnections } from '../api/useConnections.js';
import { ConnectionDisconnectDialog } from '../components/ConnectionDisconnectDialog.js';
import { IntegrationNoticeBanner } from '../components/IntegrationNoticeBanner.js';
import {
    ADD_ORG_JIRA_LABEL,
    OrgJiraConnectionDialog,
    type OrgJiraDialogMode,
} from '../components/OrgJiraConnectionDialog.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProviderMark } from '../components/ProviderMark.js';
import { StateNote } from '../components/StateNote.js';
import { commitDate } from '../format.js';
import { connectionState, type ConnectionState } from '../settings/integration-providers.js';
import { useIntegrationNotice } from '../settings/useIntegrationNotice.js';
import { useSettingsPage } from './SettingsLayout.js';

/**
 * What a state is called, and the pill it wears: Connected is the ok lamp, Needs reconnect asks for the member,
 * Needs attention asks an admin to replace the organization's token.
 */
export const STATE_PILL: Record<ConnectionState, { text: string; className: string }> = {
    connected: { text: 'Connected', className: 'pill pill-ok' },
    'needs-reconnect': { text: 'Needs reconnect', className: 'pill pill-accent' },
    'needs-attention': { text: 'Needs attention', className: 'pill pill-accent' },
    disconnected: { text: 'Disconnected', className: 'pill' },
};

/** `/settings/integrations/<provider>/<connection id>`: the one address of a connection's page. */
export const integrationPath = (provider: string, connectionId: string): string =>
    `/settings/integrations/${encodeURIComponent(provider)}/${encodeURIComponent(connectionId)}`;

const BROWSE_PATH = '/settings/integrations/available';
const PREVIEW_LIMIT = 4;

/** Who added an organization connection and when; only when, once the board no longer knows who. */
const addedLine = (connection: ConnectionView): string => {
    const who = connection.createdBy === null ? null : (connection.createdBy.name ?? connection.createdBy.login);
    const on = commitDate(connection.createdAt);
    return who === null ? `Added on ${on}` : `Added by ${who} on ${on}`;
};

/** The sentence under a connection whose token Jira rejected: who has to act. */
const rejectedLine = (admin: boolean): string =>
    admin
        ? 'Jira rejected the token. Replace it to resume tasks.'
        : 'Jira rejected the token. An admin has to replace it.';

/** What the organization section's buttons do; the page owns the dialogs. */
interface OrgActions {
    onAdd: () => void;
    onRotate: (connection: ConnectionView) => void;
    onRemove: (connection: ConnectionView) => void;
}

/** One organization connection: no link, since its page's OAuth actions do not apply to a service account. */
function OrgConnectionRow({
    connection,
    admin,
    actions,
}: {
    connection: ConnectionView;
    admin: boolean;
    actions: OrgActions;
}) {
    const label = integrationProvider(connection.provider)?.label ?? connection.provider;
    const state = connectionState(connection);
    const pill = STATE_PILL[state];
    return (
        <li className="integration-card" aria-label={`${label} ${connection.site}`}>
            <ProviderMark provider={connection.provider} />
            <span className="integration-card-text">
                <span className="integration-card-title">{label}</span>
                <span className="integration-card-site">{connection.site}</span>
                <span className="integration-card-account">{connection.account}</span>
                <span className="integration-card-account">{addedLine(connection)}</span>
                {state === 'needs-attention' ? (
                    <span className="integration-card-account">{rejectedLine(admin)}</span>
                ) : null}
            </span>
            <span className={pill.className}>{pill.text}</span>
            {admin ? (
                <span className="action-row">
                    <button
                        type="button"
                        aria-label={`Replace token for ${connection.site}`}
                        onClick={() => actions.onRotate(connection)}
                    >
                        Replace token
                    </button>
                    <button
                        type="button"
                        aria-label={`Remove ${connection.site}`}
                        onClick={() => actions.onRemove(connection)}
                    >
                        Remove
                    </button>
                </span>
            ) : null}
        </li>
    );
}

/** The organization's connections, apart from the member's own: an admin adds, replaces and removes; a member reads. */
function OrgConnectionsSection({
    connections,
    admin,
    error,
    actions,
}: {
    connections: ConnectionView[];
    admin: boolean;
    error: string | null;
    actions: OrgActions;
}) {
    return (
        <section className="integration-preview" aria-labelledby="org-connections-title">
            <h2 id="org-connections-title">Organization connections</h2>
            {admin ? (
                <button type="button" onClick={actions.onAdd}>
                    {ADD_ORG_JIRA_LABEL}
                </button>
            ) : (
                <p className="muted">Only an admin can change the organization connection.</p>
            )}
            {error ? (
                <p className="status error" role="alert">
                    {error}
                </p>
            ) : null}
            {connections.length > 0 ? (
                <ul className="integration-list" aria-label="Organization connection list">
                    {connections.map((connection) => (
                        <OrgConnectionRow key={connection.id} connection={connection} admin={admin} actions={actions} />
                    ))}
                </ul>
            ) : null}
        </section>
    );
}

/** The organization section's dialogs and writes; each write re-reads the list once it lands. */
function useOrgConnectionActions(reload: () => Promise<void>) {
    const [dialog, setDialog] = useState<OrgJiraDialogMode | null>(null);
    const [removing, setRemoving] = useState<ConnectionView | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const save = async (fields: OrgConnectionInput): Promise<string | null> => {
        const refusal =
            dialog?.kind === 'rotate'
                ? await rotateOrgConnection(dialog.id, { email: fields.email, token: fields.token })
                : await createOrgConnection(fields);
        if (refusal === null) {
            setDialog(null);
            await reload();
        }
        return refusal;
    };
    const remove = async () => {
        if (removing === null) return;
        setBusy(true);
        setError(null);
        const result = await deleteConnection(removing.id);
        setBusy(false);
        setRemoving(null);
        if (result.kind === 'failed') setError(result.error);
        await reload();
    };
    const actions: OrgActions = {
        onAdd: () => setDialog({ kind: 'add' }),
        onRotate: (connection) =>
            setDialog({ kind: 'rotate', id: connection.id, site: connection.site, email: connection.account }),
        onRemove: setRemoving,
    };
    return {
        dialog,
        removing,
        busy,
        error,
        save,
        remove,
        actions,
        closeDialog: () => setDialog(null),
        cancelRemove: () => setRemoving(null),
    };
}

/**
 * Settings → Integrations: the member's own connections, one link card per connection, then the organization's,
 * read from `GET /api/connections` and nothing else, so a provider appears here only when the backend holds a row
 * for it. Loading, failure and empty are three different states; a failed read never reads as "nothing connected".
 */
export function SettingsIntegrationsPage() {
    const read = useConnections();
    const { notice } = useIntegrationNotice();
    const { session } = useSettingsPage();
    const admin = session?.role === ADMIN_ROLE;
    const org = useOrgConnectionActions(read.reload);
    const preview = LISTED_PROVIDERS.filter((provider) => !canConnect(provider)).slice(0, PREVIEW_LIMIT);
    const rows = read.state === 'ok' ? read.connections : [];
    const personal = rows.filter((connection) => connection.ownership === 'personal');
    const organization = rows.filter((connection) => connection.ownership === 'organization');
    return (
        <>
            <PageHeader
                eyebrow="Settings"
                title="Integrations"
                description="The services your tasks can use as you."
                actions={<Link to={BROWSE_PATH}>Browse integrations</Link>}
            />
            {notice ? <IntegrationNoticeBanner notice={notice} /> : null}
            {read.state === 'loading' ? <StateNote state="loading">Loading integrations…</StateNote> : null}
            {read.state === 'error' ? (
                <p className="status error" role="alert">
                    {read.error}
                </p>
            ) : null}
            {read.state === 'ok' && personal.length === 0 ? (
                <section className="panel integration-empty">
                    <p className="muted">No integrations connected yet.</p>
                    <Link to={BROWSE_PATH}>Browse integrations</Link>
                </section>
            ) : null}
            {read.state === 'ok' && personal.length > 0 ? (
                <ul className="integration-list" aria-label="Connected integrations">
                    {personal.map((connection) => {
                        const label = integrationProvider(connection.provider)?.label ?? connection.provider;
                        const pill = STATE_PILL[connectionState(connection)];
                        return (
                            <li key={connection.id}>
                                <Link
                                    className="integration-card"
                                    to={integrationPath(connection.provider, connection.id)}
                                >
                                    <ProviderMark provider={connection.provider} />
                                    <span className="integration-card-text">
                                        <span className="integration-card-title">{label}</span>
                                        <span className="integration-card-site">{connection.site}</span>
                                        <span className="integration-card-account">{connection.account}</span>
                                    </span>
                                    <span className={pill.className}>{pill.text}</span>
                                </Link>
                            </li>
                        );
                    })}
                </ul>
            ) : null}
            {read.state === 'ok' && (admin || organization.length > 0) ? (
                <OrgConnectionsSection
                    connections={organization}
                    admin={admin}
                    error={org.error}
                    actions={org.actions}
                />
            ) : null}
            <section className="integration-preview" aria-labelledby="integration-preview-title">
                <h2 id="integration-preview-title">Available</h2>
                <ul className="integration-list" aria-label="Available integrations">
                    {preview.map((provider) => (
                        <li key={provider.id} className="integration-card" aria-label={provider.label}>
                            <ProviderMark provider={provider.id} />
                            <span className="integration-card-text">
                                <span className="integration-card-title">{provider.label}</span>
                                <span className="integration-card-site">{provider.description}</span>
                            </span>
                            <span className="pill">Organization</span>
                        </li>
                    ))}
                </ul>
                <Link to={BROWSE_PATH}>Browse all</Link>
            </section>
            <OrgJiraConnectionDialog mode={org.dialog} onClose={org.closeDialog} onSave={org.save} />
            <ConnectionDisconnectDialog
                connection={org.removing}
                busy={org.busy}
                onClose={org.cancelRemove}
                onConfirm={() => void org.remove()}
            />
        </>
    );
}
