import { COMMAND_LIMIT } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { renderWakeCommand, type SettledChild } from '../src/orchestration/wake-command.js';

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
