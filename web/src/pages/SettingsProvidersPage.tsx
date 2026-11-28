import { ADMIN_ROLE } from '@factory-ai/core';
import { type ReactNode, useState } from 'react';
import { useProviderConnections } from '../api/useProviderConnections.js';
import { DraftReturnBanner } from '../components/DraftReturnBanner.js';
import { OrgExecutorConfirmDialog } from '../components/OrgExecutorConfirmDialog.js';
import { PageHeader } from '../components/PageHeader.js';
import { StateNote } from '../components/StateNote.js';
import { PersonalExecutorRemoval } from '../panels/PersonalExecutorRemoval.js';
import { DefaultExecutorNotice } from '../providers/DefaultExecutorNotice.js';
import { useExecutorModels } from '../providers/executor-models.js';
import { isEmptySetup } from '../providers/provider-groups.js';
import { type ProviderDialog, ProviderDialogs } from '../providers/ProviderDialogs.js';
import { ProvidersBody } from '../providers/ProvidersBody.js';
import { useProviderActions } from '../providers/useProviderActions.js';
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
    const [dialog, setDialog] = useState<ProviderDialog | null>(null);
    const page = useProviderActions({ workspace, data, openDialog: setDialog });
    const refresh = () => {
        workspace.refresh();
        connections.refresh();
    };

    const readError = workspace.error ?? connections.error;
    const rows = connections.connections;
    const empty = isEmptySetup(data, rows);
    const addProvider = () => setDialog({ kind: 'add-provider' });

    let body: ReactNode = null;
    if (data === null || rows === null) {
        body = readError ? null : <StateNote state="loading">Loading providers and executors…</StateNote>;
    } else if (empty && !readError) {
        body = (
            <section className="provider-card provider-empty-state" aria-labelledby="providers-empty-title">
                <h2 id="providers-empty-title">{EMPTY_TITLE}</h2>
                <p className="muted">{EMPTY_BODY}</p>
                <button type="button" className="primary" onClick={addProvider}>
                    Add provider
                </button>
            </section>
        );
    } else {
        body = (
            <ProvidersBody
                data={data}
                connections={rows}
                models={models}
                admin={admin}
                busy={page.busy}
                actions={page.actions}
                onClearMine={() =>
                    void page.run(() => workspace.clearDefaultExecutor(), 'You now run on the organization default.')
                }
            />
        );
    }

    return (
        <>
            <PageHeader
                eyebrow="Settings"
                title="Providers and executors"
                description={PROVIDERS_PAGE_PURPOSE}
                actions={
                    data !== null && rows !== null && !empty ? (
                        <>
                            <button type="button" onClick={() => setDialog({ kind: 'executor' })}>
                                Add executor
                            </button>
                            <button type="button" className="primary" onClick={addProvider}>
                                Add provider
                            </button>
                        </>
                    ) : null
                }
            />
            <DraftReturnBanner />
            <p className="muted" role="status">
                {page.status}
            </p>
            {readError ? (
                <>
                    <StateNote state="error">{readError}</StateNote>
                    <button type="button" className="tertiary" onClick={refresh}>
                        Retry
                    </button>
                </>
            ) : null}
            {page.problem ? <StateNote state="error">{page.problem}</StateNote> : null}
            {body}

            <PersonalExecutorRemoval
                request={page.removing}
                executors={data?.executors ?? []}
                removeExecutor={workspace.removeExecutor}
                onClose={page.closeRemoving}
                onResult={(message) => {
                    page.setProblem(message);
                    if (!message) page.setStatus('Removed the executor.');
                }}
            />
            <OrgExecutorConfirmDialog {...page.orgDialog} />
            <DefaultExecutorNotice name={page.refusedDefault} onClose={page.closeRefusedDefault} />
            <ProviderDialogs
                dialog={dialog}
                data={data}
                connections={rows ?? []}
                session={session}
                workspace={workspace}
                onClose={() => setDialog(null)}
                onSaved={(message) => {
                    page.setStatus(message);
                    refresh();
                }}
            />
        </>
    );
}
