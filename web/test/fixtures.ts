import { expect } from 'vitest';
import type { Session } from '../src/api/useSession.js';
import type { TaskTreeLine, TaskTreeRow } from '../src/api/task-trees.js';
import { DEFAULT_FILTERS, type TaskListResponse, type UseTasks } from '../src/api/useTasks.js';

/** What a null metric leaks as when it reaches the markup as a value. */
export const FORBIDDEN = ['NaN', 'undefined', 'Infinity', '[object Object]'];

/** No placeholder in `text`; a failure names the token that leaked. */
export function expectNoPlaceholder(text: string | null | undefined): void {
    for (const token of FORBIDDEN) expect(text, token).not.toContain(token);
}

const BELLOWS = { id: 'bellows', name: 'Bellows AI' };

/** A signed-in GitHub member of Bellows AI; `user` overrides merge into the default user. */
export function memberSession(
    overrides: Partial<Omit<Session, 'user'>> & { user?: Partial<Session['user']> } = {}
): Session {
    const { user, ...rest } = overrides;
    return {
        authenticated: true,
        user: {
            id: '00000000-0000-4000-8000-000000000001',
            login: 'octocat',
            name: 'The Octocat',
            githubUserId: 4242,
            avatarUrl: null,
            ...user,
        },
        role: 'member',
        membership: { invitedAt: null, claimedAt: null },
        setup: { completed: true, done: [], skipped: [] },
        account: { createdAt: null, lastLoginAt: null },
        organization: BELLOWS,
        organizations: [BELLOWS],
        mode: 'github',
        mcp: false,
        deploymentMode: 'self-hosted',
        subscriptionToken: true,
        githubCredential: 'app',
        ...rest,
    };
}

/** The shell's task poll before its first page lands: nothing loaded, every action a no-op. */
export function idleTasks(): UseTasks {
    return {
        navigation: null,
        items: null,
        asking: null,
        nextCursor: null,
        initial: true,
        loadingMore: false,
        refreshing: false,
        error: null,
        refreshError: null,
        loadMoreError: null,
        filters: DEFAULT_FILTERS,
        retry: () => {},
        loadMore: () => {},
        refresh: () => {},
        actions: {
            queue: async () => ({ id: null, error: null }),
            followUp: async () => ({ id: null, error: null }),
            markDone: async () => null,
            stop: async () => null,
            archive: async () => null,
            unarchive: async () => null,
            rename: async () => ({ state: 'saved' }),
            answerQuestion: async () => ({ state: 'closed' }),
        },
    };
}

let treeSeq = 0;
const uuidOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STAMP = '2026-09-02T12:10:00.000Z';

/** One task below a top task, as the tree read serves it: finished and plain unless the case says otherwise. */
export function taskLine(over: Partial<TaskTreeLine> = {}): TaskTreeLine {
    const id = over.id ?? uuidOf(++treeSeq + 5000);
    return {
        id,
        parentTaskId: uuidOf(1),
        title: `line ${id.slice(-4)}`,
        repo: null,
        status: 'succeeded',
        cancelRequestedAt: null,
        doneAt: null,
        archivedAt: null,
        waitReason: null,
        waitTerminalReason: null,
        waitsForTasks: false,
        needsAnswer: false,
        activityAt: STAMP,
        finished: true,
        ...over,
    };
}

/**
 * One row of the task list as the tree read serves it: the top task's own fields at the top level, as before, and what
 * is below it. `below` takes only what a case names; the totals follow the lines unless it says otherwise.
 */
export function taskTree(over: Partial<Omit<TaskTreeRow, 'below'>> & { below?: Partial<TaskTreeRow['below']> } = {}) {
    const { below, ...top } = over;
    const id = top.id ?? uuidOf(++treeSeq);
    const lines = below?.lines ?? [];
    const row: TaskTreeRow = {
        id,
        command: `task ${id.slice(-4)}`,
        title: null,
        titleOrigin: null,
        titleRevision: 0,
        status: 'running',
        cancelRequestedAt: null,
        doneAt: null,
        archivedAt: null,
        repo: null,
        executor: null,
        author: null,
        activity: null,
        summary: null,
        waitReason: null,
        waitingSince: null,
        waitTerminalReason: null,
        needsAnswer: false,
        waitsForTasks: false,
        createdAt: STAMP,
        activityAt: top.treeActivityAt ?? STAMP,
        state: 'running',
        asks: false,
        treeActivityAt: STAMP,
        ...top,
        below: {
            total: lines.length,
            finished: lines.filter((line) => line.finished).length,
            asking: lines.filter((line) => line.needsAnswer).length,
            ...below,
            lines: lines.map((line) => ({
                ...line,
                parentTaskId: line.parentTaskId === uuidOf(1) ? id : line.parentTaskId,
            })),
        },
    };
    return row;
}

/** A whole answer of the tree read; `over` replaces what a case names. */
export function treeAnswer(over: Partial<TaskListResponse> = {}): TaskListResponse {
    return {
        navigation: { counts: { running: 0, review: 0, past: 0, archived: 0 }, running: [], review: [], open: null },
        asking: { total: 0, items: [] },
        page: { items: [], nextCursor: null },
        ...over,
    };
}
