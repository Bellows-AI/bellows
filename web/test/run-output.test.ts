import { describe, expect, it } from 'vitest';
import { outputParts, paragraphsOf } from '../src/run-output.js';

const E = '\x1b[0m';

describe('run output', () => {
    it('separates tool lines and command output from the prose', () => {
        const claude = outputParts('Claude session started.\nRunning Bash.\nFixed the loop.\n\nAdded a test.');
        expect(claude.map((part) => [part.kind, part.text])).toEqual([
            ['tool', 'Claude session started.'],
            ['tool', 'Running Bash.'],
            ['text', 'Fixed the loop.'],
            ['text', 'Added a test.'],
        ]);
        const opencode = outputParts(`${E}$ ${E}npm test\nstep 1 ok\nstep 2 ok\n${E}\nFixed the loop.`);
        expect(opencode.map((part) => [part.kind, part.text])).toEqual([
            ['tool', '$ npm test'],
            ['tool', 'step 1 ok\nstep 2 ok'],
            ['text', 'Fixed the loop.'],
        ]);
        expect(JSON.stringify([...claude, ...opencode])).not.toContain('\\u001b');
    });

    it('splits an answer into its paragraphs and keeps single line breaks', () => {
        expect(paragraphsOf('One.\ntwo\n\n\nThree.').map((part) => part.text)).toEqual(['One.\ntwo', 'Three.']);
    });
});
