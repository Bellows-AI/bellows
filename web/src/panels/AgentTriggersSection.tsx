import {
    AGENT_TRIGGER_PERMISSIONS,
    AGENT_TRIGGER_TARGETS,
    type AgentTriggerView,
    type AgentTriggerWrite,
    type AgentView,
} from '@factory-ai/core/contract';
import { useId, useState } from 'react';
import {
    createTrigger,
    deleteTrigger,
    replaceTrigger,
    TRIGGER_PERMISSION_LABELS,
    TRIGGER_TARGET_LABELS,
    useTriggers,
    writeOfTrigger,
} from '../api/agent-ops.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { RowActions } from '../components/RowActions.js';
import { SearchSelect } from '../components/SearchSelect.js';
import { Skeleton } from '../components/Skeleton.js';
import { StateNote } from '../components/StateNote.js';

const problemOf = (write: AgentTriggerWrite): string | null => {
    if (write.command.trim() === '') return 'Command is required.';
    if (write.repos.length === 0) return 'Pick at least one repository.';
    return null;
};

/** One trigger's form: a new one (`initial` null) starts from the agent's slug and every repository. */
function TriggerForm({
    agent,
    initial,
    readOnly,
    onSaved,
    onCancel,
}: {
    agent: AgentView;
    initial: AgentTriggerView | null;
    readOnly: boolean;
    onSaved: () => void;
    onCancel: () => void;
}) {
    const ids = useId();
    const [draft, setDraft] = useState<AgentTriggerWrite>(
        initial === null
            ? {
                  kind: 'github_comment',
                  on: 'both',
                  repos: [...agent.repos],
                  command: agent.slug,
                  minPermission: 'write',
                  enabled: true,
              }
            : writeOfTrigger(initial)
    );
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);

    const save = async () => {
        if (readOnly) return;
        const problem = problemOf(draft);
        if (problem !== null) {
            setFailure(problem);
            return;
        }
        setBusy(true);
        setFailure(null);
        const result =
            initial === null ? await createTrigger(agent.id, draft) : await replaceTrigger(agent.id, initial.id, draft);
        setBusy(false);
        if (!result.ok) {
            setFailure(result.error);
            return;
        }
        onSaved();
    };

    return (
        <div className="picker-field">
            <fieldset className="picker-field" disabled={busy || readOnly}>
                <div className="picker-field">
                    <label htmlFor={`${ids}-command`}>Command</label>
                    <input
                        id={`${ids}-command`}
                        value={draft.command}
                        onChange={(event) => setDraft({ ...draft, command: event.target.value })}
                    />
                    <p className="picker-help">Comment `@bellows` followed by this word to start the agent.</p>
                </div>
                <SearchSelect
                    field="On"
                    icon="sparkles"
                    variant="form"
                    value={draft.on}
                    valueLabel={TRIGGER_TARGET_LABELS[draft.on]}
                    options={AGENT_TRIGGER_TARGETS.map((target) => ({
                        value: target,
                        label: TRIGGER_TARGET_LABELS[target],
                    }))}
                    onChange={(value) =>
                        setDraft({ ...draft, on: AGENT_TRIGGER_TARGETS.find((target) => target === value) ?? draft.on })
                    }
                />
                <fieldset className="picker-field">
                    <legend>Repositories</legend>
                    {agent.repos.map((name) => (
                        <label key={name} className="settings-toggle">
                            <input
                                type="checkbox"
                                checked={draft.repos.includes(name)}
                                onChange={(event) =>
                                    setDraft({
                                        ...draft,
                                        repos: event.target.checked
                                            ? [...draft.repos, name]
                                            : draft.repos.filter((repo) => repo !== name),
                                    })
                                }
                            />
                            {name}
                        </label>
                    ))}
                </fieldset>
                <SearchSelect
                    field="Minimum permission"
                    icon="sparkles"
                    variant="form"
                    value={draft.minPermission}
                    valueLabel={TRIGGER_PERMISSION_LABELS[draft.minPermission]}
                    options={AGENT_TRIGGER_PERMISSIONS.map((permission) => ({
                        value: permission,
                        label: TRIGGER_PERMISSION_LABELS[permission],
                    }))}
                    help="The commenter's permission on the repository. Anyone below it is ignored without a reply."
                    onChange={(value) =>
                        setDraft({
                            ...draft,
                            minPermission:
                                AGENT_TRIGGER_PERMISSIONS.find((permission) => permission === value) ??
                                draft.minPermission,
                        })
                    }
                />
                <label className="settings-toggle">
                    <input
                        type="checkbox"
                        checked={draft.enabled}
                        onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
                    />
                    Enabled
                </label>
            </fieldset>
            {failure === null ? null : <StateNote state="error">{failure}</StateNote>}
            <div className="picker-actions action-row">
                {readOnly ? null : (
                    <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
                        Save trigger
                    </button>
                )}
                <button type="button" className="tertiary" disabled={busy} onClick={onCancel}>
                    {readOnly ? 'Close' : 'Cancel'}
                </button>
            </div>
        </div>
    );
}

/** The agent's `@bellows` comment triggers. Admins add, edit, switch and delete; members read. */
export function AgentTriggersSection({ agent, canWrite }: { agent: AgentView; canWrite: boolean }) {
    const { list, reload } = useTriggers(agent.id);
    const [editing, setEditing] = useState<{ trigger: AgentTriggerView | null } | null>(null);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [pending, setPending] = useState<AgentTriggerView | null>(null);
    const [deleting, setDeleting] = useState(false);

    const toggle = async (trigger: AgentTriggerView) => {
        setBusyId(trigger.id);
        setNotice(null);
        const result = await replaceTrigger(agent.id, trigger.id, {
            ...writeOfTrigger(trigger),
            enabled: !trigger.enabled,
        });
        setBusyId(null);
        if (!result.ok) {
            setNotice(
                `Could not ${trigger.enabled ? 'disable' : 'enable'} “@bellows ${trigger.command}”: ${result.error}`
            );
            return;
        }
        void reload();
    };

    const confirmDelete = async () => {
        if (pending === null) return;
        setDeleting(true);
        const result = await deleteTrigger(agent.id, pending.id);
        setDeleting(false);
        setPending(null);
        if (!result.ok) {
            setNotice(`Could not delete the trigger: ${result.error}`);
            return;
        }
        void reload();
    };

    return (
        <section className="panel">
            <div className="panel-head">
                <h2>Triggers</h2>
                {canWrite && editing === null ? (
                    <button type="button" className="primary" onClick={() => setEditing({ trigger: null })}>
                        Add trigger
                    </button>
                ) : null}
            </div>
            <p className="muted">
                A comment `@bellows` plus a trigger's command on a pull request or an issue of a listed repository
                starts this agent, when the commenter has the minimum permission.
            </p>
            {notice === null ? null : <StateNote state="error">{notice}</StateNote>}
            {editing === null ? null : (
                <TriggerForm
                    key={editing.trigger?.id ?? 'new'}
                    agent={agent}
                    initial={editing.trigger}
                    readOnly={!canWrite}
                    onCancel={() => setEditing(null)}
                    onSaved={() => {
                        setEditing(null);
                        void reload();
                    }}
                />
            )}
            {list.status === 'loading' ? <Skeleton shape="rows" label="Loading triggers…" /> : null}
            {list.status === 'error' ? (
                <>
                    <StateNote state="error">{list.error}</StateNote>
                    <button type="button" className="tertiary" onClick={() => void reload()}>
                        Refresh
                    </button>
                </>
            ) : null}
            {list.status === 'ok' && list.items.length === 0 ? (
                <StateNote state="empty">No triggers yet.</StateNote>
            ) : null}
            {list.status === 'ok' && list.items.length > 0 ? (
                <table className="data data-compact table-cards" aria-label="Triggers">
                    <thead>
                        <tr>
                            <th scope="col">Command</th>
                            <th scope="col">On</th>
                            <th scope="col">Repositories</th>
                            <th scope="col">Minimum permission</th>
                            <th scope="col">Enabled</th>
                            <th scope="col">Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        {list.items.map((trigger) => (
                            <tr key={trigger.id}>
                                <td data-label="Command" className="cell-wrap">
                                    <span className="mono">@bellows {trigger.command}</span>
                                </td>
                                <td data-label="On">{TRIGGER_TARGET_LABELS[trigger.on]}</td>
                                <td data-label="Repositories" className="cell-wrap">
                                    {trigger.repos.join(', ')}
                                </td>
                                <td data-label="Minimum permission">
                                    {TRIGGER_PERMISSION_LABELS[trigger.minPermission]}
                                </td>
                                <td data-label="Enabled">
                                    <label className="settings-toggle">
                                        <input
                                            type="checkbox"
                                            role="switch"
                                            className="switch"
                                            aria-label={`Enable @bellows ${trigger.command}`}
                                            aria-checked={trigger.enabled}
                                            checked={trigger.enabled}
                                            disabled={!canWrite || busyId !== null}
                                            onChange={() => void toggle(trigger)}
                                        />
                                    </label>
                                </td>
                                <td data-label="Actions">
                                    <RowActions
                                        rowName={`@bellows ${trigger.command}`}
                                        primary={{
                                            label: canWrite ? 'Edit' : 'View',
                                            onSelect: () => setEditing({ trigger }),
                                        }}
                                        actions={
                                            canWrite
                                                ? [
                                                      {
                                                          label: 'Delete',
                                                          danger: true,
                                                          onSelect: () => setPending(trigger),
                                                      },
                                                  ]
                                                : []
                                        }
                                        disabled={busyId !== null}
                                    />
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            ) : null}
            {pending === null ? null : (
                <ConfirmDialog
                    open
                    busy={deleting}
                    title={`Delete “@bellows ${pending.command}”?`}
                    confirmClassName="chat-remove"
                    confirmText="Delete trigger"
                    onClose={() => setPending(null)}
                    onConfirm={() => void confirmDelete()}
                >
                    <p className="muted">A comment with this command stops starting the agent.</p>
                </ConfirmDialog>
            )}
        </section>
    );
}
