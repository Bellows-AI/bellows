import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useAttachmentLimits, useAttachments } from '../api/useAttachments.js';
import type { QueueTaskInput } from '../api/taskWrites.js';
import { AttachmentDropZone } from '../components/AttachmentDropZone.js';
import { attachmentHandlers } from './AttachmentPicker.js';
import { ChatInput, type ChatInputSend } from './ChatInput.js';
import { type ComposerDraftInput, type ComposerDraftStore, TASK_SCOPE } from '../composer-draft.js';
import { withDraftReturn } from '../components/DraftReturnBanner.js';
import { BranchCombobox } from '../components/BranchCombobox.js';
import { Icon } from '../components/Icon.js';
import { RepoCombobox } from '../components/RepoCombobox.js';
import { SearchSelect } from '../components/SearchSelect.js';
import { ModelCombobox, useModelChoices, useStaleModelReset } from '../components/ModelCombobox.js';
import { SlashSkillMenu, useSlashMenu } from '../components/SlashSkillMenu.js';
import {
    COMMAND_LIMIT_TEXT,
    type RepoOption,
    type StartBlocker,
    blockerTone,
    commandCount,
    commandNearLimit,
    commandTooLong,
    NO_REPO_CHOICE,
    NO_REPO_LABEL,
    repoReadiness,
    startBlocker,
} from '../task-composer.js';
import { useComposerDraft } from '../use-composer-draft.js';
import {
    executorChoiceId,
    executorChoiceOf,
    type ComposerExecutorOption,
    type ExecutorChoice,
} from '../workspace/executors.js';

/** The prompt's placeholder example: a skill invocation on a ticket. */
const PROMPT_PLACEHOLDER = '/factory-fix TICKET-XXX';
const skillExample = (): string => PROMPT_PLACEHOLDER;

/** The ids Start's `aria-describedby` points at: the readiness banner, or the quiet status text. */
const READINESS_ID = 'composer-readiness';
const BLOCKER_ID = 'composer-blocker';
const PROMPT_ID = 'composer-prompt';

type Update = (patch: Partial<ComposerDraftInput>) => void;

const REPO_HELP = 'The codebase the task runs in. The agent works on a copy of this repository.';
const EXECUTOR_HELP = 'The configured agent environment that runs the task. Its type decides which runner is used.';

/** The executor chip's value: the chosen profile, else the blocker. */
const executorLabelOf = (executor: string): string => (executor === '' ? 'No executor configured' : executor);

/**
 * The Model chip beside the executor: Default is the executor's own model and sends nothing. The agent never
 * changes here; the offered models are its provider's.
 */
function ComposerModelChip({
    executors,
    state,
    update,
}: {
    executors: readonly ComposerExecutorOption[];
    state: ComposerDraftInput;
    update: Update;
}) {
    const { executor, executorScope } = state;
    const profile = executors.find((option) => option.name === executor && option.scope === executorScope);
    // A profile that selects a connection offers that connection's models; the rest offer typing only.
    const choices = useModelChoices(profile?.type ?? null, profile?.connection ?? null);
    const { models, note, pick } = choices;
    // A model picked under the previous executor's connection does not follow a switch to one that does not list it.
    useStaleModelReset(choices, state.model, () => update({ model: '' }));
    return (
        <div className="composer-context-item">
            <ModelCombobox
                value={state.model}
                defaultLabel="Default"
                models={models}
                note={note}
                onChange={(model) => update({ model: pick(model) })}
            />
        </div>
    );
}

/**
 * The context chips (issue 571): Repository, Executor and Model as compact borderless triggers
 * in the surface's toolbar, each showing its glyph and selected value. The accessible name
 * is the field and that value (label in name), the full value also its title and its menu. A missing executor is a
 * blocker, said by the readiness banner; its trigger only wears the stop lamp's edge.
 */
function ComposerContextRow({
    executors,
    state,
    update,
}: {
    executors: readonly ComposerExecutorOption[];
    state: ComposerDraftInput;
    update: Update;
}) {
    const { repo, executor } = state;
    const executorLabel = executorLabelOf(executor);
    const executorMissing = executor === '';
    return (
        <div className="composer-context">
            <div className="composer-context-item">
                {/* Reporting upward is the reporting effect's job — one path. */}
                <RepoCombobox
                    value={repo}
                    help={REPO_HELP}
                    none={{ value: NO_REPO_CHOICE, label: NO_REPO_LABEL }}
                    onChange={(next) => update({ repo: next, repoTouched: true })}
                />
            </div>
            {repo === NO_REPO_CHOICE ? null : (
                <div className="composer-context-item">
                    <BranchCombobox
                        repo={repo}
                        value={state.baseBranch}
                        onChange={(baseBranch) => update({ baseBranch })}
                    />
                </div>
            )}
            <div className="composer-context-item">
                <SearchSelect
                    field="Executor"
                    icon="terminal"
                    valueLabel={executorLabel}
                    value={executorChoiceId({ scope: state.executorScope, name: executor })}
                    options={executors.map((candidate) => ({
                        value: executorChoiceId(candidate),
                        label: `${candidate.name}${candidate.scope === 'org' ? ' — organization' : ''}`,
                    }))}
                    help={EXECUTOR_HELP}
                    disabled={executors.length === 0}
                    missing={executorMissing}
                    onChange={(next) => {
                        const choice = executorChoiceOf(next);
                        if (choice) update({ executor: choice.name, executorScope: choice.scope });
                    }}
                />
            </div>
            <ComposerModelChip executors={executors} state={state} update={update} />
        </div>
    );
}

/** The quiet status line beside Start — only for the blockers that never raise a banner. */
function describeQuietBlocker(blocker: StartBlocker | null): string | null {
    switch (blocker) {
        case 'in-flight':
            return 'Starting the task…';
        case 'files-uploading':
            return 'Wait for the files to finish uploading.';
        case 'files-failed':
            return 'Remove or retry the failed files to continue.';
        default:
            return null;
    }
}

/** A `banner-bad` readiness blocker: the lamp's glyph, what is wrong, and what to do. */
function BadBanner({ title, children }: { title: string; children: ReactNode }) {
    return (
        <div className="banner-bad" id={READINESS_ID}>
            <Icon name="alert-circle" size={24} />
            <div>
                <p className="banner-title">{title}</p>
                <p>{children}</p>
            </div>
        </div>
    );
}

/**
 * The readiness banner for the blockers worth one (`blockerTone`): `banner-bad` for what the member
 * must go and fix, with the way to fix it where one exists. One at a time, the one `startBlocker` picked.
 */
function ReadinessBanner({ blocker }: { blocker: StartBlocker | null }) {
    switch (blocker) {
        case 'no-repos':
            return (
                <BadBanner title="No repositories tracked">
                    Track a repository in Settings to run a task.{' '}
                    <Link to={withDraftReturn('/settings/repos')}>Go to Repositories</Link>
                </BadBanner>
            );
        case 'repo-required':
            return (
                <BadBanner title="No repository selected">Choose a tracked repository to run this task in.</BadBanner>
            );
        case 'missing-executor':
            return (
                <BadBanner title="No executor configured">
                    Add one to run tasks.{' '}
                    <Link to={withDraftReturn('/settings/providers')}>Add an executor in Settings</Link>
                </BadBanner>
            );
        case 'too-long':
            return (
                <BadBanner title="Request too long">
                    Shorten the request to {COMMAND_LIMIT_TEXT} characters or fewer to continue.
                </BadBanner>
            );
        default:
            return null;
    }
}

/**
 * The round arrow Start, and quiet status text for an empty prompt or a launch in flight.
 * Start's `aria-describedby` names whichever of that text or the readiness banner is saying why
 * it is dark; a ready launch says nothing — the chips already show what will run.
 */
function composerLaunch(
    blocker: StartBlocker | null,
    sending: boolean,
    onStart: () => void
): { send: ChatInputSend; status: ReactNode } {
    const tone = blockerTone(blocker);
    const describedBy = tone === 'quiet' ? BLOCKER_ID : tone === null ? undefined : READINESS_ID;
    return {
        send: { label: 'Start task', disabled: blocker !== null, busy: sending, describedBy, onSend: onStart },
        // Mounted even when silent — a live region can only announce a change it survives — so
        // the reason Start is dark reaches a screen reader the moment it appears.
        status: (
            <span className="composer-blocker" id={BLOCKER_ID} role="status">
                {describeQuietBlocker(blocker)}
            </span>
        ),
    };
}

/**
 * What a restored draft lost while the member was away (F1): a dismissible `banner-info`, one
 * line per choice that no longer exists. The request text is never among them.
 */
function RestoredNotices({ notices, onDismiss }: { notices: readonly string[]; onDismiss: () => void }) {
    if (notices.length === 0) return null;
    return (
        <div className="banner-info composer-notices">
            <Icon name="info" size={24} />
            <div className="composer-notices-body">
                <p className="banner-title">Your draft is back</p>
                {notices.map((notice) => (
                    <p key={notice}>{notice}</p>
                ))}
            </div>
            <button type="button" className="composer-notices-dismiss" aria-label="Dismiss" onClick={onDismiss}>
                <Icon name="x" />
            </button>
        </div>
    );
}

/** A list the composer waits on has not answered: say why, or that it is still coming. */
function ListPending({ loading, error, onRetry }: { loading: string; error: string | null; onRetry: () => void }) {
    return (
        <section className="panel">
            {error !== null ? (
                <p className="muted">
                    {error}{' '}
                    <button type="button" className="chat-resume" onClick={onRetry}>
                        Retry
                    </button>
                </p>
            ) : (
                <p className="muted">{loading}</p>
            )}
        </section>
    );
}

/**
 * The guided new-task composer, the default right pane of the tasks area.
 *
 * Props in, markup out — every fetch lives in the hooks the pages own (`useWorkspace`, `useJobs`), and the held draft arrives as the store the page reads, so this panel is
 * testable in the offline suite: `renderToStaticMarkup` runs no effects, the page hands it
 * finished props and the suite asserts markup.
 *
 * One prompt surface (issue 571): the request, then a row of context chips (repository, executor,
 * model) with the launch actions at its far end, then — only when there is something to say —
 * the banner for what blocks Start. The repository may deliberately be absent; executor
 * may not, because its profile type chooses the runner. The draft's state and effects live in
 * `use-composer-draft.ts`; the pure layer beneath — the blocker matrix and draft
 * shapes — in `task-composer.ts`.
 */
export function TaskComposer({
    repos,
    reposError,
    onRetryRepos,
    workspaceLoaded,
    workspaceError,
    onRetryWorkspace,
    executors,
    defaultExecutor,
    actionError,
    sending,
    onSend,
    onRepoChange,
    draftStore,
    inline = false,
    placeholderFor = skillExample,
    starters,
}: {
    /**
     * The tracked repositories. Null until the list is confirmed — "not known" is a different
     * sentence from "known empty", and merging them would blame the member for a request that
     * never landed.
     */
    repos: readonly RepoOption[] | null;
    /** Why `repos` is null, when it is. */
    reposError: string | null;
    onRetryRepos: () => void;
    /** False until the executor lists have answered. */
    workspaceLoaded: boolean;
    workspaceError: string | null;
    onRetryWorkspace: () => void;
    executors: readonly ComposerExecutorOption[];
    /** The poll's resolved default executor (issue 391), or null when nothing is selectable. */
    defaultExecutor: ExecutorChoice | null;
    /** Why the last start did not queue anything. Said in place, as an alert, never silently. */
    actionError: string | null;
    sending: boolean;
    onSend: (input: QueueTaskInput) => Promise<string | null>;
    /**
     * Reports the chosen repository upward, so the page can follow it. Optional — the panel is testable without it.
     */
    onRepoChange?: (repo: string | null) => void;
    /** The shell's held draft (F1): read once at mount, written on every change, cleared on launch. */
    draftStore: ComposerDraftStore;
    /** Set where the composer sits inside a page's column (Ready), not filling a page of its own. */
    inline?: boolean;
    /** The prompt's placeholder for the chosen repository ('' when none); absent, the skill example. */
    placeholderFor?: (repo: string) => string;
    /** Prompts the caller offers right under the field, above the control bar. */
    starters?: ReactNode;
}) {
    const limits = useAttachmentLimits();
    const frozen = sending || draftStore.submits[TASK_SCOPE] !== undefined;
    const files = useAttachments({ draft: draftStore.files, update: draftStore.updateTaskFiles }, limits, frozen);
    const dropAndPaste = attachmentHandlers(limits !== null, files.add);
    const composer = useComposerDraft({
        repos,
        executors,
        executorsLoaded: workspaceLoaded,
        defaultExecutor,
        onRepoChange,
        sending,
        onSend,
        draftStore,
        files,
    });
    const { state, update } = composer;
    const slash = useSlashMenu({
        text: state.draft,
        setText: (draft) => update({ draft }),
        repoSkills: composer.repoSkills,
        disabled: frozen,
    });
    // Null while the list has not answered: that screen is the loading/error state, never the
    // "no repositories tracked" verdict.
    const readiness = repos === null ? undefined : repoReadiness(state.repo, repos);

    const promptTooLong = commandTooLong(state.draft);
    const nearLimit = commandNearLimit(state.draft);
    const blocker = startBlocker({
        sending: frozen,
        executorMissing: state.executor === '',
        promptEmpty: state.draft.trim() === '',
        promptTooLong,
        ...(readiness !== undefined ? { repoReadiness: readiness } : {}),
        files: files.blocker,
    });
    // The one path both the button and Ctrl/⌘+Enter walk — the shortcut is documentation of the
    // button, never a bypass. An empty prompt is the missing task itself; the visible blocker says so.
    const attemptStart = () => {
        if (blocker === null) void composer.send();
    };

    if (!workspaceLoaded) {
        return <ListPending loading="Loading your workspace…" error={workspaceError} onRetry={onRetryWorkspace} />;
    }
    if (repos === null) {
        return <ListPending loading="Loading repositories…" error={reposError} onRetry={onRetryRepos} />;
    }

    const launch = composerLaunch(blocker, frozen, attemptStart);
    return (
        // The whole page takes dropped files, not only the input.
        <AttachmentDropZone
            className={['composer task-compose', inline && 'task-compose-inline'].filter(Boolean).join(' ')}
            accepts={() => limits !== null}
            onFiles={files.add}
        >
            {/* biome-ignore lint/a11y/noStaticElementInteractions: the launch shortcut is a composer-wide keystroke surface — a member tabbed into any field of the guided form (prompt, selects) presses Ctrl/⌘+Enter and gets exactly what the Start button would have given them, so the handler must sit above every control rather than on each one */}
            <div
                className="task-compose-body"
                onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) attemptStart();
                }}
            >
                {actionError !== null ? (
                    <p className="status" role="alert">
                        {actionError}
                    </p>
                ) : null}
                <RestoredNotices notices={composer.notices} onDismiss={composer.dismissNotices} />
                <ChatInput
                    id={PROMPT_ID}
                    label="What should the agent do?"
                    placeholder={placeholderFor(state.repo)}
                    value={state.draft}
                    readOnly={frozen}
                    onChange={(e) => {
                        update({ draft: e.target.value });
                        slash.onTextChange(e.target);
                    }}
                    fieldProps={{
                        'aria-describedby': nearLimit ? 'composer-prompt-count' : undefined,
                        'aria-invalid': promptTooLong || undefined,
                        ...dropAndPaste,
                        ...slash.fieldProps,
                    }}
                    files={files}
                    limits={limits}
                    controls={<ComposerContextRow executors={executors} state={state} update={update} />}
                    send={launch.send}
                    status={launch.status}
                >
                    {slash.menu === null ? null : <SlashSkillMenu {...slash.menu} />}
                    {nearLimit ? (
                        <p
                            className={promptTooLong ? 'composer-counter is-over' : 'composer-counter'}
                            id="composer-prompt-count"
                        >
                            {commandCount(state.draft)}
                        </p>
                    ) : null}
                    {starters}
                </ChatInput>
                <ReadinessBanner blocker={blocker} />
            </div>
        </AttachmentDropZone>
    );
}
