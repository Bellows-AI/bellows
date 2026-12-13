import { describe, expect, it } from 'vitest';
import { fingerprintOf } from '../src/agents/invoke-agent.js';
import { parseInvokeBody } from '../src/routes/agent-invoke-input.js';

describe('parseInvokeBody', () => {
    it('reads only the six invoke fields', () => {
        const parsed = parseInvokeBody({
            input: { issue: 'x' },
            repo: 'acme/web',
            base_branch: 'main',
            dedupe_key: 'k1',
            reply: { github_pr: 'acme/web#7' },
            source_url: 'https://github.com/acme/web/actions/runs/1',
            source: 'ui',
            actor: { kind: 'user' },
            executor: 'other',
            workflow: 'w',
            skills: ['s'],
            bot_user_id: 'b',
        });
        expect(parsed).toEqual({
            ok: true,
            value: {
                input: { issue: 'x' },
                repo: 'acme/web',
                baseBranch: 'main',
                dedupeKey: 'k1',
                reply: { github_pr: 'acme/web#7' },
                sourceUrl: 'https://github.com/acme/web/actions/runs/1',
            },
        });
    });

    it('validates the invoke body', () => {
        const codeOf = (fields: Record<string, unknown>) => {
            const parsed = parseInvokeBody(fields);
            return parsed.ok ? 'ok' : parsed.code;
        };
        expect(codeOf({ input: [] })).toBe('BAD_AGENT_INPUT');
        expect(codeOf({ repo: 5 })).toBe('BAD_REPO');
        expect(codeOf({ base_branch: '' })).toBe('BAD_BASE_BRANCH');
        expect(codeOf({ dedupe_key: '' })).toBe('BAD_DEDUPE_KEY');
        expect(codeOf({ dedupe_key: 'a\u0001b' })).toBe('BAD_DEDUPE_KEY');
        expect(codeOf({ dedupe_key: 'k'.repeat(257) })).toBe('BAD_DEDUPE_KEY');
        expect(codeOf({ source_url: 5 })).toBe('BAD_SOURCE_URL');
        expect(parseInvokeBody({})).toEqual({
            ok: true,
            value: { input: null, repo: null, baseBranch: null, dedupeKey: null, reply: null, sourceUrl: null },
        });
    });
});

describe('fingerprintOf', () => {
    it('fingerprints the request independent of key order', () => {
        const a = fingerprintOf({ input: { a: 1, b: 2 } });
        expect(fingerprintOf({ input: { b: 2, a: 1 } })).toBe(a);
        expect(fingerprintOf({ input: { a: 1 } })).not.toBe(a);
    });
});
