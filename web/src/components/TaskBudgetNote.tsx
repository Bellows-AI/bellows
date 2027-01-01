import { Link } from 'react-router-dom';
import { useTreeBudget, type BudgetBranch, type TreeBudget } from '../api/useTreeBudget.js';
import type { Job } from '../api/useJobs.js';
import { int } from '../format.js';

/** The limits `budget` has reached, as one sentence each with the branch that used most; none while both have room. */
export function reachedBudgets(budget: TreeBudget): { text: string; branch: BudgetBranch }[] {
    const reached: { text: string; branch: BudgetBranch }[] = [];
    const { tokens, descendants } = budget;
    if (tokens.max !== null && tokens.used >= tokens.max) {
        reached.push({
            text: `The token budget of this task’s tree is used up: ${int(tokens.used)} of ${int(tokens.max)} tokens. New work is refused; running tasks finish.`,
            branch: tokens.branch,
        });
    }
    if (descendants.used >= descendants.max) {
        reached.push({
            text: `The tree has reached its task limit: ${int(descendants.used)} of ${int(descendants.max)} tasks below this one. New tasks are refused; running tasks finish.`,
            branch: descendants.branch,
        });
    }
    return reached;
}

/**
 * One line per reached tree limit under the header of the top task, with a link to the branch that used most. Asked
 * only for a task no task started; nothing renders while both budgets have room or the read fails (never "within
 * budget"). The tasks themselves are the "Tasks below" tile (`TasksBelow`).
 */
export function TaskBudgetNote({ jobs }: { jobs: readonly Job[] | null }) {
    const first = jobs?.[0] ?? null;
    const isTop = first !== null && (first.orchestratorRootJobId ?? null) === null;
    const { budget } = useTreeBudget(isTop ? first.id : null);
    if (!isTop || budget === null) return null;
    return (
        <>
            {reachedBudgets(budget).map(({ text, branch }) => (
                <p key={text} className="muted tree-budget-note">
                    {text}{' '}
                    {branch.taskId === first.id ? null : (
                        <Link to={`/tasks/${branch.taskId}`}>Most of it is in this branch.</Link>
                    )}
                </p>
            ))}
        </>
    );
}
