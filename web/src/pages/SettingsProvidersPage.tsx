import { ADMIN_ROLE } from '@factory-ai/core';
import { Radio, RadioGroup } from '@headlessui/react';
import { type ReactNode, useState } from 'react';
import { clearOrgDefaultExecutor, setOrgDefaultExecutor, suspendOrgExecutor } from '../api/orgExecutors.js';
import { useProviderConnections } from '../api/useProviderConnections.js';
import { DraftReturnBanner } from '../components/DraftReturnBanner.js';
import { Icon } from '../components/Icon.js';
import { OrgExecutorConfirmDialog } from '../components/OrgExecutorConfirmDialog.js';
import { PageHeader } from '../components/PageHeader.js';
import { StateNote } from '../components/StateNote.js';
import type { ConfirmRequest } from '../panels/org-executor-confirm.js';
import { PersonalExecutorRemoval } from '../panels/PersonalExecutorRemoval.js';
import { useOrgRowConfirm } from '../panels/useOrgRowConfirm.js';
import { DefaultExecutorNotice } from '../providers/DefaultExecutorNotice.js';
import { DefaultsStrip } from '../providers/DefaultsStrip.js';
import { useExecutorModels } from '../providers/executor-models.js';
import {
    type ExecutorRowView,
    isEmptySetup,
    myDefaultId,
    orgDefaultId,
    providerGroups,
    SCOPE_FILTERS,
    type ScopeFilter,
} from '../providers/provider-groups.js';
import { ProviderCard, type ProviderActions } from '../providers/ProviderCard.js';
import { ProviderDialogs, type ProviderDialog } from '../providers/ProviderDialogs.js';
import { useSettingsPage } from './SettingsLayout.js';

export const PROVIDERS_PAGE_PURPOSE =
    'A provider holds a key. An executor runs an agent and a model on a provider. Tasks run on your default executor unless they pick another.';

const EMPTY_TITLE = 'No providers yet';
const EMPTY_BODY =
    'Add a provider key and Bellows creates your default executor on it, the same as onboarding. Until then, tasks are refused with “No executor”.';

/**
 * Settings → Providers and executors: one list grouped by provider, the executors of each beneath it. Every read is
 * confirmed before it is a verdict: a failed read is an error with Retry, and "No providers yet" needs both lists
 * answered and empty. The page owns every write and every dialog; the cards only ask (`ProviderActions`).
 */
export function SettingsProvidersPage() {
    const { workspace, session } = useSettingsPage();
    const connections = useProviderConnections();
    const admin = session?.role === ADMIN_ROLE;
    const { data } = workspace;
    const models = useExecutorModels(data, admin);
    const [filter, setFilter] = useState<ScopeFilter>('all');
    const [viewing, setViewing] = useState<string | null>(null);
    const [dialog, setDialog] = useState<ProviderDialog | null>(null);
    const [removing, setRemoving] = useState<ConfirmRequest | null>(null);
    const [refusedDefault, setRefusedDefault] = useState<string | null>(null);
    const [status, setStatus] = useState('');
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const refresh = () => {
        workspace.refresh();
        connections.refresh();
    };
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
        onEditProvider: (connection) => setDialog({ kind: 'edit-provider', connection }),
        onReplaceKey: (connection) => setDialog({ kind: 'replace-key', connection }),
        onRemoveProvider: (connection) => setDialog({ kind: 'remove-provider', connection }),
        onAddExecutor: (connection) => setDialog({ kind: 'executor', connectionId: connection.id }),
        onEditExecutor: (row) => setDialog({ kind: 'executor', editing: row }),
        onMakeMine: (row) => void run(() => workspace.setDefaultExecutor(row.id), `${row.name} is now your default.`),
        onMakeOrgDefault: (row) =>
            void run(
                () => setOrgDefaultExecutor(row.id).then(refreshed),
                `${row.name} is now the organization default.`
            ),
        onClearOrgDefault: () =>
            void run(
                () => clearOrgDefaultExecutor().then(refreshed),
                'The organization has no default executor now.'
            ),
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

    const readError = workspace.error ?? connections.error;
    const loaded = data !== null && connections.connections !== null;
    const groups = loaded ? providerGroups(data, connections.connections ?? [], filter, models) : [];
    // The defaults are the member's whatever the filter shows, so they are read off the unfiltered list.
    const everyRow = loaded ? providerGroups(data, connections.connections ?? [], 'all', models) : [];
    const defaultRow = (id: string | null): ExecutorRowView | null =>
        everyRow.flatMap((group) => group.executors).find((row) => row.id === id) ?? null;

    const header = (
        <PageHeader
            eyebrow="Settings"
            title="Providers and executors"
            description={PROVIDERS_PAGE_PURPOSE}
            actions={
                loaded && !isEmptySetup(data, connections.connections) ? (
                    <>
                        <button type="button" onClick={() => setDialog({ kind: 'executor' })}>
                            Add executor
                        </button>
                        <button type="button" className="primary" onClick={() => setDialog({ kind: 'add-provider' })}>
                            Add provider
                        </button>
                    </>
                ) : null
            }
        />
    );

    let body: ReactNode;
    if (!loaded) {
        body = readError ? null : <StateNote state="loading">Loading providers and executors…</StateNote>;
    } else if (isEmptySetup(data, connections.connections) && !readError) {
        body = (
            <section className="provider-card provider-empty-state" aria-labelledby="providers-empty-title">
                <h2 id="providers-empty-title">{EMPTY_TITLE}</h2>
                <p className="muted">{EMPTY_BODY}</p>
                <button type="button" className="primary" onClick={() => setDialog({ kind: 'add-provider' })}>
                    Add provider
                </button>
            </section>
        );
    } else {
        body = (
            <>
                {data.defaultExecutor?.unusable ? (
                    <StateNote state="error">
                        The default executor “{data.defaultExecutor.name}” is{' '}
                        {data.defaultExecutor.unusable === 'suspended' ? 'suspended' : 'not available'}: a task that
                        names no executor is refused until you resume it or choose another default.
                    </StateNote>
                ) : null}
                <DefaultsStrip
                    mine={defaultRow(myDefaultId(data))}
                    org={defaultRow(orgDefaultId(data))}
                    connections={connections.connections ?? []}
                    admin={admin}
                    busy={busy}
                    onClearMine={() => void run(() => workspace.clearDefaultExecutor(), 'You now run on the organization default.')}
                />
                <div className="providers-filter">
                    <RadioGroup className="tabs" aria-label="Show" value={filter} onChange={setFilter}>
                        {SCOPE_FILTERS.map((option) => (
                            <Radio key={option.value} as="button" type="button" value={option.value}>
                                {option.label}
                            </Radio>
                        ))}
                    </RadioGroup>
                    <span className="muted">
                        {admin
                            ? 'You manage organization providers and executors.'
                            : 'Organization providers and executors are managed by your admins.'}
                    </span>
                </div>
                <div className="provider-list">
                    {groups.map((group) => (
                        <ProviderCard
                            key={group.connection?.id ?? 'unattached'}
                            group={group}
                            admin={admin}
                            busy={busy}
                            viewing={group.connection !== null && viewing === group.connection.id}
                            onToggleModels={() =>
                                setViewing((current) => (current === group.connection?.id ? null : (group.connection?.id ?? null)))
                            }
                            actions={actions}
                        />
                    ))}
                </div>
            </>
        );
    }

    return (
        <>
            {header}
            <DraftReturnBanner />
            <p className="muted" role="status">
                {status}
            </p>
            {readError ? (
                <>
                    <StateNote state="error">{readError}</StateNote>
                    <button type="button" className="tertiary" onClick={refresh}>
                        Retry
                    </button>
                </>
            ) : null}
            {problem ? <StateNote state="error">{problem}</StateNote> : null}
            {body}

            <PersonalExecutorRemoval
                request={removing}
                executors={data?.executors ?? []}
                removeExecutor={workspace.removeExecutor}
                onClose={() => setRemoving(null)}
                onResult={(message) => {
                    setProblem(message);
                    if (!message) setStatus('Removed the executor.');
                }}
            />
            <OrgExecutorConfirmDialog {...orgRows.dialog} />
            <DefaultExecutorNotice name={refusedDefault} onClose={() => setRefusedDefault(null)} />
            <ProviderDialogs
                dialog={dialog}
                data={data}
                connections={connections.connections ?? []}
                session={session}
                workspace={workspace}
                onClose={() => setDialog(null)}
                onSaved={(message) => {
                    setStatus(message);
                    refresh();
                }}
            />
        </>
    );
}
