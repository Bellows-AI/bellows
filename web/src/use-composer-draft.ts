import { useCallback, useEffect, useRef, useState } from 'react';
import type { QueueTaskInput } from './api/taskWrites.js';
import type { Attachments } from './api/useAttachments.js';
import { type UseRepoSkills, useRepoSkills } from './api/useRepoSkills.js';
import { type ComposerDraftInput, type ComposerDraftStore, TASK_SCOPE } from './composer-draft.js';
import {
    commandTooLong,
    draftIsFresh,
    firstRepo,
    initialComposerState,
    NO_REPO_CHOICE,
    executorUnavailableNotice,
    restoredDraftNotices,
} from './task-composer.js';
import { builtinSkillsIn, hasSlashToken } from './slash-skills.js';
import { selectionExists, type ComposerExecutorOption, type ExecutorChoice } from './workspace/executors.js';

type Repos = readonly { owner: string; name: string }[] | null;
/** The combined options, both scopes, as `composerExecutorOptions` builds them. */
type Executors = readonly ComposerExecutorOption[];
type Update = (patch: Partial<ComposerDraftInput>) => void;

/**
 * Everything the composer's draft owns: the state, the effects that keep it consistent with the
 * workspace lists as they arrive, and the values Start needs — kept out of
 * `TaskComposer` so the component itself stays a render layer over this.
 */
export interface ComposerDraft {
    /** The member's input, the same shape the shell's store holds. */
    state: ComposerDraftInput;
    update: Update;
    /** Whether this composer holds nothing a fresh one would not — Discard is offered otherwise. */
    fresh: boolean;
    /** Back to the fresh composer, and the held draft with it. */
    discard: () => void;
    /** A request from this draft is in flight: every field and file is frozen. */
    locked: boolean;
    /** What a restored draft lost while the member was away; empty until there is something to say. */
    notices: string[];
    dismissNotices: () => void;
    send: () => Promise<void>;
    /** The skills the prompt's `/` menu offers for the chosen repository and branch. */
    repoSkills: UseRepoSkills;
}

/**
 * The effects that keep the draft honest against the lists as they arrive — every one of them
 * authoritative over a restored draft too: a newly created executor is selected, a deleted one
 * clamped, a deselected repository clamped.
 */
function useListClamps(
    state: ComposerDraftInput,
    update: Update,
    lists: {
        repos: Repos;
        executors: Executors;
        executorsLoaded: boolean;
        defaultExecutor: ExecutorChoice | null;
    },
    onExecutorClamped: (notice: string) => void
) {
    const { repos, executors, executorsLoaded, defaultExecutor } = lists;
    const { repo, repoTouched, executor, executorScope, baseBranch } = state;

    // The FIRST selected repository is the default — the executor precedent: a member who picked
    // repositories means their tasks to be stamped with one, not with nothing. Explicit `none`
    // wins the moment they pick it — `repoTouched` is what stops this autoselect from stomping
    // their choice back on the next workspace poll. The initializer covers the mount that
    // already knows the list (and the offline suite, which runs no effects); this covers the poll
    // that fills the list in afterwards.
    useEffect(() => {
        if (!repoTouched && repo === '' && repos !== null && repos.length > 0) update({ repo: firstRepo(repos) });
    }, [repos, repo, repoTouched, update]);

    // The poll's resolved default (issue 391: the server's own fallback chain — the member's
    // stored preference, else the first personal row, else the first org row) is selected when
    // the async workspace poll lands. There is no deployment fallback: the selected profile type
    // is the task's runner choice.
    useEffect(() => {
        if (executor === '' && defaultExecutor !== null) {
            update({ executor: defaultExecutor.name, executorScope: defaultExecutor.scope });
        }
    }, [defaultExecutor, executor, update]);

    // A configured executor can be deleted — or demoted, or scope-changed — in Settings while a
    // draft sits here; the select would go blank while `send` still submitted the stale name.
    // Clamp to what exists — back to the resolved default, or an explicit blocked state when
    // nothing is selectable. Only against an ANSWERED list: the empty list the page hands in while
    // the workspace read is pending would clamp a restored executor away before its list could name it. The clamp tests the
    // PAIR — a personal and an org profile may share a name (issue 391).
    useEffect(() => {
        if (
            executorsLoaded &&
            executor !== '' &&
            !selectionExists(executors, { name: executor, scope: executorScope })
        ) {
            // Said in words, never a silent switch (issue 440): a suspension that lands while the
            // draft is open takes the choice away exactly like a restored draft's does.
            onExecutorClamped(executorUnavailableNotice(executor, defaultExecutor));
            update(
                defaultExecutor === null
                    ? { executor: '', executorScope: 'user' as const }
                    : { executor: defaultExecutor.name, executorScope: defaultExecutor.scope }
            );
        }
    }, [executorsLoaded, executors, defaultExecutor, executor, executorScope, update, onExecutorClamped]);

    // A repository clears only when nothing is tracked: the list is paged, so a choice missing from
    // the first page is not a deselection, and the board refuses an untracked one with 400 UNKNOWN_REPO.
    useEffect(() => {
        if (repos !== null && repos.length === 0 && repo !== '' && repo !== NO_REPO_CHOICE) update({ repo: '' });
    }, [repos, repo, update]);

    // A branch belongs to the repository it was listed from: the picked base branch goes when the
    // repository changes, by whichever path the change arrives — the member's select, the
    // autoselect, the clamp. The ref starts at the mount's repository, a restored draft
    // included, so the mount-time run resets nothing.
    const listedRepo = useRef(repo);
    useEffect(() => {
        if (repo === listedRepo.current) return;
        listedRepo.current = repo;
        if (baseBranch !== '') update({ baseBranch: '' });
    }, [repo, baseBranch, update]);
}

/**
 * The page's repo context must track the composer's repo WHEREVER the composer sets it —
 * the mount initializer, the autoselect, the clamp, or the member's own hand. `reported` starts
 * at null, the "nothing reported yet" sentinel: the mount-time repo is reported exactly once by
 * this effect, and every later change by the guard after it. This is the ONE reporting path; the
 * select's onChange only updates local state.
 */
function useRepoReport(repo: string, onRepoChange: ((repo: string | null) => void) | undefined) {
    const [reported, setReported] = useState<string | null>(null);
    useEffect(() => {
        const value = repo === '' || repo === NO_REPO_CHOICE ? null : repo;
        if (value !== reported) {
            setReported(value);
            onRepoChange?.(value);
        }
    }, [repo, reported, onRepoChange]);
}

/**
 * A restored draft is judged once, against the first answered lists: what it chose that no longer
 * exists is said in words. The clamps do the reselecting; this never touches the request text.
 */
function useRestoredNotices(
    restored: ComposerDraftInput | null,
    lists: {
        repos: Repos;
        executors: Executors;
        executorsLoaded: boolean;
        defaultExecutor: ExecutorChoice | null;
    }
): { notices: string[]; dismiss: () => void } {
    const { repos, executors, executorsLoaded, defaultExecutor } = lists;
    // Null until the lists it is judged against have answered, then said once.
    const [notices, setNotices] = useState<string[] | null>(restored === null ? [] : null);
    useEffect(() => {
        if (restored === null || notices !== null || repos === null || !executorsLoaded) return;
        setNotices(restoredDraftNotices(restored, { repos, executors, defaultExecutor }));
    }, [restored, notices, repos, executors, executorsLoaded, defaultExecutor]);
    return { notices: notices ?? [], dismiss: () => setNotices([]) };
}

/** What the list clamps said while the composer was open, each sentence once. */
function useClampNotices() {
    const [clampNotices, setClampNotices] = useState<string[]>([]);
    const announceClamp = useCallback(
        (notice: string) => setClampNotices((held) => (held.includes(notice) ? held : [...held, notice])),
        []
    );
    return { clampNotices, announceClamp, clearClampNotices: () => setClampNotices([]) };
}

/**
 * The skills list for the draft's repository and branch, read once the prompt holds a `/name`
 * token (the menu opening, or a restored draft); the built-ins among the tokens it names ride the
 * create body.
 */
function useDraftSkills(state: ComposerDraftInput) {
    const repoSkills = useRepoSkills(
        state.repo === NO_REPO_CHOICE ? '' : state.repo,
        state.baseBranch,
        { name: state.executor, scope: state.executorScope },
        hasSlashToken(state.draft)
    );
    const builtins = repoSkills.skills.filter((skill) => skill.source === 'builtin').map((skill) => skill.name);
    return { repoSkills, builtinsNamedIn: (draft: string) => builtinSkillsIn(draft, builtins) };
}

/** The `POST /api/jobs` body for the draft as it stands. */
export function queuedTask(state: ComposerDraftInput, builtinSkills: readonly string[] = []): QueueTaskInput {
    const repoless = state.repo === NO_REPO_CHOICE;
    return {
        command: state.draft,
        repo: state.repo === '' || repoless ? null : state.repo,
        // No executor chosen runs the member's agent default, which the board stamps itself.
        ...(state.executor === '' ? {} : { executor: state.executor, executorScope: state.executorScope }),
        baseBranch: state.baseBranch === '' || repoless ? null : state.baseBranch,
        // Default sends nothing: the executor's own model runs.
        ...(state.model.trim() === '' ? {} : { model: state.model.trim() }),
        ...(builtinSkills.length > 0 ? { skills: [...builtinSkills] } : {}),
    };
}

export function useComposerDraft(input: {
    repos: Repos;
    executors: Executors;
    /** The workspace read has answered: only then is an absent executor a fact, not a pending list. */
    executorsLoaded: boolean;
    /**
     * The poll's resolved default executor (issue 391), from the same poll the option lists rode
     * in on — null when nothing is selectable.
     */
    defaultExecutor: ExecutorChoice | null;
    onRepoChange: ((repo: string | null) => void) | undefined;
    sending: boolean;
    onSend: (queued: QueueTaskInput) => Promise<string | null>;
    /** The shell's held draft (F1): read once at mount, then kept in step with the state. */
    draftStore: ComposerDraftStore;
    /** The chosen files: held in the same store, apart from the fields below. */
    files: Attachments;
}): ComposerDraft {
    const { repos, executors, executorsLoaded, defaultExecutor, onRepoChange, sending, onSend, draftStore, files } =
        input;
    const { save, clear } = draftStore;
    // The draft held for this member when the composer mounted — a return from Settings — read
    // exactly once: the state starts from it, and the store follows the state after that.
    const [restored] = useState<ComposerDraftInput | null>(() => {
        if (draftStore.state === null) return null;
        const { owner: _owner, ...held } = draftStore.state;
        return held;
    });
    // One state for the whole draft.
    const [state, setState] = useState(() => initialComposerState(restored, { repos, executors, defaultExecutor }));
    const update = useCallback<Update>((patch) => setState((held) => ({ ...held, ...patch })), []);
    const { updateTaskFiles, clearTaskFiles } = draftStore;
    // A request in flight owns the draft until it settles — in the store, so a composer mounted
    // meanwhile is as frozen as the one that started it.
    const locked = draftStore.submits[TASK_SCOPE] !== undefined;
    // Any edit makes the request a new one, so a failed submission's key no longer names it.
    const edit = useCallback<Update>(
        (patch) => {
            if (locked) return;
            update(patch);
            updateTaskFiles((held) => (held.submissionKey === null ? held : { ...held, submissionKey: null }));
        },
        [update, updateTaskFiles, locked]
    );

    const { clampNotices, announceClamp, clearClampNotices } = useClampNotices();
    useListClamps(state, update, { repos, executors, executorsLoaded, defaultExecutor }, announceClamp);
    useRepoReport(state.repo, onRepoChange);
    const skills = useDraftSkills(state);
    const restoredNotices = useRestoredNotices(restored, {
        repos,
        executors,
        executorsLoaded,
        defaultExecutor,
    });
    // A restored draft's clamp is said twice by construction (the same sentence); the set keeps one.
    const notices = [...new Set([...restoredNotices.notices, ...clampNotices])];
    const dismiss = () => {
        restoredNotices.dismiss();
        clearClampNotices();
    };

    // The store follows the draft, so a trip to Settings and back finds it as it was left. A
    // composer holding nothing a fresh one would not holds no draft at all — which is also what
    // clears the store after a launch or a discard. `fresh` is a boolean on purpose: the page
    // hands in new list arrays on every render, and a dependency on them would save forever.
    const fresh = draftIsFresh(state, { repos, executors, defaultExecutor });
    useEffect(() => {
        if (fresh) clear();
        else save(state);
    }, [fresh, state, save, clear]);

    /** Back to exactly what a fresh mount would show; the sync above then holds no draft. */
    const discard = () => {
        if (locked) return;
        setState(initialComposerState(null, { repos, executors, defaultExecutor }));
        clear();
        clearTaskFiles();
    };

    const send = async () => {
        const { draft, executor } = state;
        if (locked || !draft.trim() || commandTooLong(draft) || sending || executor === '') return;
        // A launched task is no longer a draft; a refusal keeps every field for the retry.
        if (files.blocker !== null) return;
        const ids = files.readyIds();
        const queued = queuedTask(state, skills.builtinsNamedIn(draft));
        // Text-only stays exactly the old request: the files and their key ride only when there are some.
        const key = ids.length === 0 ? null : files.submissionKey();
        const withFiles = key === null ? queued : { ...queued, attachments: ids, idempotencyKey: key };
        // The store clears exactly this draft on success and releases the lock either way, even
        // when this composer is long unmounted by then.
        draftStore.beginSubmit(TASK_SCOPE, key);
        let launched = false;
        try {
            launched = (await onSend(withFiles)) === null;
        } finally {
            draftStore.finishSubmit(TASK_SCOPE, launched);
        }
    };

    // A launch that finished while this composer was away cleared the store; the copy this one
    // read at mount must go with it, or its next save would bring the launched draft back.
    const seenCompletions = useRef(draftStore.taskCompletions);
    useEffect(() => {
        if (seenCompletions.current === draftStore.taskCompletions) return;
        seenCompletions.current = draftStore.taskCompletions;
        setState(initialComposerState(null, { repos, executors, defaultExecutor }));
    }, [draftStore.taskCompletions, repos, executors, defaultExecutor]);

    return {
        state,
        update: edit,
        locked,
        fresh,
        discard,
        notices,
        dismissNotices: dismiss,
        send,
        repoSkills: skills.repoSkills,
    };
}
