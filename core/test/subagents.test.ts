import { describe, expect, it } from 'vitest';
import { parseSubagent, subagentCommand } from '../src/subagents.js';

const FILE = [
    '---',
    'description: "Reviews a change"',
    'model: acme/large#high',
    'permission:',
    '  edit: deny',
    '  bash: ask',
    'steps: 5',
    '---',
    '',
    'Look for bugs.',
    '',
].join('\n');
const withHead = (head: string, prompt = 'Do it.') => `---\n${head}\n---\n${prompt}\n`;

describe('parseSubagent', () => {
    it('reads the name, description, model, permission rules and prompt of an OpenCode agent file', () => {
        expect(parseSubagent(FILE, 'team/reviewer')).toEqual({
            ok: true,
            subagent: {
                name: 'team/reviewer',
                description: 'Reviews a change',
                model: 'acme/large#high',
                permissions: 'edit: deny\nbash: ask',
                prompt: 'Look for bugs.',
            },
        });
        const named = parseSubagent(withHead('name: other\ndescription: >\n  one\n  two # kept'), 'file');
        expect(named).toMatchObject({ subagent: { name: 'other', description: 'one two # kept', model: null } });
    });

    it('does not offer a primary, hidden or disabled agent', () => {
        for (const head of [
            'mode: primary',
            'mode: "primary" # the main one',
            'hidden: true',
            'disabled: true',
            'disable: true',
        ]) {
            expect(parseSubagent(withHead(head), 'a'), head).toEqual({ ok: false, reason: 'not_offered' });
        }
        for (const head of ['mode: all', 'mode: subagent', 'description: no mode']) {
            expect(parseSubagent(withHead(head), 'a').ok, head).toBe(true);
        }
    });

    it('calls a file without frontmatter, prompt or a usable name malformed', () => {
        const malformed = { ok: false, reason: 'malformed' };
        expect(parseSubagent('Do it.', 'a')).toEqual(malformed);
        expect(parseSubagent(withHead('mode: all', ''), 'a')).toEqual(malformed);
        expect(parseSubagent(withHead('mode: all'), 'no such')).toEqual(malformed);
    });
});

describe('subagentCommand', () => {
    it('puts the instructions below the request', () => {
        const command = subagentCommand('check it', { name: 'reviewer', prompt: 'Look for bugs.' });
        expect(command.startsWith('check it\n')).toBe(true);
        expect(command).toContain('"reviewer"');
        expect(command.endsWith('\n\nLook for bugs.')).toBe(true);
    });
});
