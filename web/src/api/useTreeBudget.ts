import { isRecord } from '@factory-ai/core/guards';
import { usePoll } from './usePoll.js';

/** One branch of a tree: the task directly below the top that used most of a budget. */
export interface BudgetBranch {
    taskId: string;
    used: number;
}

/** What `GET /api/jobs/:id/tree-budget` answers (`TreeBudget` in server/src/db/jobs/job-store-orchestration.ts). */
export interface TreeBudget {
    rootTaskId: string;
    descendants: { used: number; max: number; branch: BudgetBranch };
    /** `max` is null when the operator set no spend limit. */
    tokens: { used: number; max: number | null; branch: BudgetBranch };
}

const isBranch = (value: unknown): value is BudgetBranch =>
    isRecord(value) && typeof value.taskId === 'string' && typeof value.used === 'number';

const isStanding = (value: unknown, maxOk: (max: unknown) => boolean): boolean =>
    isRecord(value) && typeof value.used === 'number' && maxOk(value.max) && isBranch(value.branch);

const isTreeBudget = (body: unknown): body is TreeBudget =>
    isRecord(body) &&
    typeof body.rootTaskId === 'string' &&
    isStanding(body.descendants, (max) => typeof max === 'number') &&
    isStanding(body.tokens, (max) => max === null || typeof max === 'number');

const BUDGET_POLL_MS = 15_000;

/**
 * The budget of the tree task `id` heads, polled while the page is open: the figures move as its tasks spend. `null`
 * for `id` asks nothing. A failed read leaves `budget` null: the last answer is never shown as current.
 */
export function useTreeBudget(id: string | null): { budget: TreeBudget | null } {
    const polled = usePoll<TreeBudget>(id === null ? null : `/api/jobs/${id}/tree-budget`, {
        guard: (body): body is TreeBudget => isTreeBudget(body),
        refetchOnVisible: true,
        next: () => BUDGET_POLL_MS,
    });
    return { budget: polled.error === null ? polled.data : null };
}
