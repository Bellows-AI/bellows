import { COMMAND_LIMIT } from '@factory-ai/core/contract';

/** One settled child as the parent's follow-up names it. */
export interface SettledChild {
    rootJobId: string;
    repo: string | null;
    status: 'succeeded' | 'failed' | 'dead' | 'stopped';
    prUrl: string | null;
    /**
     * The run ended in the middle of a request a wait named that has no answer yet (a workflow step, for one): its line
     * says so, so that nobody takes it for the answer. Absent for every other wake.
     */
    requestOpen?: boolean | undefined;
}

const TAIL =
    'Read each result with get_task_result, then continue: follow up, retry or stop a task with the task tools, or finish.';

const head = (n: number) =>
    n === 1 ? 'Factory: a task you started has settled.' : `Factory: ${n} tasks you started have settled.`;

const lineOf = (c: SettledChild) =>
    c.requestOpen === true
        ? `- Task ${c.rootJobId} (${c.repo ?? 'no repository'}): a run ended ${c.status}, and its request is still open: this is not its answer`
        : `- Task ${c.rootJobId} (${c.repo ?? 'no repository'}): ${c.status}${c.prUrl === null ? '' : `, pull request ${c.prUrl}`}`;

/**
 * The follow-up a parent is woken with: the oldest children first, as many as fit under COMMAND_LIMIT; `count` is how
 * many it names, so the caller marks exactly those delivered. Board-rendered from row values only, never from a child's
 * output.
 */
export function renderWakeCommand(children: readonly SettledChild[]): { command: string; count: number } {
    const lines: string[] = [];
    for (const child of children) {
        const next = [head(lines.length + 1), ...lines, lineOf(child), TAIL].join('\n');
        if (next.length > COMMAND_LIMIT) break;
        lines.push(lineOf(child));
    }
    return { command: [head(lines.length), ...lines, TAIL].join('\n'), count: lines.length };
}
