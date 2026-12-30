import { COMMAND_LIMIT, TASK_WAIT_MAX_REQUESTS, type TaskWaitAnswer } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { type RecapTurn, renderFollowUpRecap } from '../src/db/follow-up-recap.js';
import { renderWaitCommand } from '../src/orchestration/wait-command.js';
import { renderWakeCommand, type SettledChild } from '../src/orchestration/wake-command.js';

const turn = (over: Partial<RecapTurn> = {}): RecapTurn => ({
    status: 'succeeded',
    command: 'do the thing',
    workflowNode: null,
    summary: null,
    output: null,
    ...over,
});

describe('renderFollowUpRecap', () => {
    it('delivers the command untouched when there is nothing to recap', () => {
        expect(renderFollowUpRecap([], 'again')).toBe('again');
    });

    it('recaps each turn oldest first, preferring the summary to the output, then the new command', () => {
        const text = renderFollowUpRecap(
            [
                turn({ command: 'fix the bug', status: 'failed', summary: 'blocked on a decision', output: 'tail' }),
                turn({ command: 'option B', output: 'opened the PR' }),
            ],
            'tighten the test'
        );

        expect(text).toContain('Turn 1 (failed): fix the bug\nResult: blocked on a decision');
        expect(text).toContain('Turn 2 (succeeded): option B\nResult: opened the PR');
        expect(text.indexOf('Turn 1')).toBeLessThan(text.indexOf('Turn 2'));
        expect(text.endsWith('New instruction:\n\ntighten the test')).toBe(true);
    });

    it('names an engine-written step by its node, never quoting its prompt', () => {
        const text = renderFollowUpRecap(
            [turn({ command: null, workflowNode: 'merge-conflict-autofix--repair', output: 'MERGE-UP-TO-DATE' })],
            'again'
        );

        expect(text).toContain('Turn 1 (succeeded): (workflow step: merge-conflict-autofix--repair)');
        expect(text).toContain('Result: MERGE-UP-TO-DATE');
    });

    it('stays within the command limit, keeping the newest turns and counting the dropped ones', () => {
        const big = 'x'.repeat(5_000);
        const turns = Array.from({ length: 40 }, (_, i) => turn({ command: `turn-${i} ${big}`, output: big }));

        const text = renderFollowUpRecap(turns, 'again');

        expect(text.length).toBeLessThanOrEqual(COMMAND_LIMIT);
        expect(text).toMatch(/\(\d+ earlier turns omitted\)/);
        expect(text).toContain('turn-39 ');
        expect(text).not.toContain('turn-0 ');
    });

    it('budgets the whole delivered command, the new instruction included', () => {
        const command = 'c'.repeat(COMMAND_LIMIT - 4_000);
        const turns = Array.from({ length: 10 }, (_, i) => turn({ command: `turn-${i}`, output: 'r'.repeat(1_400) }));

        const text = renderFollowUpRecap(turns, command);

        expect(text.length).toBeLessThanOrEqual(COMMAND_LIMIT);
        expect(text).toContain('turn-9');
        expect(text.endsWith(`New instruction:\n\n${command}`)).toBe(true);
    });

    it('delivers the command untouched when no recap turn fits beside it', () => {
        const command = 'c'.repeat(COMMAND_LIMIT);

        expect(renderFollowUpRecap([turn()], command)).toBe(command);
    });
});

describe('renderWakeCommand', () => {
    it('renders one line per child, naming its repository, status and pull request', () => {
        const children: SettledChild[] = [
            { rootJobId: 'a', repo: 'acme/web', status: 'succeeded', prUrl: 'https://github.com/acme/web/pull/7' },
            { rootJobId: 'b', repo: null, status: 'stopped', prUrl: null },
        ];
        expect(renderWakeCommand(children)).toEqual({
            command:
                'Factory: 2 tasks you started have settled.\n' +
                '- Task a (acme/web): succeeded, pull request https://github.com/acme/web/pull/7\n' +
                '- Task b (no repository): stopped\n' +
                'Read each result with get_task_result, then continue: follow up, retry or stop a task with the task tools, or finish.',
            count: 2,
        });
        expect(renderWakeCommand(children.slice(1)).command.split('\n')[0]).toBe(
            'Factory: a task you started has settled.'
        );
    });

    it('renders only the children that fit under the command limit', () => {
        const children: SettledChild[] = Array.from({ length: 20 }, (_, i) => ({
            rootJobId: `child-${i}`,
            repo: 'acme/web',
            status: 'succeeded',
            prUrl: 'https://' + 'x'.repeat(2040),
        }));
        const { command, count } = renderWakeCommand(children);
        expect(command.length).toBeLessThanOrEqual(COMMAND_LIMIT);
        expect(count).toBeLessThan(20);
        expect(command.split('\n').filter((line) => line.startsWith('- Task '))).toHaveLength(count);
    });
});

describe('renderWaitCommand', () => {
    const answer = (n: number, answered: boolean): TaskWaitAnswer => ({
        requestId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
        taskId: `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`,
        answered,
        status: answered ? 'succeeded' : null,
        state: answered ? 'submitted' : null,
    });

    it('names each request in order from row values, and says what is not answered yet', () => {
        const text = renderWaitCommand('timeout', 'all', [answer(1, true), answer(2, false)]);
        expect(text).toContain('reached its deadline: 1 of 2 requests are answered');
        expect(text.indexOf(answer(1, true).requestId)).toBeLessThan(text.indexOf(answer(2, false).requestId));
        expect(text).toContain(`(task ${answer(1, true).taskId}): succeeded, an answer was submitted`);
        expect(text).toContain(`Request ${answer(2, false).requestId}: not answered yet`);
        expect(text).toContain('read_result');
    });

    it('fits the most requests a wait names under the command limit', () => {
        const all = Array.from({ length: TASK_WAIT_MAX_REQUESTS }, (_, i) => answer(i + 1, i % 2 === 0));
        expect(renderWaitCommand('complete', 'any', all).length).toBeLessThanOrEqual(COMMAND_LIMIT);
    });
});
