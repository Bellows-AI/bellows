import { describe, expect, it } from 'vitest';
import {
    isBotAuthor,
    parseAgentComment,
    parseAgentFollowUp,
    permissionRank,
    untrustedInputGaps,
} from '../src/agent-trigger.js';

describe('agent comment grammar', () => {
    it('parses the command and the rest after the mention', () => {
        expect(parseAgentComment('@bellows triage look at the failing test\nand the log')).toEqual({
            command: 'triage',
            rest: 'look at the failing test\nand the log',
        });
        expect(parseAgentComment('@bellows triage')).toEqual({ command: 'triage', rest: '' });
    });

    it('ignores code blocks, quotes, indented code and mid-sentence mentions', () => {
        const ignored = [
            '```\n@bellows triage\n```',
            '~~~\n@bellows triage\n~~~',
            '> @bellows triage',
            '    @bellows triage',
            'thanks @bellows triage',
            '@bellowsbot triage',
            'a@bellows triage',
        ];
        for (const body of ignored) expect(parseAgentComment(body), body).toBeNull();
        expect(parseAgentComment('```\n@bellows x\n```\n@bellows triage fix it')).toEqual({
            command: 'triage',
            rest: 'fix it',
        });
    });

    it('matches the mention and the command in any case and reads CRLF', () => {
        expect(parseAgentComment('@Bellows  TRIAGE   Fix it\r\nnow')).toEqual({
            command: 'triage',
            rest: 'Fix it\nnow',
        });
    });

    it('refuses a missing, overlong or malformed command', () => {
        const bodies = [
            '@bellows',
            '@bellows   ',
            '@bellows -x go',
            '@bellows triage_x go',
            `@bellows ${'a'.repeat(64)}`,
            '',
        ];
        for (const body of bodies) expect(parseAgentComment(body), body).toBeNull();
    });
});

describe('agent follow-up grammar', () => {
    it('splits a follow-up comment into an optional word, the rest and the whole text', () => {
        const cases: [string, { word: string | null; rest: string; text: string }][] = [
            [
                '@bellows triage look at it\nand more',
                { word: 'triage', rest: 'look at it\nand more', text: 'triage look at it\nand more' },
            ],
            ['@bellows please fix the test!', { word: 'please', rest: 'fix the test!', text: 'please fix the test!' }],
            ['@bellows ? what now', { word: null, rest: '? what now', text: '? what now' }],
            ['@bellows\nplease continue', { word: 'please', rest: 'continue', text: 'please continue' }],
            ['@bellows triage', { word: 'triage', rest: '', text: 'triage' }],
        ];
        for (const [body, expected] of cases) expect(parseAgentFollowUp(body), body).toEqual(expected);
    });

    it('finds no follow-up text in code, quotes, bare mentions or an empty comment', () => {
        const none = [
            '```\n@bellows triage\n```',
            '> @bellows triage',
            '    @bellows triage',
            'thanks @bellows triage',
            '@bellowsbot go',
            '@bellows',
            '@bellows   \n  \n',
            '',
        ];
        for (const body of none) expect(parseAgentFollowUp(body), body).toBeNull();
        expect(parseAgentFollowUp('```\n@bellows x\n```\n@bellows triage fix it')).toEqual({
            word: 'triage',
            rest: 'fix it',
            text: 'triage fix it',
        });
        expect(parseAgentComment('@bellows triage_x go')).toBeNull();
        expect(parseAgentComment('@bellows')).toBeNull();
    });
});

describe('agent trigger helpers', () => {
    it('recognises bot authors', () => {
        expect(isBotAuthor('ci[bot]', 'User')).toBe(true);
        expect(isBotAuthor('Octo', 'Bot')).toBe(true);
        expect(isBotAuthor('octocat', 'User')).toBe(false);
        expect(isBotAuthor('octocat', null)).toBe(false);
    });

    it('ranks permissions and gives an unknown label no rank', () => {
        const labels = ['none', 'read', 'triage', 'write', 'maintain', 'admin', 'custom'];
        expect(labels.map(permissionRank)).toEqual([-1, 0, 1, 2, 3, 4, null]);
    });

    it('lists the external text keys an agent declares as trusted', () => {
        expect(
            untrustedInputGaps([
                { name: 'title', untrusted: false },
                { name: 'body', untrusted: true },
                { name: 'comment' },
                { name: 'pr' },
                { name: 'labels', untrusted: false },
            ])
        ).toEqual(['title', 'comment', 'labels']);
    });
});
