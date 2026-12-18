import { describe, expect, it } from 'vitest';
import { withoutModelRoute } from '../src/routes/jobs/claim-model-route.js';
import { makeClaim } from './helpers-claim.js';

const claudeClaim = (env?: Record<string, string>, gatewayToken = 'gwt_x') =>
    makeClaim({
        id: 'j1',
        command: 'run',
        leaseToken: 'l1',
        executorType: 'claude-code',
        gatewayToken,
        ...(env ? { env } : {}),
    });

describe('withoutModelRoute', () => {
    it('removes every model credential, endpoint, routing name and blank from a Claude Code claim env', () => {
        const input = claudeClaim({
            ANTHROPIC_API_KEY: 'sk-conn',
            ANTHROPIC_AUTH_TOKEN: '',
            ANTHROPIC_BASE_URL: 'https://proxy.example',
            OPENROUTER_API_KEY: '',
            CLAUDE_CODE_USE_BEDROCK: '1',
            ANTHROPIC_MODEL: 'm',
            MEMBER_VAR: 'v',
        });
        const before = structuredClone(input);
        expect(withoutModelRoute(input).env).toEqual({ ANTHROPIC_MODEL: 'm', MEMBER_VAR: 'v' });
        expect(input).toEqual(before);
    });

    it('strips model names from the profile settings env and keeps every other key', () => {
        const config =
            '{"model":"m","env":{"ANTHROPIC_BASE_URL":"https://proxy.example","ANTHROPIC_AUTH_TOKEN":"x","KEEP":"1"},"permissions":{"allow":["Bash(ls)"]}}';
        const out = withoutModelRoute(claudeClaim({ CLAUDE_CODE_CONFIG_CONTENT: config }));
        expect(JSON.parse(out.env?.CLAUDE_CODE_CONFIG_CONTENT ?? '')).toEqual({
            model: 'm',
            env: { KEEP: '1' },
            permissions: { allow: ['Bash(ls)'] },
        });
    });

    it('treats a null executor type as the default Claude Code executor', () => {
        const input = { ...claudeClaim({ ANTHROPIC_API_KEY: 'k', MEMBER_VAR: 'v' }), executorType: null };
        expect(withoutModelRoute(input).env).toEqual({ MEMBER_VAR: 'v' });
    });

    it('leaves OpenCode, token-less and refused claims untouched', () => {
        const opencode = { ...claudeClaim({ ANTHROPIC_API_KEY: 'k' }), executorType: 'opencode' as const };
        const tokenless = claudeClaim({ ANTHROPIC_API_KEY: 'k' }, '');
        const refused = { ...claudeClaim(), executorRefusal: 'no model' };
        for (const claim of [opencode, tokenless, refused]) expect(withoutModelRoute(claim)).toEqual(claim);
    });
});
