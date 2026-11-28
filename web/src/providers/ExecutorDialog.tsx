import {
    ADMIN_ROLE,
    DEFAULT_GATE_FIX_ROUNDS,
    type ExecutorScope,
    type ExecutorType,
    ORG_SCOPE,
    type ProviderConnectionMeta,
    type ProviderConnectionScope,
    USER_SCOPE,
} from '@factory-ai/core';
import { useEffect, useState } from 'react';
import { createOrgExecutor, listOrgExecutorConfigs, type OrgExecutorFull, updateOrgExecutor } from '../api/orgExecutors.js';
import { useConnectionModels } from '../api/useProviderConnections.js';
import type { Session } from '../api/useSession.js';
import { listExecutorConfigs, type UseWorkspace, type WorkspaceExecutorFull } from '../api/useWorkspace.js';
import { FieldError, RunnerManaged } from '../components/executor-dialog-parts.js';
import { JsonEditor } from '../components/JsonEditor.js';
import { type SearchRow, SearchSelect } from '../components/SearchSelect.js';
import { StateNote } from '../components/StateNote.js';
import { connectionRefusal } from '../workspace/executor-connections.js';
import {
    CONFIG_TESTED_NOTE,
    EXECUTOR_TYPE_META,
    executorSavedMessage,
    FORMAT_JSON_LABEL,
    formatConfig,
    mergeExecutors,
    parseExecutorConfig,
    runnerManagedSettings,
    validateExecutorName,
    type ValidExecutor,
    withModel,
} from '../workspace/executors.js';
import { DialogActions, DialogFrame, SaveFailure } from './DialogFrame.js';
import { ExecutorCard, useExecutorDraft } from './ExecutorCard.js';
import { SCOPE_LABEL, type ExecutorRowView } from './provider-groups.js';
import { PROVIDER_META, providerAgents } from './providers.js';
import { ScopeControl } from './ScopeControl.js';

/** The two lists the dialog opens with: the member's rows with configs, and the organization's for an admin. */
interface Lists {
    personal: WorkspaceExecutorFull[];
    org: OrgExecutorFull[] | null;
}

type ListsRead = { state: 'loading' } | { state: 'error'; error: string } | { state: 'ready'; lists: Lists };

/**
 * The reads the dialog needs before it can save: a personal save is the whole-list PUT, an edit pre-fills from the row's
 * configuration, and a name clash is judged against the scope's list. A failed read is an error with Retry, never a form
 * saved over a list that was not read.
 */
function useLists(admin: boolean): { read: ListsRead; retry: () => void } {
    const [read, setRead] = useState<ListsRead>({ state: 'loading' });
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let current = true;
        setRead({ state: 'loading' });
        void Promise.all([listExecutorConfigs(), admin ? listOrgExecutorConfigs() : null]).then(([personal, org]) => {
            if (!current) return;
            if (!personal.ok) setRead({ state: 'error', error: personal.error });
            else if (org && !org.ok) setRead({ state: 'error', error: org.error });
            else setRead({ state: 'ready', lists: { personal: personal.executors, org: org?.executors ?? null } });
        });
        return () => {
            current = false;
        };
    }, [admin, attempt]);
    return { read, retry: () => setAttempt((count) => count + 1) };
}

const SCOPE_HELP = (admin: boolean, value: ProviderConnectionScope): string =>
    !admin
        ? 'Only an admin can add an executor for everyone. This one is yours alone.'
        : value === 'org'
          ? 'Every member can pick it. It runs on an organization provider.'
          : 'Only you can pick it. It can run on your providers or the organization’s.';

/** The scope an executor takes the SDK rule for: personal is the `user` scope. */
const executorScopeOf = (scope: ProviderConnectionScope): ExecutorScope => (scope === 'org' ? ORG_SCOPE : USER_SCOPE);

/**
 * Add or edit an executor: its provider, who uses it, and the executor card (agent, default model, name) the onboarding
 * step shares, with the stored configuration under Advanced as JSON. An edit sends the row's runner class and gate
 * repair back unchanged, though neither is shown here.
 */
export function ExecutorDialog({
    open,
    connectionId,
    editing,
    connections,
    session,
    workspace,
    onClose,
    onSaved,
}: {
    open: boolean;
    /** The provider "Add executor on …" came from. */
    connectionId?: string | undefined;
    /** The row being edited; absent to add. */
    editing?: ExecutorRowView | undefined;
    connections: readonly ProviderConnectionMeta[];
    session: Session | null;
    workspace: UseWorkspace;
    onClose: () => void;
    onSaved: (message: string) => void;
}) {
    return (
        <DialogFrame
            open={open}
            title={editing ? `Edit ${editing.name}` : 'Add executor'}
            purpose="An agent and a default model on one of your providers."
            onClose={onClose}
        >
            {(ids) => (
                <ExecutorLoader
                    ids={ids}
                    connectionId={connectionId}
                    editing={editing}
                    connections={connections}
                    session={session}
                    workspace={workspace}
                    onClose={onClose}
                    onSaved={onSaved}
                />
            )}
        </DialogFrame>
    );
}

type LoaderProps = Omit<Parameters<typeof ExecutorDialog>[0], 'open'> & { ids: string };

function ExecutorLoader(props: LoaderProps) {
    const admin = props.session?.role === ADMIN_ROLE;
    const { read, retry } = useLists(admin);
    if (read.state === 'loading') return <StateNote state="loading">Loading the executors…</StateNote>;
    if (read.state === 'error') {
        return (
            <>
                <StateNote state="error">{read.error}</StateNote>
                <div className="picker-actions">
                    <button type="button" onClick={props.onClose}>
                        Cancel
                    </button>
                    <button type="button" className="primary" onClick={retry}>
                        Retry
                    </button>
                </div>
            </>
        );
    }
    const { editing } = props;
    const row =
        editing === undefined
            ? null
            : ((editing.scope === 'org' ? read.lists.org : read.lists.personal)?.find((r) => r.id === editing.id) ??
              null);
    if (editing !== undefined && row === null) {
        return (
            <>
                <StateNote state="error">“{editing.name}” no longer exists — refresh the page.</StateNote>
                <div className="picker-actions">
                    <button type="button" className="primary" onClick={props.onClose}>
                        OK
                    </button>
                </div>
            </>
        );
    }
    return <ExecutorForm {...props} admin={admin} lists={read.lists} row={row} />;
}

function ExecutorForm({
    ids,
    connectionId,
    editing,
    connections,
    session,
    workspace,
    admin,
    lists,
    row,
    onClose,
    onSaved,
}: LoaderProps & { admin: boolean; lists: Lists; row: WorkspaceExecutorFull | OrgExecutorFull | null }) {
    const isEdit = row !== null;
    const startConnection =
        row?.providerConnectionId ?? connectionId ?? connections.find((c) => c.scope === 'org' && admin)?.id ?? '';
    const [scope, setScope] = useState<ProviderConnectionScope>(
        editing?.scope ?? (admin && connections.find((c) => c.id === startConnection)?.scope === 'org' ? 'org' : 'personal')
    );
    const [chosen, setChosen] = useState(startConnection);
    const connection = connections.find((candidate) => candidate.id === chosen) ?? null;
    const provider = connection?.provider ?? 'anthropic';
    const models = useConnectionModels(connection?.id ?? null);
    const listed = models.models?.state === 'listed' ? models.models.models : undefined;
    const baseConfig = (row?.config ?? {}) as Record<string, unknown>;
    const storedModel = typeof baseConfig.model === 'string' ? baseConfig.model : null;
    const draft = useExecutorDraft(
        provider,
        listed,
        row ? { agent: row.type as ExecutorType, model: storedModel, name: row.name } : undefined
    );
    const [text, setText] = useState(() => JSON.stringify(withModel(baseConfig, storedModel), null, 2));
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);

    const parsed = parseExecutorConfig(text);

    // The card's model and the JSON's `model` are one setting: a model picked in the card is written into the text,
    // and one typed into the text moves the card.
    const { model } = draft;
    useEffect(() => {
        if (!parsed.ok || model === '' || parsed.value.model === model) return;
        setText(JSON.stringify(withModel(parsed.value, model), null, 2));
        // `parsed` is derived from `text`, which this writes: only the card's model re-runs it.
    }, [model]);
    const editJson = (next: string) => {
        setText(next);
        const result = parseExecutorConfig(next);
        if (result.ok && typeof result.value.model === 'string' && result.value.model !== model) {
            draft.setModel(result.value.model);
        }
    };

    const existing = (scope === 'org' ? lists.org : lists.personal) ?? [];
    const refusal = connection ? connectionRefusal(connection, executorScopeOf(scope), draft.agent) : null;
    const reason =
        validateExecutorName(draft.name, existing, row?.name ?? null) ??
        (connection === null ? 'Choose a provider.' : null) ??
        (scope === 'org' && connection?.scope !== 'org' ? 'An organization executor needs an organization provider.' : null) ??
        refusal ??
        (!parsed.ok ? 'Fix the JSON in Advanced to save.' : null) ??
        (draft.model.trim() === '' ? 'Choose a model.' : null);
    const nameError = draft.name.trim() === '' ? null : validateExecutorName(draft.name, existing, row?.name ?? null);

    const offered = (candidate: ProviderConnectionMeta): string | null =>
        connectionRefusal(candidate, executorScopeOf(scope), providerAgents(candidate.provider)[0] ?? draft.agent);
    const rows: SearchRow[] = connections.map((candidate) => {
        const why = offered(candidate);
        return {
            value: candidate.id,
            label: `${candidate.name} — ${PROVIDER_META[candidate.provider].label} (${SCOPE_LABEL[candidate.scope].toLowerCase()})${why ? ' · not for this executor' : ''}`,
            disabled: why !== null,
        };
    });
    const pickScope = (next: ProviderConnectionScope) => {
        setScope(next);
        if (next === 'org' && connection?.scope !== 'org') {
            setChosen(connections.find((candidate) => candidate.scope === 'org')?.id ?? '');
        }
    };

    const save = async () => {
        if (reason !== null || busy || !parsed.ok || connection === null) return;
        const valid: ValidExecutor = {
            name: draft.name.trim(),
            type: draft.agent,
            config: withModel(parsed.value, draft.model),
            // Neither is shown here, so an edit sends the row's own back: the whole-entry writes would reset them.
            gateFixRounds: row?.gateFixRounds ?? DEFAULT_GATE_FIX_ROUNDS,
            runnerClass: scope === 'org' && row && 'runnerClass' in row ? row.runnerClass : null,
            providerConnectionId: connection.id,
        };
        setBusy(true);
        setFailure(null);
        const message = await write(valid);
        setBusy(false);
        setFailure(message);
        if (message) return;
        onSaved(executorSavedMessage(valid.name, isEdit));
        onClose();
    };

    const write = async (valid: ValidExecutor): Promise<string | null> => {
        if (scope === 'org') {
            if (row) return updateOrgExecutor(row.id, valid);
            return createOrgExecutor(valid);
        }
        const merged = mergeExecutors(lists.personal, row?.name ?? null, valid);
        return merged.ok ? workspace.saveExecutors(merged.value) : merged.error;
    };

    return (
        <>
            <div className="picker-field">
                <span className="model-label">Provider</span>
                <SearchSelect
                    field="Provider"
                    icon="key"
                    valueLabel={connection ? connection.name : 'Choose a provider'}
                    value={chosen}
                    options={rows}
                    variant="form"
                    onChange={setChosen}
                />
                <p className="picker-help">
                    An organization executor can use organization providers only; a personal one, yours or the
                    organization’s.
                </p>
            </div>
            {isEdit ? (
                <p className="picker-help">{SCOPE_LABEL[scope]} executor. Its scope does not change here.</p>
            ) : (
                <ScopeControl
                    ids={ids}
                    legend="Who uses this executor"
                    orgName={session?.organization.name ?? ''}
                    admin={admin}
                    value={scope}
                    onChange={pickScope}
                    help={SCOPE_HELP}
                />
            )}
            <ExecutorCard
                draft={draft}
                scope={scope}
                wait={
                    connection === null
                        ? 'Choose a provider first.'
                        : models.models?.state === 'loading'
                          ? 'Loading the models from the provider…'
                          : null
                }
                isDefault={false}
            />
            <FieldError id={`${ids}-name-error`} error={nameError} />
            <details className="picker-advanced">
                <summary>Advanced</summary>
                <div className="picker-field">
                    <label htmlFor={`${ids}-config`}>Configuration JSON</label>
                    <JsonEditor
                        id={`${ids}-config`}
                        value={text}
                        onChange={editJson}
                        invalid={!parsed.ok}
                        describedBy={`${ids}-config-help`}
                    />
                    <p className="picker-help" id={`${ids}-config-help`}>
                        {EXECUTOR_TYPE_META[draft.agent].configHelp} {CONFIG_TESTED_NOTE}
                    </p>
                    <FieldError id={`${ids}-config-error`} error={parsed.ok ? null : parsed.error} />
                    <div className="picker-field-actions">
                        <button
                            type="button"
                            disabled={!parsed.ok}
                            onClick={() => {
                                const formatted = formatConfig(text);
                                if (formatted !== null) setText(formatted);
                            }}
                        >
                            {FORMAT_JSON_LABEL}
                        </button>
                    </div>
                </div>
                <RunnerManaged keys={parsed.ok ? runnerManagedSettings(draft.agent, parsed.value) : []} />
            </details>
            <SaveFailure message={failure} />
            <DialogActions
                ids={ids}
                reason={reason}
                busy={busy || workspace.saving}
                primary={isEdit ? 'Save changes' : 'Add executor'}
                busyLabel="Saving…"
                onCancel={onClose}
                onPrimary={() => void save()}
            />
        </>
    );
}
