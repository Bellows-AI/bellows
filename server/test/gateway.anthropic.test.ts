import { NO_MODEL_MESSAGE } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { isRefusal } from '../src/gateway/gateway-route.js';
import { type AnthropicInput, anthropicUpstreamOf } from '../src/gateway/routes/anthropic.js';

const input = (overrides: Partial<AnthropicInput> = {}): AnthropicInput => ({
    env: {},
    org: null,
    platform: {},
    mode: 'self-hosted',
    subscriptionAllowed: false,
    request: { method: 'POST', path: '/v1/messages', query: '', headers: {} },
    ...overrides,
});

const upstreamOf = (overrides: Partial<AnthropicInput> = {}) => {
    const result = anthropicUpstreamOf(input(overrides));
    if (isRefusal(result)) throw new Error(`refused: ${result.code}`);
    return result;
};
const refusalOf = (overrides: Partial<AnthropicInput> = {}) => {
    const result = anthropicUpstreamOf(input(overrides));
    if (!isRefusal(result)) throw new Error('expected a refusal');
    return result;
};
const withBeta = (beta?: string): AnthropicInput['request'] => ({
    method: 'POST',
    path: '/v1/messages',
    query: '',
    headers: beta === undefined ? {} : { 'anthropic-beta': beta },
});
const NO_MODEL = { refused: true, status: 403, code: 'NO_MODEL', message: NO_MODEL_MESSAGE };

describe('anthropic upstream', () => {
    it('sends a member API key to the default endpoint as x-api-key', () => {
        const result = upstreamOf({ env: { ANTHROPIC_API_KEY: 'sk-member' } });
        expect(result.url.href).toBe('https://api.anthropic.com/v1/messages');
        expect(result.headers).toEqual({ 'x-api-key': 'sk-member' });
    });

    it('sends an auth token to the member base URL as a bearer', () => {
        const result = upstreamOf({
            env: { ANTHROPIC_AUTH_TOKEN: 'or-key', ANTHROPIC_BASE_URL: 'https://openrouter.example/api' },
        });
        expect(result.url.href).toBe('https://openrouter.example/api/v1/messages');
        expect(result.headers).toEqual({ authorization: 'Bearer or-key' });
    });

    it('removes a trailing /v1 from the base so the path is not doubled', () => {
        const result = upstreamOf({ env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://litellm:4000/v1/' } });
        expect(result.url.href).toBe('http://litellm:4000/v1/messages');
    });

    it('falls back to the platform key when the env does not carry the name', () => {
        const result = upstreamOf({ platform: { ANTHROPIC_API_KEY: 'sk-platform' } });
        expect(result.headers).toEqual({ 'x-api-key': 'sk-platform' });
        expect(result.source).toBe('platform');
    });

    it('never fills a name the claim carries empty from the platform key', () => {
        const result = upstreamOf({
            mode: 'cloud',
            env: {
                ANTHROPIC_API_KEY: '',
                ANTHROPIC_AUTH_TOKEN: 'member-bearer',
                ANTHROPIC_BASE_URL: 'https://proxy.example',
            },
            platform: { ANTHROPIC_API_KEY: 'sk-platform' },
        });
        expect(result.headers).toEqual({ authorization: 'Bearer member-bearer' });
        expect(JSON.stringify(result.headers)).not.toContain('sk-platform');
    });

    it('prefers the member key, then the organization key, then the platform key', () => {
        const org = { ANTHROPIC_API_KEY: 'sk-org' };
        const platform = { ANTHROPIC_API_KEY: 'sk-platform' };
        const fromOrg = upstreamOf({ env: {}, org, platform });
        expect(fromOrg.headers).toEqual({ 'x-api-key': 'sk-org' });
        expect(fromOrg.source).toBe('org');
        const fromMember = upstreamOf({ env: { ANTHROPIC_API_KEY: 'sk-member' }, org, platform });
        expect(fromMember.headers).toEqual({ 'x-api-key': 'sk-member' });
        expect(fromMember.source).toBe('member');
        expect(refusalOf({ env: { ANTHROPIC_API_KEY: '' }, org, platform })).toEqual(NO_MODEL);
    });

    it('refuses with NO_MODEL when no credential exists anywhere', () => {
        expect(refusalOf()).toEqual(NO_MODEL);
    });

    it('forwards a subscription token as a bearer and merges the oauth beta flag', () => {
        const platform = { CLAUDE_CODE_OAUTH_TOKEN: 'oat-platform' };
        const bearer = 'Bearer oat-platform';
        expect(upstreamOf({ platform, request: withBeta('a,b') }).headers).toEqual({
            authorization: bearer,
            'anthropic-beta': 'a,b,oauth-2025-04-20',
        });
        expect(upstreamOf({ platform, request: withBeta('a,oauth-2025-04-20') }).headers).toEqual({
            authorization: bearer,
            'anthropic-beta': 'a,oauth-2025-04-20',
        });
        expect(upstreamOf({ platform, request: withBeta() }).headers).toEqual({
            authorization: bearer,
            'anthropic-beta': 'oauth-2025-04-20',
        });
    });

    it('forwards a member subscription token in self-hosted mode', () => {
        const result = upstreamOf({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'oat-member' } });
        expect(result.headers).toEqual({ authorization: 'Bearer oat-member', 'anthropic-beta': 'oauth-2025-04-20' });
        expect(result.source).toBe('member');
    });

    it('prefers an API key over a subscription token', () => {
        const result = upstreamOf({
            env: { ANTHROPIC_API_KEY: 'sk-member' },
            platform: { CLAUDE_CODE_OAUTH_TOKEN: 'oat-platform' },
        });
        expect(result.headers).toEqual({ 'x-api-key': 'sk-member' });
    });

    it('does not fill the subscription token from the platform or the organization seam in cloud for an unlisted organization', () => {
        const cloud = { mode: 'cloud', subscriptionAllowed: false } as const;
        expect(refusalOf({ ...cloud, platform: { CLAUDE_CODE_OAUTH_TOKEN: 'oat-platform' } })).toEqual(NO_MODEL);
        expect(refusalOf({ ...cloud, org: { CLAUDE_CODE_OAUTH_TOKEN: 'oat-org' } })).toEqual(NO_MODEL);
        const listed = upstreamOf({
            mode: 'cloud',
            subscriptionAllowed: true,
            platform: { CLAUDE_CODE_OAUTH_TOKEN: 'oat-platform' },
        });
        expect(listed.headers).toEqual({ authorization: 'Bearer oat-platform', 'anthropic-beta': 'oauth-2025-04-20' });
    });

    it('refuses unsafe model endpoints in cloud and allows an in-cluster one self-hosted', () => {
        const unsafe = [
            'http://proxy.example',
            'https://localhost:9',
            'https://127.0.0.1',
            'https://[::1]',
            'https://169.254.169.254',
            'ftp://proxy.example',
        ];
        for (const base of unsafe) {
            const refused = refusalOf({ mode: 'cloud', env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: base } });
            expect(refused).toMatchObject({ refused: true, status: 403, code: 'MODEL_UPSTREAM_REFUSED' });
        }
        const local = upstreamOf({ env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'http://litellm:4000' } });
        expect(local.url.href).toBe('http://litellm:4000/v1/messages');
    });

    it('never sends the platform key to a member base URL in cloud', () => {
        const refused = refusalOf({
            mode: 'cloud',
            env: { ANTHROPIC_BASE_URL: 'https://proxy.example' },
            platform: { ANTHROPIC_API_KEY: 'sk-platform' },
        });
        expect(refused).toEqual(NO_MODEL);
        expect(JSON.stringify(refused)).not.toContain('sk-platform');
    });

    it('keeps the platform key beside a member redirect when self-hosted', () => {
        const result = upstreamOf({
            env: { ANTHROPIC_BASE_URL: 'http://proxy.internal:8080' },
            platform: { ANTHROPIC_API_KEY: 'sk-platform' },
        });
        expect(result.url.href).toBe('http://proxy.internal:8080/v1/messages');
        expect(result.headers).toEqual({ 'x-api-key': 'sk-platform' });
    });
});
