import { describe, expect, it } from 'vitest';
import { currentActivity } from '../src/activity.js';

const E = '\x1b[0m';
const COMMAND = `${E}\n> build · model-x\n${E}\n${E}$ ${E}npm test\nstep 1 ok\n\nstep 2 ok\n${E}\n`;
const WITH_PROSE = `${COMMAND}Fixed the loop.\n\nAdded a test.\n`;

describe('currentActivity', () => {
    it('shows the first line of the prose after the newest Claude tool line', () => {
        const tail = 'Claude session started.\nRunning Bash.\nFixed the loop.\n\nAdded a test.\n';
        expect(currentActivity(tail)).toBe('Fixed the loop.');
    });

    it('shows a tool line when it is newest', () => {
        expect(currentActivity('Fixed the loop.\nRunning Edit.\n')).toBe('Running Edit.');
    });

    it('skips OpenCode command output and shows the first line of the prose after it', () => {
        expect(currentActivity(WITH_PROSE)).toBe('Fixed the loop.');
    });

    it('shows the OpenCode command, not its output, when the output is newest', () => {
        expect(currentActivity(COMMAND)).toBe('$ npm test');
    });

    it('shows the second of two Claude text messages in a row, split by the escape boundary', () => {
        expect(currentActivity(`One.\n${E}\nTwo.\n`)).toBe('Two.');
    });

    it('cuts a long line after a whole word with an ellipsis', () => {
        const cut = currentActivity('word '.repeat(60))!;
        expect(cut.endsWith('word…')).toBe(true);
        expect([...cut].length).toBeLessThanOrEqual(200);
        expect(currentActivity('x'.repeat(500))).toBe(`${'x'.repeat(199)}…`);
    });

    it('answers null for a tail that says nothing', () => {
        expect(currentActivity(null)).toBeNull();
        expect(currentActivity('\n\n')).toBeNull();
    });
});
