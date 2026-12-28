import { integrationProvider, type IntegrationProvider } from '@factory-ai/core/integrations';
import { ADMIN_ROLE } from '@factory-ai/core/contract';
import { type ComponentProps, type ComponentType, type ReactNode, useState } from 'react';
import { Link } from 'react-router-dom';
import {
    type ConnectionView,
    createOrgConnection,
    deleteConnection,
    type OrgConnectionInput,
    rotateOrgConnection,
} from '../api/connections.js';
import { useAuthorizationStart } from '../api/useAuthorizationStart.js';
import { useConnections, type UseConnections } from '../api/useConnections.js';
import { useIntegrationConfig, type UseIntegrationConfig } from '../api/useIntegrationConfig.js';
import { ConnectionDisconnectDialog } from '../components/ConnectionDisconnectDialog.js';
import { IntegrationNoticeBanner } from '../components/IntegrationNoticeBanner.js';
import { JiraConnectionDialog } from '../components/JiraConnectionDialog.js';
import { LinearConnectionDialog } from '../components/LinearConnectionDialog.js';
import { PageHeader } from '../components/PageHeader.js';
import { ProviderMark } from '../components/ProviderMark.js';
import { RowActions, type RowAction } from '../components/RowActions.js';
import { Skeleton } from '../components/Skeleton.js';
import { connectionState, type ConnectionState } from '../settings/integration-providers.js';
import { useIntegrationNotice } from '../settings/useIntegrationNotice.js';
import { OrgJiraConnectionDialog, type OrgJiraDialogMode } from '../providers/OrgJiraConnectionDialog.js';
import { useSettingsPage } from './SettingsLayout.js';

/**
 * What a state is called, and what it wears: Connected and Disconnected are plain text; Needs reconnect asks
 * for the member and Needs attention asks an admin to replace the organization's token, so both keep a pill.
 */
export const STATE_PILL: Record<ConnectionState, { text: string; className: string }> = {
    connected: { text: 'Connected', className: 'muted' },
    'needs-reconnect': { text: 'Needs reconnect', className: 'pill pill-accent' },
    'needs-attention': { text: 'Needs attention', className: 'pill pill-accent' },
    disconnected: { text: 'Disconnected', className: 'muted' },
};

/** `/settings/integrations/<provider>/<connection id>`: the one address of a connection's page. */
export const integrationPath = (provider: string, connectionId: string): string =>
    `/settings/integrations/${encodeURIComponent(provider)}/${encodeURIComponent(connectionId)}`;

const PAGE_PATH = '/settings/integrations';
const ORG_JIRA = 'jira';
const ORG_CONNECT_LABEL = 'Connect for the whole organization';
const ORG_LINE = 'Connected for the organization';
const LOOKUP_LINE = 'Look up and comment on issues';

type Config = UseIntegrationConfig & { retry: () => void };
type ConnectDialogProps = ComponentProps<typeof JiraConnectionDialog>;

/** The connect dialog of each oauth provider; an oauth provider without one offers no Connect. */
const CONNECT_DIALOGS: Record<string, ComponentType<ConnectDialogProps>> = {
    jira: JiraConnectionDialog,
    linear: LinearConnectionDialog,
};

/** The sentence under a connection whose token Jira rejected: who has to act. */
const rejectedLine = (admin: boolean): string =>
    admin
        ? 'Jira rejected the token. Replace it to resume tasks.'
        : 'Jira rejected the token. An admin has to replace it.';

/** What the organization connection's menu does; the page owns the dialogs. */
interface OrgActions {
    onAdd: () => void;
    onRotate: (connection: ConnectionView) => void;
    onRemove: (connection: ConnectionView) => void;
}

/** The organization connection's dialogs and writes; each write re-reads the list once it lands. */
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

/** One row: the mark, the name and one line (the whole row a link when `to` is given), then the action. */
function IntegrationRow({
    provider,
    name,
    label,
    to,
    lines,
    children,
}: {
    provider: string;
    name: string;
    label: string;
    to?: string;
    lines: string[];
    children?: ReactNode;
}) {
    const text = (
        <>
            <span className="integration-card-title">{name}</span>
            {lines.map((line) => (
                <span key={line} className="integration-card-line">
                    {line}
                </span>
            ))}
        </>
    );
    return (
        <li className={to ? 'integration-card row-link' : 'integration-card'} aria-label={label}>
            <ProviderMark provider={provider} />
            {to ? (
                <Link className="integration-card-text row-link-target" to={to}>
                    {text}
                </Link>
            ) : (
                <span className="integration-card-text">{text}</span>
            )}
            <span className="integration-card-state">{children}</span>
        </li>
    );
}

/** The configuration read's answer for a provider: an answer that names no entry did not answer the question. */
const configState = (config: Config, provider: string): 'loading' | 'error' | 'ok' =>
    config.state === 'ok' && config.configured[provider] === undefined ? 'error' : config.state;

/**
 * What an unconfirmed configuration read says on any row of the provider, connected or not: Checking… while it is
 * pending, Could not check… with Retry once it failed. Null when the read answered.
 */
function ConfigCheck({ provider, config }: { provider: IntegrationProvider; config: Config }) {
    const state = configState(config, provider.id);
    if (state === 'error') {
        return (
            <>
                <span className="muted">{`Could not check whether ${provider.label} is available`}</span>
                <button type="button" className="tertiary" onClick={config.retry}>
                    Retry
                </button>
            </>
        );
    }
    if (state === 'loading') {
        return (
            <button type="button" className="tertiary" disabled>
                Checking…
            </button>
        );
    }
    return null;
}

/**
 * What an unconnected row offers, from two independent reads: the member's connections and the deployment's
 * configuration. Connect appears only when both answered; a pending read is Checking…, a failed one says so.
 */
function ConnectState({
    provider,
    config,
    connections,
    onConnect,
}: {
    provider: IntegrationProvider;
    config: Config;
    connections: UseConnections;
    onConnect: () => void;
}) {
    if (connections.state !== 'ok') return null;
    if (configState(config, provider.id) !== 'ok') return <ConfigCheck provider={provider} config={config} />;
    if (config.state === 'ok' && config.configured[provider.id] === false) {
        return <span className="muted">Not configured on this deployment</span>;
    }
    return (
        <button type="button" onClick={onConnect}>
            Connect
        </button>
    );
}

/** The row menu, or nothing at all: an empty menu wrapper would still push the row's other actions off the edge. */
function MaybeRowActions({ rowName, actions }: { rowName: string; actions: readonly RowAction[] }) {
    return actions.length > 0 ? (
        <RowActions rowName={rowName} primary={null} actions={actions} disabled={false} />
    ) : null;
}

/** The row menu's Connect another, only once the deployment is known to be configured for the provider. */
const connectAnother = (config: Config, provider: string, onConnect: () => void): RowAction[] =>
    config.state === 'ok' && config.configured[provider] === true
        ? [{ label: 'Connect another', onSelect: onConnect }]
        : [];

/**
 * Settings → Integrations: one list, GitHub, Jira, Linear. A connected Jira or Linear service is one row per
 * connection, each opening its page; an organization connection is its own row. Connected and Connect each rest on
 * one read (`GET /api/connections`, `GET /api/integrations`); a read that failed or is pending claims neither.
 */
export function SettingsIntegrationsPage() {
    const connections = useConnections();
    const config = useIntegrationConfig();
    const { notice } = useIntegrationNotice();
    const { session } = useSettingsPage();
    const admin = session?.role === ADMIN_ROLE;
    const org = useOrgConnectionActions(connections.reload);
    const [openProvider, setOpenProvider] = useState<string | null>(null);
    const rows = connections.state === 'ok' ? connections.connections : [];
    const connectable = (id: string) => (CONNECT_DIALOGS[id] ? () => setOpenProvider(id) : undefined);

    const serviceRows = (id: string) => {
        const provider = integrationProvider(id);
        if (!provider) return null;
        const open = connectable(id);
        const own = rows.filter((c) => c.provider === id && c.ownership === 'personal');
        const shared = rows.filter((c) => c.provider === id && c.ownership === 'organization');
        const orgEntry: RowAction[] =
            admin && id === ORG_JIRA ? [{ label: ORG_CONNECT_LABEL, onSelect: org.actions.onAdd }] : [];
        const personal = own.map((connection, index) => {
            const state = connectionState(connection);
            const pill = STATE_PILL[state];
            const actions = [...(open ? connectAnother(config, id, open) : []), ...orgEntry];
            const name = `${provider.label} ${connection.site}`;
            return (
                <IntegrationRow
                    key={connection.id}
                    provider={id}
                    name={provider.label}
                    label={name}
                    to={integrationPath(id, connection.id)}
                    lines={[
                        connection.account === connection.site
                            ? connection.site
                            : `${connection.site} · ${connection.account}`,
                    ]}
                >
                    {index === 0 && open ? <ConfigCheck provider={provider} config={config} /> : null}
                    {state === 'connected' ? null : <span className={pill.className}>{pill.text}</span>}
                    <MaybeRowActions rowName={name} actions={actions} />
                </IntegrationRow>
            );
        });
        const unconnected =
            own.length === 0 ? (
                <IntegrationRow
                    key={id}
                    provider={id}
                    name={provider.label}
                    label={provider.label}
                    lines={[LOOKUP_LINE]}
                >
                    {open ? (
                        <ConnectState provider={provider} config={config} connections={connections} onConnect={open} />
                    ) : null}
                    <MaybeRowActions rowName={provider.label} actions={connections.state === 'ok' ? orgEntry : []} />
                </IntegrationRow>
            ) : null;
        const organization = shared.map((connection) => {
            const state = connectionState(connection);
            const name = `${provider.label} ${connection.site}`;
            const actions: RowAction[] = admin
                ? [
                      { label: 'Replace token', onSelect: () => org.actions.onRotate(connection) },
                      { label: 'Remove', onSelect: () => org.actions.onRemove(connection), danger: true },
                  ]
                : [];
            return (
                <IntegrationRow
                    key={connection.id}
                    provider={id}
                    name={provider.label}
                    label={name}
                    lines={[ORG_LINE, connection.site, ...(state === 'needs-attention' ? [rejectedLine(admin)] : [])]}
                >
                    {state === 'needs-attention' ? (
                        <span className={STATE_PILL[state].className}>{STATE_PILL[state].text}</span>
                    ) : null}
                    <MaybeRowActions rowName={name} actions={actions} />
                </IntegrationRow>
            );
        });
        return [...personal, unconnected, ...organization];
    };

    return (
        <>
            <PageHeader eyebrow="Settings" title="Integrations" description="The services your tasks can use." />
            {notice ? <IntegrationNoticeBanner notice={notice} /> : null}
            {connections.state === 'error' ? (
                <p className="status error" role="alert">
                    {connections.error}
                </p>
            ) : null}
            {org.error ? (
                <p className="status error" role="alert">
                    {org.error}
                </p>
            ) : null}
            <section className="panel">
                <ul className="integration-list" aria-label="Integrations">
                    <IntegrationRow provider="github" name="GitHub" label="GitHub" lines={[ORG_LINE]}>
                        <Link to="/settings/repos">Manage repositories</Link>
                    </IntegrationRow>
                    {connections.state === 'loading' ? null : serviceRows('jira')}
                    {connections.state === 'loading' ? null : serviceRows('linear')}
                </ul>
                {connections.state === 'loading' ? <Skeleton shape="rows" label="Loading integrations…" /> : null}
            </section>
            {Object.keys(CONNECT_DIALOGS).map((id) => (
                <ConnectDialog
                    key={id}
                    provider={id}
                    open={openProvider === id}
                    onClose={() => setOpenProvider(null)}
                />
            ))}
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

/** One provider's connect dialog, starting that provider's authorization and returning to this page. */
function ConnectDialog({ provider, open, onClose }: { provider: string; open: boolean; onClose: () => void }) {
    const { saving, start } = useAuthorizationStart(provider, PAGE_PATH);
    const Dialog = CONNECT_DIALOGS[provider];
    return Dialog ? <Dialog open={open} saving={saving} onClose={onClose} onStart={start} /> : null;
}
