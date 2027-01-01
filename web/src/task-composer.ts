/**
 * The task composer's pure layer: the draft-state shapes and the plain-language derivations
 * the guided composer renders — the start-blocker matrix. No React and no fetching: every
 * function here is testable without a DOM, which is what lets the offline suite pin the launch
 * contract the board enforces.
 */
import { COMMAND_LIMIT, USER_SCOPE } from '@factory-ai/core/contract';
import type { ComposerDraftInput } from './composer-draft.js';
import { selectionExists, type ExecutorChoice } from './workspace/executors.js';

/**
 * `owner/name` of the first selected repository, or `''` for none — the select's value shape.
 */
export function firstRepo(repos: readonly { owner: string; name: string }[] | null): string {
    const first = repos?.[0];
    return first ? `${first.owner}/${first.name}` : '';
}

/** A tracked repository as the composer lists it. */
export interface RepoOption {
    owner: string;
    name: string;
}

/** The composer's No repository choice: a sentinel no owner/name equals; the body sends it as null. */
export const NO_REPO_CHOICE = ':none';
export const NO_REPO_LABEL = 'No repository';

export type RepoReadiness = 'ready' | 'none' | 'unselected';

/**
 * Whether the draft's repository can run a task: `none` is a confirmed empty tracked list (an empty
 * first page), `unselected` no choice. A choice is `ready`: the picker offers only tracked repositories,
 * and the board refuses any other with 400 UNKNOWN_REPO.
 */
export function repoReadiness(repo: string, repos: readonly RepoOption[]): RepoReadiness {
    if (repo === NO_REPO_CHOICE) return 'ready';
    if (repos.length === 0) return 'none';
    return repo === '' ? 'unselected' : 'ready';
}

/** The one reason Start is dark, in precedence order: in flight, executor, prompt, length, repository, files. */
export type StartBlocker =
    | 'in-flight'
    | 'missing-executor'
    | 'empty-prompt'
    | 'too-long'
    | 'no-repos'
    | 'repo-required'
    | 'files-uploading'
    | 'files-failed';

/**
 * Why Start cannot start, or null when it can. The order is the message the member needs: an
 * in-flight queue must not be re-entered, a task cannot run without an executor profile, an empty
 * prompt is the missing task itself, a request over the board's command limit is refused next;
 * a file still going up, or one that failed, comes last.
 */
export function startBlocker(input: {
    sending: boolean;
    executorMissing: boolean;
    promptEmpty: boolean;
    promptTooLong?: boolean;
    /** Defaults to ready: the verdict means nothing to a caller that has no repository list. */
    repoReadiness?: RepoReadiness;
    /** Why the chosen files cannot go yet; absent beside none. */
    files?: 'uploading' | 'failed' | null;
}): StartBlocker | null {
    if (input.sending) return 'in-flight';
    if (input.executorMissing) return 'missing-executor';
    if (input.promptEmpty) return 'empty-prompt';
    if (input.promptTooLong) return 'too-long';
    if (input.repoReadiness === 'none') return 'no-repos';
    if (input.repoReadiness === 'unselected') return 'repo-required';
    if (input.files === 'uploading') return 'files-uploading';
    if (input.files === 'failed') return 'files-failed';
    return null;
}

/**
 * How a blocker is said: `bad` is the red banner, only for what the member must go and fix;
 * `quiet` is the status text beside Start — an empty prompt is where
 * every task starts, so a fresh composer never opens red.
 */
export function blockerTone(blocker: StartBlocker | null): 'bad' | 'quiet' | null {
    switch (blocker) {
        case 'missing-executor':
        case 'too-long':
        case 'no-repos':
        case 'repo-required':
            return 'bad';
        case 'empty-prompt':
        case 'in-flight':
        case 'files-uploading':
        case 'files-failed':
            return 'quiet';
        default:
            return null;
    }
}

/** The grouping the counter reads in — fixed, so the copy never follows the browser's locale. */
const COUNT_LOCALE = 'en-US';

/** The board's command limit as the composer prints it: `16,384`. */
export const COMMAND_LIMIT_TEXT = COMMAND_LIMIT.toLocaleString(COUNT_LOCALE);

/** `1,234 / 16,384` — the request against the board's limit, in the UTF-16 units the board counts. */
export function commandCount(draft: string): string {
    return `${draft.length.toLocaleString(COUNT_LOCALE)} / ${COMMAND_LIMIT_TEXT}`;
}

/** The share of the limit from which the composer shows the counter at all. */
const COUNTER_SHOWN_FROM = 0.9;

/** Whether the request is close enough to the board's limit (or past it) for the counter to appear. */
export function commandNearLimit(draft: string): boolean {
    return draft.length >= COMMAND_LIMIT * COUNTER_SHOWN_FROM;
}

/** Whether the board would refuse this request for its length alone. */
export function commandTooLong(draft: string): boolean {
    return draft.length > COMMAND_LIMIT;
}

/** The workspace lists a composer draft is measured against. */
interface DraftLists {
    repos: readonly { owner: string; name: string }[] | null;
    /** The combined options, both scopes, as `composerExecutorOptions` builds them. */
    executors: readonly ExecutorChoice[];
    /**
     * The poll's resolved default — the server's own fallback chain (stored preference, first
     * personal row, first org row), handed over whole. Null when nothing is selectable.
     */
    defaultExecutor: ExecutorChoice | null;
}

/**
 * The composer's state at mount: the held draft exactly as it was saved, or the fresh shape the
 * lists imply — default executor, first repository.
 */
export function initialComposerState(restored: ComposerDraftInput | null, lists: DraftLists): ComposerDraftInput {
    if (restored !== null) return restored;
    const repo = firstRepo(lists.repos);
    return {
        draft: '',
        executor: lists.defaultExecutor?.name ?? '',
        executorScope: lists.defaultExecutor?.scope ?? USER_SCOPE,
        repo,
        repoTouched: false,
        baseBranch: '',
        model: '',
    };
}

/**
 * Whether the member has put anything into this composer that a fresh one would not hold — the
 * test for keeping a draft at all, and for offering Discard.
 */
export function draftIsFresh(state: ComposerDraftInput, lists: DraftLists): boolean {
    const fresh = initialComposerState(null, lists);
    return (
        state.draft === fresh.draft &&
        state.executor === fresh.executor &&
        state.executorScope === fresh.executorScope &&
        state.repo === fresh.repo &&
        state.baseBranch === fresh.baseBranch &&
        state.model === fresh.model
    );
}

/**
 * What the composer says when the draft's executor stops being selectable — removed, moved or
 * suspended (issue 440) — whether the draft was restored or was open when it happened. One
 * sentence, so the two paths dedupe.
 */
export function executorUnavailableNotice(name: string, next: ExecutorChoice | null): string {
    return `Executor ‘${name}’ is no longer available — ${next === null ? 'add one to continue' : `${next.name} selected`}.`;
}

/**
 * What a restored draft lost while the member was away, in words — one sentence per choice that
 * no longer exists. The composer's own clamps do the reselecting; this only says it happened, and
 * never touches the request text.
 */
export function restoredDraftNotices(
    restored: ComposerDraftInput,
    lists: DraftLists & { repos: readonly { owner: string; name: string }[] }
): string[] {
    const notices: string[] = [];
    // The choice is the PAIR: a personal and an org profile may share a name, and a draft that
    // chose one must never be clamped onto — or stand in for — the other (issue 391).
    const choseExecutor =
        restored.executor !== '' &&
        !selectionExists(lists.executors, { name: restored.executor, scope: restored.executorScope });
    if (choseExecutor) notices.push(executorUnavailableNotice(restored.executor, lists.defaultExecutor));
    // The list is paged: a choice off the first page is not a deselection; only an empty tracked list is.
    const repoKept = restored.repo === '' || restored.repo === NO_REPO_CHOICE || lists.repos.length > 0;
    if (!repoKept) {
        const next = firstRepo(lists.repos);
        notices.push(
            `Repository ‘${restored.repo}’ is no longer selected — ${next === '' ? 'the task will run without a repository' : `${next} selected`}.`
        );
    }
    return notices;
}
