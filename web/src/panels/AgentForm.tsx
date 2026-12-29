import { AGENT_MAX_REPOS } from '@factory-ai/core/contract';
import { type ReactNode, useEffect, useId, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
    type AgentDraft,
    clientProblems,
    fieldOfCode,
    type FieldId,
    isDirty,
    type Problems,
    slugOf,
    writeOf,
} from '../agents/agent-draft.js';
import { createAgent, replaceAgent } from '../api/agents.js';
import { useRepoSkills } from '../api/useRepoSkills.js';
import type { trackedRepos } from '../api/useRepos.js';
import { useWorkflows, type WorkflowChoice } from '../api/useWorkflows.js';
import { BranchCombobox } from '../components/BranchCombobox.js';
import { Icon } from '../components/Icon.js';
import { ModelCombobox, useModelChoices, useStaleModelReset } from '../components/ModelCombobox.js';
import { RepoCombobox } from '../components/RepoCombobox.js';
import { ScrollRegion } from '../components/ScrollRegion.js';
import { SearchSelect } from '../components/SearchSelect.js';
import { StateNote } from '../components/StateNote.js';
import { useGuardedDraft } from '../components/UnsavedChangesDialog.js';
import { composerExecutorOptions, executorTypeLabel } from '../workspace/executors.js';
import { AgentParamsEditor } from './AgentParamsEditor.js';
import { AgentPreview } from './AgentPreview.js';

/**
 * The create and edit form of an agent: every write field, the composer's pickers, the client's cheap checks before a
 * request and each server refusal under the field it belongs to. A read-only form (a member) disables every field.
 */

const SAVED_PATH = '/settings/agents';
// The settings layout re-arms its blocker from state once the draft reports clean; one short tick lets it release.
const RELEASE_MS = 50;

/** One field problem, directly under its field; nothing when there is none. */
function Problem({ text }: { text: string | undefined }) {
    return text === undefined ? null : <StateNote state="error">{text}</StateNote>;
}

/** A labelled text-like field with its help and its problem directly beneath. */
function Field({
    label,
    help,
    error,
    children,
}: {
    label: string;
    help?: string;
    error: string | undefined;
    children: (id: string) => ReactNode;
}) {
    const id = useId();
    return (
        <div className="picker-field">
            <label htmlFor={id}>{label}</label>
            {children(id)}
            {help === undefined ? null : <p className="picker-help">{help}</p>}
            {error === undefined ? null : <StateNote state="error">{error}</StateNote>}
        </div>
    );
}

/** A checklist of names: each a switch-less checkbox; a saved name missing from the list stays listed. */
function Checklist({
    label,
    names,
    checked,
    isLocked,
    onToggle,
}: {
    label: string;
    names: readonly string[];
    checked: readonly string[];
    isLocked: (name: string) => boolean;
    onToggle: (name: string, on: boolean) => void;
}) {
    return (
        <ScrollRegion className="agent-checklist" aria-label={label}>
            {names.map((name) => (
                <label className="settings-toggle" key={name}>
                    <input
                        type="checkbox"
                        checked={checked.includes(name)}
                        disabled={isLocked(name)}
                        onChange={(event) => onToggle(name, event.target.checked)}
                    />
                    {name}
                </label>
            ))}
        </ScrollRegion>
    );
}

function WorkflowSection({
    draft,
    workflows,
    read,
    chosen,
    workflowParams,
    problem,
    update,
}: {
    draft: AgentDraft;
    workflows: readonly WorkflowChoice[];
    read: { workflows: WorkflowChoice[] | null; error: string | null };
    chosen: WorkflowChoice | null;
    workflowParams: readonly string[] | null;
    problem: string | undefined;
    update: (patch: Partial<AgentDraft>) => void;
}) {
    const pickWorkflow = (id: string) => {
        const workflow = workflows.find((row) => row.id === id);
        update(
            workflow === undefined
                ? { workflowId: '', paramMap: {} }
                : {
                      workflowId: workflow.id,
                      paramMap: Object.fromEntries(workflow.params.map((param) => [param.name, ''])),
                  }
        );
    };
    const missing = read.workflows !== null && draft.workflowId !== '' && chosen === null;
    return (
        <section className="panel">
            <h2>Workflow</h2>
            <div className="picker-field">
                <span className="model-label">Workflow</span>
                <SearchSelect
                    field="Workflow"
                    icon="git-branch"
                    variant="form"
                    valueLabel={chosen?.name ?? (draft.workflowId === '' ? 'No workflow' : draft.workflowId)}
                    value={draft.workflowId}
                    options={[
                        { value: '', label: 'No workflow' },
                        ...workflows.map((workflow) => ({ value: workflow.id, label: workflow.name })),
                    ]}
                    onChange={pickWorkflow}
                />
            </div>
            {read.error === null ? null : <StateNote state="error">{read.error}</StateNote>}
            {missing ? (
                <StateNote state="error">This workflow is not in the organization's list any more.</StateNote>
            ) : null}
            {problem === undefined ? null : <StateNote state="error">{problem}</StateNote>}
            {(workflowParams ?? []).map((name) => (
                <Field
                    key={name}
                    label={`Workflow parameter ${name}`}
                    help="A value, or {{param.name}} to use an agent parameter."
                    error={undefined}
                >
                    {(id) => (
                        <input
                            id={id}
                            className="field"
                            type="text"
                            value={draft.paramMap[name] ?? ''}
                            onChange={(event) =>
                                update({ paramMap: { ...draft.paramMap, [name]: event.target.value } })
                            }
                        />
                    )}
                </Field>
            ))}
        </section>
    );
}

type Update = (patch: Partial<AgentDraft>) => void;

/** Whether the agent's runs may write outside their own checkout. A read-only agent keeps no workflow: its steps publish. */
function AccessSection({ draft, update }: { draft: AgentDraft; update: Update }) {
    const readOnly = draft.access === 'read';
    return (
        <section className="panel">
            <h2>Access</h2>
            <label className="settings-toggle">
                <input
                    type="checkbox"
                    checked={readOnly}
                    onChange={(event) =>
                        update(
                            event.target.checked
                                ? { access: 'read', workflowId: '', paramMap: {} }
                                : { access: 'write' }
                        )
                    }
                />
                Read-only
            </label>
            <p className="muted">
                {readOnly
                    ? 'Tasks read the repository and GitHub and write nothing outside their own checkout: no push or pull request, connection, gate, workflow or environment variable. They use the executor’s provider and model. The MCP servers, headers, permissions and other settings of the executor do not apply.'
                    : 'Tasks may push a branch, open a pull request and use the connections you delegate.'}
            </p>
        </section>
    );
}

/** What the settings page read for the form: the organization's executors and the tracked repositories. */
export type OrgExecutorRows = Parameters<typeof composerExecutorOptions>[1];
export type TrackedRepos = ReturnType<typeof trackedRepos>;

/** Name, slug, description, the prompt template and its declared parameters. */
function BasicsSection({
    draft,
    problems,
    disabled,
    update,
}: {
    draft: AgentDraft;
    problems: Problems;
    disabled: boolean;
    update: Update;
}) {
    const onName = (name: string) => update(draft.slugTouched ? { name } : { name, slug: slugOf(name) });
    return (
        <>
            <section className="panel">
                <h2>Basics</h2>
                <Field label="Name" error={problems.name}>
                    {(id) => (
                        <input
                            id={id}
                            className="field"
                            type="text"
                            value={draft.name}
                            onChange={(event) => onName(event.target.value)}
                        />
                    )}
                </Field>
                <Field
                    label="Slug"
                    help="The agent's short address: lowercase letters, digits and hyphens."
                    error={problems.slug}
                >
                    {(id) => (
                        <input
                            id={id}
                            className="field"
                            type="text"
                            value={draft.slug}
                            onChange={(event) => update({ slug: event.target.value, slugTouched: true })}
                        />
                    )}
                </Field>
                <Field label="Description" error={problems.description}>
                    {(id) => (
                        <input
                            id={id}
                            className="field"
                            type="text"
                            value={draft.description}
                            onChange={(event) => update({ description: event.target.value })}
                        />
                    )}
                </Field>
            </section>
            <section className="panel">
                <h2>Prompt</h2>
                <Field
                    label="Prompt template"
                    help="Write {{param.name}} where a declared parameter goes."
                    error={problems.promptTemplate}
                >
                    {(id) => (
                        <textarea
                            id={id}
                            className="field"
                            rows={8}
                            value={draft.promptTemplate}
                            onChange={(event) => update({ promptTemplate: event.target.value })}
                        />
                    )}
                </Field>
                <AgentParamsEditor
                    params={draft.params}
                    disabled={disabled}
                    error={problems.params}
                    onChange={(params) => update({ params })}
                />
            </section>
        </>
    );
}

/** The skills to pick: a list, or one muted line once the read answered with none. A loading, failed, partial or
 * unasked read is never "none". */
function SkillsField({
    names,
    checked,
    read,
    problem,
    onToggle,
}: {
    names: readonly string[];
    checked: readonly string[];
    read: ReturnType<typeof useRepoSkills>;
    problem: string | undefined;
    onToggle: (name: string, on: boolean) => void;
}) {
    // Confirmed empty: the read answered and said nothing was left out. A partial answer is not "none".
    const confirmedEmpty = read.status === 'ready' && read.repoError === null && read.unreadable.length === 0;
    return (
        <fieldset className="picker-field">
            <legend>Skills</legend>
            {names.length > 0 ? (
                <Checklist label="Skills" names={names} checked={checked} isLocked={() => false} onToggle={onToggle} />
            ) : null}
            {names.length === 0 && confirmedEmpty ? <p className="picker-help">No skills yet.</p> : null}
            {read.status === 'ready' && read.repoError !== null ? (
                <StateNote state="error">Skills in the repository could not be read: {read.repoError}</StateNote>
            ) : null}
            {read.status === 'ready' && read.unreadable.length > 0 ? (
                <StateNote state="error">Could not read these skills: {read.unreadable.join(', ')}</StateNote>
            ) : null}
            {read.status === 'loading' ? <StateNote state="loading">Loading skills…</StateNote> : null}
            {read.error === null ? null : <StateNote state="error">{read.error}</StateNote>}
            <Problem text={problem} />
        </fieldset>
    );
}

/** Repositories, default repository and branch, executor, runtime, model and skills. */
function RunsSection({
    draft,
    problems,
    orgExecutors,
    tracked,
    update,
}: {
    draft: AgentDraft;
    problems: Problems;
    orgExecutors: OrgExecutorRows;
    tracked: TrackedRepos;
    update: Update;
}) {
    const executors = composerExecutorOptions([], orgExecutors);
    const profile = executors.find((option) => option.name === draft.executor) ?? null;
    const modelChoices = useModelChoices(profile?.type ?? null, profile?.connection ?? null);
    // A saved model is only judged after the user moves this form to another executor: the connection resolving for
    // the loaded draft (the workspace read lands after the agent read) is hydration, never a fresh pick.
    const [executorPicked, setExecutorPicked] = useState(false);
    useStaleModelReset(modelChoices, executorPicked ? draft.model : '', () => update({ model: '' }));
    const skillsRead = useRepoSkills(
        draft.repo,
        draft.baseBranch,
        { name: draft.executor, scope: 'org' },
        draft.repo !== '' && draft.executor !== ''
    );
    const skillNames = [...new Set([...skillsRead.skills.map((s) => s.name), ...draft.skills])];
    const atLimit = draft.repos.length >= AGENT_MAX_REPOS;
    const addRepo = (name: string) => {
        if (name === '' || draft.repos.includes(name)) return;
        update({ repos: [...draft.repos, name] });
    };
    const removeRepo = (name: string) => {
        const next = draft.repos.filter((repo) => repo !== name);
        update({ repos: next, repo: next.includes(draft.repo) ? draft.repo : '' });
    };
    return (
        <section className="panel">
            <h2>Where it runs</h2>
            <fieldset className="picker-field">
                <legend>Repositories</legend>
                {draft.repos.length === 0 ? null : (
                    <ul className="agent-repo-chips" aria-label="Chosen repositories">
                        {draft.repos.map((name) => (
                            <li key={name} className="inbox-chip">
                                {name}
                                <button
                                    type="button"
                                    className="agent-repo-remove"
                                    aria-label={`Remove ${name}`}
                                    onClick={() => removeRepo(name)}
                                >
                                    <Icon name="x" size={14} />
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
                <RepoCombobox
                    field="Add repository"
                    variant="form"
                    value=""
                    disabled={atLimit}
                    isLocked={(name) => draft.repos.includes(name)}
                    onChange={addRepo}
                />
                {tracked.error === null ? null : <StateNote state="error">{tracked.error}</StateNote>}
                <p className="picker-help">
                    {atLimit
                        ? `At the limit of ${AGENT_MAX_REPOS}. Remove one to add another.`
                        : `The agent may use only these. At most ${AGENT_MAX_REPOS}.`}
                </p>
                <Problem text={problems.repos} />
            </fieldset>
            <div className="picker-field">
                <span className="model-label">Default repository</span>
                <SearchSelect
                    field="Default repository"
                    icon="repo"
                    variant="form"
                    valueLabel={draft.repo === '' ? 'Select a repository' : draft.repo}
                    value={draft.repo}
                    options={draft.repos.map((repo) => ({ value: repo, label: repo }))}
                    onChange={(repo) => update({ repo })}
                />
                <Problem text={problems.repo} />
            </div>
            <div className="picker-field">
                <span className="model-label">Base branch</span>
                <BranchCombobox
                    variant="form"
                    repo={draft.repo}
                    value={draft.baseBranch}
                    onChange={(baseBranch) => update({ baseBranch })}
                />
                <Problem text={problems.baseBranch} />
            </div>
            <div className="picker-field">
                <span className="model-label">Executor</span>
                <SearchSelect
                    field="Executor"
                    icon="terminal"
                    variant="form"
                    valueLabel={draft.executor === '' ? 'Select an executor' : draft.executor}
                    value={draft.executor}
                    options={executors.map((option) => ({ value: option.name, label: option.name }))}
                    disabled={executors.length === 0}
                    missing={draft.executor === ''}
                    help="An organization executor. Its type decides the runtime."
                    onChange={(executor) => {
                        setExecutorPicked(true);
                        update({ executor });
                    }}
                />
                <Problem text={problems.executor} />
            </div>
            <div className="picker-field">
                <span className="model-label">Runtime</span>
                <p>{profile === null ? '—' : executorTypeLabel(profile.type)}</p>
            </div>
            <div className="picker-field">
                <ModelCombobox
                    variant="form"
                    value={draft.model}
                    defaultLabel="Executor default"
                    models={modelChoices.models}
                    note={modelChoices.note}
                    onChange={(model) => update({ model: modelChoices.pick(model) })}
                />
            </div>
            <SkillsField
                names={skillNames}
                checked={draft.skills}
                read={skillsRead}
                problem={problems.skills}
                onToggle={(name, on) =>
                    update({ skills: on ? [...draft.skills, name] : draft.skills.filter((s) => s !== name) })
                }
            />
        </section>
    );
}

export function AgentForm({
    agentId,
    initial,
    readOnly,
    orgExecutors,
    tracked,
}: {
    agentId: string | null;
    initial: AgentDraft;
    readOnly: boolean;
    orgExecutors: OrgExecutorRows;
    tracked: TrackedRepos;
}) {
    const navigate = useNavigate();
    const [draft, setDraft] = useState(initial);
    const [problems, setProblems] = useState<Problems>({});
    const [formError, setFormError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [done, setDone] = useState(false);

    const update: Update = (patch) => {
        setDraft((current) => ({ ...current, ...patch }));
        setProblems({});
    };
    const workflows = useWorkflows(null);
    const orgWorkflows = (workflows.workflows ?? []).filter((workflow) => workflow.scope === 'org');
    const chosen = orgWorkflows.find((workflow) => workflow.id === draft.workflowId) ?? null;
    const workflowParams = chosen === null ? null : chosen.params.map((param) => param.name);
    const showWorkflow = draft.access !== 'read' && (draft.workflowId !== '' || orgWorkflows.length > 0);
    const dirty = !done && isDirty(draft, initial);
    const discard = useMemo(
        () => () => {
            setDraft(initial);
            setProblems({});
            setFormError(null);
        },
        [initial]
    );
    useGuardedDraft(
        readOnly
            ? null
            : { id: 'agent-form', label: draft.name === '' ? 'the new agent' : `“${draft.name}”`, dirty, discard }
    );
    useEffect(() => {
        if (!done) return;
        const timer = window.setTimeout(() => navigate(SAVED_PATH), RELEASE_MS);
        return () => window.clearTimeout(timer);
    }, [done, navigate]);

    const save = async () => {
        const found = clientProblems(draft, workflowParams);
        setProblems(found);
        setFormError(null);
        if (Object.keys(found).length > 0) return;
        setBusy(true);
        const write = writeOf(draft);
        const result = agentId === null ? await createAgent(write) : await replaceAgent(agentId, write);
        setBusy(false);
        if (!result.ok) {
            const field: FieldId = fieldOfCode(result.code);
            if (field === 'form') setFormError(result.error);
            else setProblems({ [field]: result.error });
            return;
        }
        setDone(true);
    };

    return (
        <form
            onSubmit={(event) => {
                event.preventDefault();
                void save();
            }}
        >
            <fieldset className="agent-form" disabled={readOnly || busy}>
                {formError === null ? null : <StateNote state="error">{formError}</StateNote>}
                {readOnly ? <p className="muted">Only admins can change agents.</p> : null}
                <BasicsSection draft={draft} problems={problems} disabled={readOnly || busy} update={update} />
                <RunsSection
                    draft={draft}
                    problems={problems}
                    orgExecutors={orgExecutors}
                    tracked={tracked}
                    update={update}
                />
                <AccessSection draft={draft} update={update} />
                {showWorkflow ? (
                    <WorkflowSection
                        draft={draft}
                        workflows={orgWorkflows}
                        read={workflows}
                        chosen={chosen}
                        workflowParams={workflowParams}
                        problem={problems.workflow}
                        update={update}
                    />
                ) : null}
                <section className="panel">
                    <h2>Status</h2>
                    <label className="settings-toggle">
                        <input
                            type="checkbox"
                            checked={draft.enabled}
                            onChange={(event) => update({ enabled: event.target.checked })}
                        />
                        Enabled
                    </label>
                </section>
                <AgentPreview draft={draft} workflowParams={workflowParams} />
                {readOnly ? null : (
                    <div className="picker-actions action-row">
                        <button type="submit" className="primary" disabled={busy}>
                            Save agent
                        </button>
                        <button type="button" className="tertiary" disabled={busy} onClick={() => navigate(SAVED_PATH)}>
                            Cancel
                        </button>
                    </div>
                )}
            </fieldset>
        </form>
    );
}
