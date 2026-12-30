import { COMMAND_LIMIT, type TaskWaitAnswer, type TaskWaitMode, TASK_WAIT_ALL } from '@factory-ai/core/contract';

/** How a wait ended: its condition was met, or its deadline passed. */
export type WaitHow = 'complete' | 'timeout';

const STATE_WORDS: Record<NonNullable<TaskWaitAnswer['state']>, string> = {
    submitted: 'an answer was submitted',
    none: 'nothing was submitted',
    removed: 'the request was removed',
};

const headOf = (how: WaitHow, mode: TaskWaitMode, answers: readonly TaskWaitAnswer[]): string => {
    const answered = answers.filter((a) => a.answered).length;
    const counted = `${answered} of ${answers.length} requests are answered`;
    if (how === 'timeout') return `Factory: your wait reached its deadline: ${counted}.`;
    return `Factory: your wait is over (${mode === TASK_WAIT_ALL ? 'all' : 'any'}): ${counted}.`;
};

const lineOf = (a: TaskWaitAnswer): string =>
    a.answered
        ? `- Request ${a.requestId}${a.taskId === null ? '' : ` (task ${a.taskId})`}: ${a.status ?? 'removed'}${
              a.state === null ? '' : `, ${STATE_WORDS[a.state]}`
          }`
        : `- Request ${a.requestId}: not answered yet`;

const TAIL =
    'Read each answer with read_result. A request that is not answered yet wakes you when it settles. Then continue: follow up, retry or stop a task with the task tools, or finish.';

/**
 * The follow-up a coordinator is started again with when its wait ends: how it ended and, per request in the order the
 * wait named them, its id, its task, how it ended and what was submitted, or "not answered yet". Board-rendered from row
 * values only, never from text an agent wrote. At most 50 requests, so it fits under COMMAND_LIMIT (pinned by test).
 */
export function renderWaitCommand(how: WaitHow, mode: TaskWaitMode, answers: readonly TaskWaitAnswer[]): string {
    const command = [headOf(how, mode, answers), ...answers.map(lineOf), TAIL].join('\n');
    if (command.length > COMMAND_LIMIT) throw new Error('the wait follow-up does not fit under the command limit');
    return command;
}
