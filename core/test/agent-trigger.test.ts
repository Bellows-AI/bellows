import { describe, expect, it } from 'vitest';
import { isBotAuthor, parseAgentComment, permissionRank, untrustedInputGaps } from '../src/agent-trigger.js';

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
