import { describe, expect, it } from 'vitest';
import { fingerprintOf } from '../src/agents/invoke-agent.js';
import { parseInvokeBody } from '../src/routes/agent-invoke-input.js';

const FINGERPRINT_BEFORE = 'e3e8d423cefcdde8d0e89af90c4890c762d83818b000eea41756b4637e89877e';

describe('parseInvokeBody', () => {
    it('reads only the seven invoke fields: a workflow, an executor or an access in the body changes nothing', () => {
        const parsed = parseInvokeBody({
            input: { issue: 'x' },
            repo: 'acme/web',
            base_branch: 'main',
            dedupe_key: 'k1',
            reply: { github_pr: 'acme/web#7' },
            source_url: 'https://github.com/acme/web/actions/runs/1',
            revision: 'a'.repeat(40),
            source: 'ui',
            access: 'write',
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
                revision: 'a'.repeat(40),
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
            value: {
                input: null,
                repo: null,
                baseBranch: null,
                dedupeKey: null,
                reply: null,
                sourceUrl: null,
                revision: null,
            },
        });
        for (const revision of ['main', 'a'.repeat(39), 'A'.repeat(40), '', 5, {}]) {
            expect([revision, codeOf({ revision })]).toEqual([revision, 'BAD_REVISION']);
        }
    });
});

describe('fingerprintOf', () => {
    it('fingerprints the request independent of key order', () => {
        const a = fingerprintOf({ input: { a: 1, b: 2 } });
        expect(fingerprintOf({ input: { b: 2, a: 1 } })).toBe(a);
        expect(fingerprintOf({ input: { a: 1 } })).not.toBe(a);
    });
});

describe('fingerprintOf: the revision', () => {
    it('counts a revision, and leaves a call without one as it was before the field existed', () => {
        const asked = { input: { a: 1 }, repo: null, baseBranch: null, reply: null };
        expect(fingerprintOf({ ...asked, revision: 'a'.repeat(40) })).not.toBe(fingerprintOf(asked));
        expect(fingerprintOf({ ...asked, revision: 'a'.repeat(40) })).not.toBe(
            fingerprintOf({ ...asked, revision: 'b'.repeat(40) })
        );
        // The value the release before stored for this call: a repeat after the upgrade is still a repeat.
        expect(fingerprintOf({ ...asked, revision: null })).toBe(FINGERPRINT_BEFORE);
    });
});
