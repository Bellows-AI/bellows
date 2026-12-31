import {
    ADMIN_ROLE,
    type AppliedFields,
    appliedExecutorConfig,
    EXECUTOR_DESCRIPTION_LIMIT,
    ownExecutorKeys,
    type ExecutorType,
    type ProviderConnectionMeta,
    type ProviderConnectionScope,
} from '@factory-ai/core/contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { listOrgExecutorConfigs, type OrgExecutorFull } from '../api/orgExecutors.js';
import type { ConnectionModels } from '../api/providerConnections.js';
import { useConnectionModels } from '../api/useProviderConnections.js';
import type { Session } from '../api/useSession.js';
import { listExecutorConfigs, type UseWorkspace, type WorkspaceExecutorFull } from '../api/useWorkspace.js';
import { SearchSelect } from '../components/SearchSelect.js';
import { StateNote } from '../components/StateNote.js';
import { executorSavedMessage, parseExecutorConfig, validateExecutorName } from '../workspace/executors.js';
import { DialogActions, DialogFrame, SaveFailure } from './DialogFrame.js';
import { ExecutorCard, type ExecutorDraft, type ExecutorStart, useExecutorDraft } from './ExecutorCard.js';
import { AppliedConfigEditor } from './AppliedConfigEditor.js';
import { cantRunExplanation, connectionRows, saveReason, validExecutor, writeExecutor } from './executor-form.js';
import { SCOPE_LABEL, type ExecutorRowView } from './provider-groups.js';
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

/**
 * Add or edit an executor: its provider, who uses it, and the executor card (agent, default model, name) the onboarding
 * step shares, with the applied configuration under Advanced as JSON. An edit sends the row's runner class and gate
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
                <div className="picker-actions action-row">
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
                <div className="picker-actions action-row">
                    <button type="button" className="primary" onClick={props.onClose}>
                        OK
                    </button>
                </div>
            </>
        );
    }
    return <ExecutorForm {...props} admin={admin} lists={read.lists} row={row} />;
}

type FormProps = LoaderProps & {
    admin: boolean;
    lists: Lists;
    row: WorkspaceExecutorFull | OrgExecutorFull | null;
};

/** The provider and scope the member has chosen: an edit keeps its scope, an add starts from the provider it came from. */
function useProviderChoice({ connectionId, editing, connections, admin, row }: FormProps) {
    const start =
        row?.providerConnectionId ?? connectionId ?? connections.find((c) => c.scope === 'org' && admin)?.id ?? '';
    const startScope = admin && connections.find((c) => c.id === start)?.scope === 'org' ? 'org' : 'personal';
    const [scope, setScope] = useState<ProviderConnectionScope>(editing?.scope ?? startScope);
    const [chosen, setChosen] = useState(start);
    const connection = connections.find((candidate) => candidate.id === chosen) ?? null;
    const pickScope = (next: ProviderConnectionScope) => {
        setScope(next);
        if (next === 'org' && connection?.scope !== 'org') {
            setChosen(connections.find((candidate) => candidate.scope === 'org')?.id ?? '');
        }
    };
    return { scope, pickScope, chosen, setChosen, connection };
}

/** What the generated part is built from: the card's agent and model on the chosen connection. */
function appliedFields(draft: ExecutorDraft, connection: ProviderConnectionMeta | null): AppliedFields {
    return {
        type: draft.agent,
        provider: connection?.provider ?? null,
        connectionName: connection?.name ?? null,
        baseUrl: connection?.baseUrl ?? null,
        model: draft.model === '' ? null : draft.model,
    };
}

const showConfig = (config: Record<string, unknown>): string => JSON.stringify(config, null, 2);

/**
 * The configuration text is the APPLIED configuration (`appliedExecutorConfig`: the generated part over the member's own
 * keys). It is live both ways: a change to the card's provider, agent or model rewrites the generated part and keeps the
 * member's keys, and a `model` typed into the text moves the card. A save stores `ownExecutorKeys` only.
 */
function useConfigText(row: FormProps['row'], draft: ExecutorDraft, connection: ProviderConnectionMeta | null) {
    const fields = appliedFields(draft, connection);
    const [text, setText] = useState(() => {
        const own = ownExecutorKeys((row?.config ?? {}) as Record<string, unknown>, fields);
        return showConfig(appliedExecutorConfig({ ...fields, own }));
    });
    // The fields the text was last generated for: what a regeneration strips, and a change still owed when it differs.
    const shownFor = useRef(fields);
    const [typing, setTyping] = useState(false);
    const parsed = parseExecutorConfig(text);
    const fieldsKey = JSON.stringify(fields);
    useEffect(() => {
        // Held while the member types (the cursor would jump) or the text is not valid JSON; owed until then.
        if (typing || !parsed.ok || JSON.stringify(shownFor.current) === fieldsKey) return;
        const own = ownExecutorKeys(parsed.value, fields, shownFor.current);
        shownFor.current = fields;
        const next = appliedExecutorConfig({ ...fields, own });
        if (JSON.stringify(next) !== JSON.stringify(parsed.value)) setText(showConfig(next));
    }, [fieldsKey, typing, parsed.ok]);
    const edit = (next: string) => {
        setText(next);
        const result = parseExecutorConfig(next);
        if (result.ok && typeof result.value.model === 'string' && result.value.model !== draft.model) {
            draft.setModel(result.value.model);
        }
    };
    const reset = () => {
        shownFor.current = fields;
        setText(showConfig(appliedExecutorConfig({ ...fields, own: {} })));
    };
    /** The member's own keys: what a save stores, the generated part of every connection it has shown taken off. */
    const own = (previous: AppliedFields[]) =>
        parsed.ok ? ownExecutorKeys(parsed.value, fields, shownFor.current, ...previous) : null;
    return { text, setText, parsed, edit, reset, own, setTyping };
}

/** What an edit's draft starts from: the row's agent and name, and the model its configuration names. */
function executorStart(row: FormProps['row']): ExecutorStart | undefined {
    if (row === null) return undefined;
    const { model } = row.config as { model?: unknown };
    return { agent: row.type as ExecutorType, model: typeof model === 'string' ? model : null, name: row.name };
}

function ExecutorProviderPicker({
    connections,
    connection,
    scope,
    agent,
    chosen,
    onChange,
}: {
    connections: readonly ProviderConnectionMeta[];
    connection: ProviderConnectionMeta | null;
    scope: ProviderConnectionScope;
    agent: ExecutorType;
    chosen: string;
    onChange: (id: string) => void;
}) {
    const explanation = connection ? cantRunExplanation(connection) : null;
    return (
        <div className="picker-field">
            <span className="model-label">Provider</span>
            <SearchSelect
                field="Provider"
                icon="key"
                valueLabel={connection ? connection.name : 'Choose a provider'}
                value={chosen}
                options={connectionRows(connections, scope, agent)}
                variant="form"
                onChange={onChange}
            />
            {explanation ? <StateNote state="error">{explanation}</StateNote> : null}
        </div>
    );
}

/** What the executor is good for, in its owner's words: people and tasks choose by it. */
function ExecutorDescriptionField({
    ids,
    value,
    onChange,
}: {
    ids: string;
    value: string;
    onChange: (next: string) => void;
}) {
    return (
        <div className="picker-field">
            <label htmlFor={`${ids}-description`}>Description</label>
            <input
                id={`${ids}-description`}
                className="field"
                type="text"
                value={value}
                maxLength={EXECUTOR_DESCRIPTION_LIMIT}
                aria-describedby={`${ids}-description-help`}
                onChange={(event) => onChange(event.target.value)}
            />
            <p id={`${ids}-description-help`} className="picker-help">
                Optional. What it is good for, such as “Fast and cheap, good for reviews”. Everyone who can use the
                executor sees it, and tasks read it to choose one.
            </p>
        </div>
    );
}

function ExecutorForm(props: FormProps) {
    const { ids, connections, session, workspace, admin, lists, row, onClose, onSaved } = props;
    const isEdit = row !== null;
    const { scope, pickScope, chosen, setChosen, connection } = useProviderChoice(props);
    const models = useConnectionModels(connection?.id ?? null);
    const draft = useExecutorDraft(
        connection?.provider ?? 'anthropic',
        listedModels(models.models),
        executorStart(row)
    );
    const config = useConfigText(row, draft, connection);
    // The connection the row ran on when opened: a switch must not freeze its generated slots into the own keys.
    const previousFields = useMemo(() => {
        const was = connections.find((candidate) => candidate.id === row?.providerConnectionId);
        return row && was ? [appliedFields(draft, was)] : [];
    }, []);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const [description, setDescription] = useState(row?.description ?? '');

    const existing = (scope === 'org' ? lists.org : lists.personal) ?? [];
    const reason = saveReason({
        name: draft.name,
        existing,
        editingName: row?.name ?? null,
        connection,
        scope,
        agent: draft.agent,
        jsonOk: config.parsed.ok,
        model: draft.model,
    });
    const nameError = draft.name.trim() === '' ? null : validateExecutorName(draft.name, existing, row?.name ?? null);

    const save = async () => {
        const own = config.own(previousFields);
        if (reason !== null || busy || own === null || connection === null) return;
        const valid = validExecutor({ draft, config: own, row, scope, connection, description });
        setBusy(true);
        setFailure(null);
        const message = await writeExecutor({ scope, row, lists, valid, saveExecutors: workspace.saveExecutors });
        setBusy(false);
        setFailure(message);
        if (message) return;
        onSaved(executorSavedMessage(valid.name, isEdit));
        onClose();
    };

    return (
        <>
            <ExecutorProviderPicker
                {...{ connections, connection, scope, chosen }}
                agent={draft.agent}
                onChange={setChosen}
            />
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
                wait={cardWait(connection, models.models?.state === 'loading')}
                isDefault={false}
                nameError={nameError}
            />
            <ExecutorDescriptionField ids={ids} value={description} onChange={setDescription} />
            <AppliedConfigEditor
                ids={ids}
                agent={draft.agent}
                scope={scope}
                text={config.text}
                parsed={config.parsed}
                onText={config.edit}
                onFormat={config.setText}
                onReset={config.reset}
                onTyping={config.setTyping}
            />
            <SaveFailure message={failure} />
            <DialogActions
                ids={ids}
                reason={reason}
                // The name's own error already says so beside the field.
                hideHint={reason !== null && reason === nameError}
                busy={busy || workspace.saving}
                primary={isEdit ? 'Save changes' : 'Add executor'}
                busyLabel="Saving…"
                onCancel={onClose}
                onPrimary={() => void save()}
            />
        </>
    );
}

/** The provider's own model list, when its read came back with one. */
const listedModels = (read: ConnectionModels | null): readonly string[] | undefined =>
    read?.state === 'listed' ? read.models : undefined;

/** Why the card is inert: no provider yet, or its models still loading; null once it may be edited. */
const cardWait = (connection: ProviderConnectionMeta | null, loading: boolean): string | null => {
    if (connection === null) return 'Choose a provider first.';
    return loading ? 'Loading the models from the provider…' : null;
};
