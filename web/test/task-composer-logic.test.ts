import { COMMAND_LIMIT } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import type { ComposerDraftInput } from '../src/composer-draft.js';
import {
    blockerTone,
    commandCount,
    commandNearLimit,
    commandTooLong,
    draftIsFresh,
    initialComposerState,
    restoredDraftNotices,
    NO_REPO_CHOICE,
    repoReadiness,
    startBlocker,
} from '../src/task-composer.js';
import { queuedTask } from '../src/use-composer-draft.js';
import type { ExecutorChoice } from '../src/workspace/executors.js';

describe('repoReadiness — a tracked repository can run a task; readiness has no sync state', () => {
    const web = { owner: 'acme', name: 'web' };
    const api = { owner: 'acme', name: 'api' };

    it('is none when the tracked list is confirmed empty, whatever is chosen', () => {
        expect(repoReadiness('', [])).toBe('none');
        expect(repoReadiness('acme/web', [])).toBe('none');
    });

    it('requires a choice when repositories are tracked but none is chosen', () => {
        expect(repoReadiness('', [web])).toBe('unselected');
    });

    it('is ready for any tracked repository: there is no clone status to wait on', () => {
        expect(repoReadiness('acme/api', [web, api])).toBe('ready');
        expect(repoReadiness('acme/web', [web, api])).toBe('ready');
    });

    it('treats the No repository choice as ready, with or without tracked repositories', () => {
        expect(repoReadiness(NO_REPO_CHOICE, [web])).toBe('ready');
        expect(repoReadiness(NO_REPO_CHOICE, [])).toBe('ready');
    });

    it('is ready for a chosen repository that is not on the first page', () => {
        expect(repoReadiness('acme/far', [web])).toBe('ready');
        expect(repoReadiness('', [web])).toBe('unselected');
        expect(repoReadiness('acme/web', [])).toBe('none');
    });
});

describe('startBlocker — the one reason Start is dark, in precedence order', () => {
    it('answers null only when nothing blocks the launch', () => {
        expect(startBlocker({ sending: false, executorMissing: false, promptEmpty: false })).toBeNull();
    });

    it('puts the in-flight queue first, so a second click cannot double-send', () => {
        expect(startBlocker({ sending: true, executorMissing: true, promptEmpty: true })).toBe('in-flight');
    });

    it('requires an executor before the prompt', () => {
        expect(startBlocker({ sending: false, executorMissing: true, promptEmpty: true })).toBe('missing-executor');
        expect(startBlocker({ sending: false, executorMissing: false, promptEmpty: true })).toBe('empty-prompt');
    });

    it('judges the repository after the prompt (issue 263)', () => {
        const base = { sending: false, executorMissing: false, promptEmpty: false };
        expect(startBlocker({ ...base, promptEmpty: true, repoReadiness: 'none' })).toBe('empty-prompt');
        expect(startBlocker({ ...base, repoReadiness: 'none' })).toBe('no-repos');
        expect(startBlocker({ ...base, repoReadiness: 'unselected' })).toBe('repo-required');
        expect(startBlocker({ ...base, repoReadiness: 'ready' })).toBeNull();
    });
});

describe('the base branch in the draft and the create body', () => {
    const lists = { repos: [{ owner: 'acme', name: 'web' }], executors: [], defaultExecutor: null };

    it('starts on the repository default (empty) and a picked branch is not a fresh draft', () => {
        const fresh = initialComposerState(null, lists);
        expect(fresh.baseBranch).toBe('');
        expect(draftIsFresh(fresh, lists)).toBe(true);
        expect(draftIsFresh({ ...fresh, baseBranch: 'release' }, lists)).toBe(false);
    });

    it('sends null for the default, the name otherwise, and skills only when some are named', () => {
        const fresh = initialComposerState(null, lists);
        expect(queuedTask(fresh)).toMatchObject({ baseBranch: null });
        expect('skills' in queuedTask(fresh)).toBe(false);
        expect(queuedTask({ ...fresh, baseBranch: 'release' }, ['review'])).toMatchObject({
            baseBranch: 'release',
            skills: ['review'],
        });
    });
});

describe('queuedTask — the POST /api/jobs body, pure (#543)', () => {
    const held: ComposerDraftInput = {
        draft: 'fix the bug',
        executor: 'main',
        executorScope: 'user',
        repo: 'acme/web',
        repoTouched: false,
        baseBranch: '',
        model: '',
    };

    it('sends no repository or branch when No repository is chosen', () => {
        const repoless = { ...held, repo: NO_REPO_CHOICE, baseBranch: 'main' };
        expect(queuedTask(repoless)).toMatchObject({ repo: null, baseBranch: null });
    });

    it('sends the command, repository, executor and scope', () => {
        const body = queuedTask(held);
        expect(body).toEqual({
            command: 'fix the bug',
            repo: 'acme/web',
            executor: 'main',
            executorScope: 'user',
            baseBranch: null,
        });
    });

    it('ignores a legacy `title` on a restored draft without throwing', () => {
        const legacy = { ...held, title: '  Fix the login crash ' } as ComposerDraftInput;
        const body = queuedTask(legacy);
        expect('title' in body).toBe(false);
    });

    it('carries the stamped scope of an organization executor', () => {
        const body = queuedTask({ ...held, executor: 'team-runner', executorScope: 'org' });
        expect(body).toMatchObject({ executor: 'team-runner', executorScope: 'org' });
    });
});

describe('startBlocker — the over-limit request (#280)', () => {
    const base = { sending: false, executorMissing: false, promptEmpty: false };

    it('blocks a request over the command limit, after the prompt', () => {
        expect(startBlocker({ ...base, promptTooLong: true })).toBe('too-long');
        expect(startBlocker({ ...base, promptTooLong: true, executorMissing: true })).toBe('missing-executor');
    });

    it('turns red only for the blockers a member must act on — a fresh composer never opens red', () => {
        expect(blockerTone('missing-executor')).toBe('bad');
        expect(blockerTone('too-long')).toBe('bad');
        expect(blockerTone('empty-prompt')).toBe('quiet');
        expect(blockerTone('in-flight')).toBe('quiet');
        expect(blockerTone(null)).toBeNull();
    });
});

describe('the request counter (#280)', () => {
    it('counts UTF-16 units against the board limit, grouped for reading', () => {
        expect(COMMAND_LIMIT).toBe(16_384);
        expect(commandCount('')).toBe('0 / 16,384');
        expect(commandCount('x'.repeat(1234))).toBe('1,234 / 16,384');
        expect(commandTooLong('x'.repeat(COMMAND_LIMIT))).toBe(false);
        expect(commandTooLong('x'.repeat(COMMAND_LIMIT + 1))).toBe(true);
    });
});

describe('the composer draft — its fresh shape, a restore, and the dirty check (#280)', () => {
    const repos = [
        { owner: 'acme', name: 'web' },
        { owner: 'acme', name: 'api' },
    ];
    // The combined list as the page builds it from the poll (issue 391): personal first, org
    // after, each row carrying its scope.
    const executors: readonly (ExecutorChoice & { type: string })[] = [
        { name: 'main', type: 'claude-code', scope: 'user' },
        { name: 'team-runner', type: 'claude-code', scope: 'org' },
    ];
    // The poll's resolved default — the server's fallback chain, handed over whole.
    const defaultExecutor: ExecutorChoice = { name: 'team-runner', scope: 'org' };
    const restored: ComposerDraftInput = {
        draft: 'fix the login crash',
        executor: 'main',
        executorScope: 'user',
        repo: 'acme/api',
        repoTouched: true,
        baseBranch: '',
        model: '',
    };

    it('starts fresh from the lists: the resolved default executor, first repository', () => {
        expect(initialComposerState(null, { repos, executors, defaultExecutor })).toEqual({
            draft: '',
            executor: 'team-runner',
            executorScope: 'org',
            repo: 'acme/web',
            repoTouched: false,
            baseBranch: '',
            model: '',
        });
        // No resolved default (no preference, no rows at all): the fresh composer holds nothing,
        // the missing-executor blocker's own state.
        expect(initialComposerState(null, { repos: null, executors: [], defaultExecutor: null }).executor).toBe('');
        expect(initialComposerState(null, { repos: null, executors: [], defaultExecutor: null }).executorScope).toBe(
            'user'
        );
    });

    it('restores every field exactly as it was saved, whatever the lists say now', () => {
        expect(initialComposerState(restored, { repos, executors, defaultExecutor })).toEqual(restored);
    });

    it('reads a fresh composer as clean, and any member input as a draft worth keeping', () => {
        const lists = { repos, executors, defaultExecutor };
        const fresh = initialComposerState(null, lists);
        expect(draftIsFresh(fresh, lists)).toBe(true);
        expect(draftIsFresh({ ...fresh, draft: 'x' }, lists)).toBe(false);
        // The scope is part of the choice: switching it alone is member input.
        expect(draftIsFresh({ ...fresh, executorScope: 'user' }, lists)).toBe(false);
        expect(draftIsFresh({ ...fresh, executor: 'main' }, lists)).toBe(false);
        expect(draftIsFresh({ ...fresh, repo: '', repoTouched: true }, lists)).toBe(false);
        expect(draftIsFresh(restored, lists)).toBe(false);
    });
});

describe('restoredDraftNotices — what changed while the member was away (#280)', () => {
    const restored: ComposerDraftInput = {
        draft: 'fix the login crash',
        executor: 'main',
        executorScope: 'user',
        repo: 'acme/web',
        repoTouched: false,
        baseBranch: '',
        model: '',
    };
    const repos = [{ owner: 'acme', name: 'web' }];
    const executors: readonly (ExecutorChoice & { type: string })[] = [
        { name: 'main', type: 'claude-code', scope: 'user' },
    ];
    const defaultExecutor: ExecutorChoice = { name: 'main', scope: 'user' };

    it('says nothing when everything the draft chose still exists', () => {
        expect(restoredDraftNotices(restored, { repos, executors, defaultExecutor })).toEqual([]);
    });

    it('keeps a restored No repository choice when nothing is tracked, with no notice', () => {
        const repoless = { ...restored, repo: NO_REPO_CHOICE };
        expect(restoredDraftNotices(repoless, { repos: [], executors, defaultExecutor })).toEqual([]);
    });

    it('says nothing for a choice the draft never made', () => {
        const bare = {
            ...restored,
            executor: '',
            executorScope: 'user' as const,
            repo: '',
            baseBranch: '',
        };
        expect(restoredDraftNotices(bare, { repos: [], executors: [], defaultExecutor: null })).toEqual([]);
    });

    it('never matches across scopes — a same-named org profile is not the draft’s personal one', () => {
        // The organization now offers its own "main". The draft chose the PERSONAL main; switching
        // it silently would run the member's task on the shared configuration.
        const bothScopes: readonly (ExecutorChoice & { type: string })[] = [
            ...executors,
            { name: 'main', type: 'claude-code', scope: 'org' },
        ];
        expect(restoredDraftNotices(restored, { repos, executors: bothScopes, defaultExecutor })).toEqual([]);
        const orgDraft = { ...restored, executorScope: 'org' as const };
        expect(restoredDraftNotices(orgDraft, { repos, executors: bothScopes, defaultExecutor })).toEqual([]);
        // The org row gone: the personal same-name row does NOT stand in for it.
        expect(restoredDraftNotices(orgDraft, { repos, executors, defaultExecutor })).not.toEqual([]);
    });

    it('names a deleted executor and the one selected instead', () => {
        const others: readonly (ExecutorChoice & { type: string })[] = [
            { name: 'heavy', type: 'claude-code', scope: 'user' },
            { name: 'light', type: 'claude-code', scope: 'org' },
        ];
        expect(
            restoredDraftNotices(restored, {
                repos,
                executors: others,
                defaultExecutor: { name: 'light', scope: 'org' },
            })
        ).toEqual(['Executor ‘main’ is no longer available — light selected.']);
    });

    it('asks for a new executor when the deleted one was the last', () => {
        expect(restoredDraftNotices(restored, { repos, executors: [], defaultExecutor: null })).toEqual([
            'Executor ‘main’ is no longer available — add one to continue.',
        ]);
    });

    it('names a repository only when nothing is tracked any more', () => {
        const others = [{ owner: 'acme', name: 'api' }];
        expect(
            restoredDraftNotices(restored, {
                repos: others,
                executors,
                defaultExecutor: null,
            })
        ).toEqual([]);
        expect(restoredDraftNotices(restored, { repos: [], executors, defaultExecutor: null })).toEqual([
            'Repository ‘acme/web’ is no longer selected — the task will run without a repository.',
        ]);
    });
});

describe('commandNearLimit — the counter shows only close to the board limit', () => {
    it('is quiet far from the limit, shown from 90% of it, and still shown past it', () => {
        expect(commandNearLimit('')).toBe(false);
        expect(commandNearLimit('x'.repeat(Math.floor(COMMAND_LIMIT * 0.9) - 1))).toBe(false);
        expect(commandNearLimit('x'.repeat(Math.ceil(COMMAND_LIMIT * 0.9)))).toBe(true);
        expect(commandNearLimit('x'.repeat(COMMAND_LIMIT + 1))).toBe(true);
    });
});
