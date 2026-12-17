import { NO_MODEL_MESSAGE } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { isRefusal } from '../src/gateway/gateway-route.js';
import { type OpenAiInput, openAiUpstreamOf } from '../src/gateway/routes/openai.js';

const input = (overrides: Partial<OpenAiInput> = {}): OpenAiInput => ({
    slug: 'openai',
    config: {},
    env: {},
    org: null,
    platform: {},
    mode: 'self-hosted',
    request: { method: 'POST', path: '/chat/completions', query: '', headers: {} },
    ...overrides,
});

const upstreamOf = (overrides: Partial<OpenAiInput> = {}) => {
    const result = openAiUpstreamOf(input(overrides));
    if (isRefusal(result)) throw new Error(`refused: ${result.code}`);
    return result;
};
const NO_MODEL = { refused: true, status: 403, code: 'NO_MODEL', message: NO_MODEL_MESSAGE };
const block = (slug: string, options: Record<string, unknown>) => ({ provider: { [slug]: { options } } });

describe('openai upstream', () => {
    it('sends a block key as a bearer to the block endpoint and keeps path and query', () => {
        const result = upstreamOf({
            config: block('openai', { apiKey: 'sk-conn', baseURL: 'https://llm.example.test/v1' }),
            request: { method: 'POST', path: '/chat/completions', query: 'stream=1', headers: {} },
        });
        expect(result.url.href).toBe('https://llm.example.test/v1/chat/completions?stream=1');
        expect(result.headers).toEqual({ authorization: 'Bearer sk-conn' });
        expect(result.source).toBe('member');
    });

    it('sends the anthropic block key as x-api-key', () => {
        const result = upstreamOf({
            slug: 'anthropic',
            config: block('anthropic', { apiKey: 'sk-litellm', baseURL: 'https://litellm.example.test/v1' }),
            request: { method: 'POST', path: '/messages', query: '', headers: {} },
        });
        expect(result.headers).toEqual({ 'x-api-key': 'sk-litellm' });
        expect(result.url.href).toBe('https://litellm.example.test/v1/messages');
    });

    it('takes the member model env name and the default endpoint when the config holds no block', () => {
        const result = upstreamOf({
            env: { OPENAI_API_KEY: 'sk-m' },
            request: { method: 'POST', path: '/responses', query: '', headers: {} },
        });
        expect(result.url.href).toBe('https://api.openai.com/v1/responses');
        expect(result.headers).toEqual({ authorization: 'Bearer sk-m' });
        expect(result.source).toBe('member');
    });

    it('falls back to the organization key, then to the platform key', () => {
        const platform = { OPENROUTER_API_KEY: 'sk-plat' };
        const viaOrg = upstreamOf({ slug: 'openrouter', org: { OPENROUTER_API_KEY: 'sk-org' }, platform });
        expect(viaOrg.url.href).toBe('https://openrouter.ai/api/v1/chat/completions');
        expect(viaOrg.headers).toEqual({ authorization: 'Bearer sk-org' });
        expect(viaOrg.source).toBe('org');
        const viaPlatform = upstreamOf({ slug: 'openrouter', org: null, platform });
        expect(viaPlatform.headers).toEqual({ authorization: 'Bearer sk-plat' });
        expect(viaPlatform.source).toBe('platform');
    });

    it('does not use the platform key when the claim carries the model name, even empty', () => {
        expect(
            openAiUpstreamOf(input({ env: { OPENAI_API_KEY: '' }, platform: { OPENAI_API_KEY: 'sk-plat' } }))
        ).toEqual(NO_MODEL);
    });

    it('closes the platform key behind a member redirect, in the config or the env, in cloud only', () => {
        const redirected = block('openai', { baseURL: 'https://llm.example.test/v1' });
        const platform = { OPENAI_API_KEY: 'sk-plat' };
        expect(openAiUpstreamOf(input({ config: redirected, platform, mode: 'cloud' }))).toEqual(NO_MODEL);
        const open = upstreamOf({ config: redirected, platform, mode: 'self-hosted' });
        expect(open.url.href).toBe('https://llm.example.test/v1/chat/completions');
        expect(open.headers).toEqual({ authorization: 'Bearer sk-plat' });
        expect(open.source).toBe('platform');
        const env = { OPENROUTER_BASE_URL: 'https://llm.example.test/v1' };
        const only = { OPENROUTER_API_KEY: 'sk-plat' };
        expect(openAiUpstreamOf(input({ slug: 'openrouter', env, platform: only, mode: 'cloud' }))).toEqual(NO_MODEL);
        expect(upstreamOf({ slug: 'openrouter', env, platform: only }).headers).toEqual({
            authorization: 'Bearer sk-plat',
        });
    });

    it('refuses an endpoint cloud does not allow and accepts it self-hosted', () => {
        const config = block('openai', { apiKey: 'sk-1', baseURL: 'http://llm.example.test/v1' });
        expect(openAiUpstreamOf(input({ config, mode: 'cloud' }))).toMatchObject({
            refused: true,
            status: 403,
            code: 'MODEL_UPSTREAM_REFUSED',
        });
        expect(upstreamOf({ config }).headers).toEqual({ authorization: 'Bearer sk-1' });
    });

    it('answers 404 for an unknown provider id and never sends the placeholder as a key', () => {
        expect(openAiUpstreamOf(input({ slug: 'my-proxy' }))).toEqual({
            refused: true,
            status: 404,
            code: 'UNKNOWN_MODEL_ROUTE',
            message: 'This model route does not exist.',
        });
        expect(openAiUpstreamOf(input({ config: block('openai', { apiKey: 'gateway' }) }))).toEqual(NO_MODEL);
    });
});
