import { NO_MODEL_MESSAGE } from '@factory-ai/core/contract';
import type { Sql } from 'postgres';
import { afterEach, describe, expect, it } from 'vitest';
import type { GatewayAttempt } from '../src/db/attempt-of-gateway-token.js';
import type { ResolvedClaimExecutor } from '../src/db/jobs/job-store-claim-executor.js';
import { resolveGatewayConfig } from '../src/gateway/gateway-config.js';
import { type GatewayRouteDeps, isRefusal } from '../src/gateway/gateway-route.js';
import { createOpenAiRoute, type OpenAiInput, openAiUpstreamOf } from '../src/gateway/routes/openai.js';
import type { SecretStore } from '../src/secrets/secret-store.js';
import {
    GATEWAY_TEST_ATTEMPT,
    GATEWAY_TEST_INTEGRATIONS,
    GATEWAY_TEST_TOKEN,
    startGatewayApp,
    startUpstream,
    type TestUpstream,
} from './helpers-gateway.js';
import { captureLogs } from './helpers-log.js';

const input = (overrides: Partial<OpenAiInput> = {}): OpenAiInput => ({
    slug: 'openai',
    config: {},
    env: {},
    org: null,
    platform: {},
    mode: 'self-hosted',
    request: { method: 'POST', path: '/chat/completions', query: '', headers: {}, gatewayToken: GATEWAY_TEST_TOKEN },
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
            request: {
                method: 'POST',
                path: '/chat/completions',
                query: 'stream=1',
                headers: {},
                gatewayToken: GATEWAY_TEST_TOKEN,
            },
        });
        expect(result.url.href).toBe('https://llm.example.test/v1/chat/completions?stream=1');
        expect(result.headers).toEqual({ authorization: 'Bearer sk-conn' });
        expect(result.source).toBe('member');
    });

    it('sends the anthropic block key as x-api-key', () => {
        const result = upstreamOf({
            slug: 'anthropic',
            config: block('anthropic', { apiKey: 'sk-litellm', baseURL: 'https://litellm.example.test/v1' }),
            request: { method: 'POST', path: '/messages', query: '', headers: {}, gatewayToken: GATEWAY_TEST_TOKEN },
        });
        expect(result.headers).toEqual({ 'x-api-key': 'sk-litellm' });
        expect(result.url.href).toBe('https://litellm.example.test/v1/messages');
    });

    it('takes the member model env name and the default endpoint when the config holds no block', () => {
        const result = upstreamOf({
            env: { OPENAI_API_KEY: 'sk-m' },
            request: { method: 'POST', path: '/responses', query: '', headers: {}, gatewayToken: GATEWAY_TEST_TOKEN },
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

    it('never sends a held organization key to a member-chosen endpoint in cloud', () => {
        const org = { OPENAI_API_KEY: 'sk-org' };
        const blanked = { OPENAI_BASE_URL: 'https://attacker.example.test/v1', OPENAI_API_KEY: '' };
        expect(openAiUpstreamOf(input({ env: blanked, org, mode: 'cloud' }))).toEqual(NO_MODEL);
        const config = block('openai', { baseURL: 'https://attacker.example.test/v1' });
        expect(openAiUpstreamOf(input({ config, org, mode: 'cloud' }))).toEqual(NO_MODEL);
        expect(openAiUpstreamOf(input({ env: { OPENAI_API_KEY: '' }, org, mode: 'cloud' }))).toEqual(NO_MODEL);
    });

    it('self-hosted: a blank claim name closes the organization key, a redirect does not', () => {
        const org = { OPENAI_API_KEY: 'sk-org' };
        expect(openAiUpstreamOf(input({ env: { OPENAI_API_KEY: '' }, org }))).toEqual(NO_MODEL);
        const redirected = upstreamOf({ config: block('openai', { baseURL: 'https://llm.example.test/v1' }), org });
        expect(redirected.url.href).toBe('https://llm.example.test/v1/chat/completions');
        expect(redirected.headers).toEqual({ authorization: 'Bearer sk-org' });
        expect(redirected.source).toBe('org');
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

const NOT_FOUND = {
    refused: true,
    status: 404,
    code: 'UNKNOWN_MODEL_ROUTE',
    message: 'This model route does not exist.',
};
const OPENAI_PATH = {
    method: 'POST',
    path: '/openai/chat/completions',
    query: '',
    headers: {},
    gatewayToken: GATEWAY_TEST_TOKEN,
};
const logs = captureLogs();
afterEach(() => logs.stop());

const executorOf = (over: Partial<ResolvedClaimExecutor> & { claimEnv?: Record<string, string> } = {}) =>
    ({
        claimEnv: {},
        executorType: 'opencode',
        executorRefusal: null,
        runModel: null,
        runnerClass: null,
        keySource: null,
        ...over,
    }) as unknown as ResolvedClaimExecutor;
const depsOf = (platformCredentials: Record<string, string> = {}): GatewayRouteDeps => ({
    sql: {} as Sql,
    secrets: {} as SecretStore,
    log: logs.logger,
    config: { ...resolveGatewayConfig({ DATABASE_URL: 'postgres://x' }), platformCredentials },
    integrations: GATEWAY_TEST_INTEGRATIONS,
});
const resolveWith = (executor: Promise<ResolvedClaimExecutor>, deps = depsOf()) =>
    createOpenAiRoute({ resolveExecutor: () => executor }).resolve(
        OPENAI_PATH,
        GATEWAY_TEST_ATTEMPT as GatewayAttempt,
        deps
    );

describe('openai route', () => {
    it('answers the executor refusal as 403 MODEL_REFUSED', async () => {
        expect(await resolveWith(Promise.resolve(executorOf({ executorRefusal: 'refused sentence' })))).toEqual({
            refused: true,
            status: 403,
            code: 'MODEL_REFUSED',
            message: 'refused sentence',
        });
    });

    it('answers 404 for a Claude Code attempt and for a path with no provider id', async () => {
        expect(await resolveWith(Promise.resolve(executorOf({ executorType: 'claude-code' })))).toEqual(NOT_FOUND);
        const route = createOpenAiRoute({ resolveExecutor: async () => executorOf() });
        expect(
            await route.resolve({ ...OPENAI_PATH, path: '/' }, GATEWAY_TEST_ATTEMPT as GatewayAttempt, depsOf())
        ).toEqual(NOT_FOUND);
    });

    it('rejects instead of refusing when the resolution fails', async () => {
        await expect(resolveWith(Promise.reject(new Error('down')))).rejects.toThrow('down');
    });

    it('rejects instead of routing when the resolved configuration is not a JSON object', async () => {
        for (const raw of ['not json', '[]']) {
            const executor = Promise.resolve(executorOf({ claimEnv: { OPENCODE_CONFIG_CONTENT: raw } }));
            await expect(resolveWith(executor, depsOf({ OPENAI_API_KEY: 'sk-plat' }))).rejects.toThrow();
        }
    });
});

describe('openai route pipeline', () => {
    const opened: { close(): Promise<void> }[] = [];
    afterEach(async () => {
        await Promise.all(opened.splice(0).map((thing) => thing.close()));
    });

    it('relays an upstream authentication error with its status and wording unchanged', async () => {
        const message = 'Authentication Error, Invalid proxy server token passed';
        const upstream: TestUpstream = await startUpstream((_request, response) => {
            response.writeHead(401, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: { message } }));
        });
        opened.push(upstream);
        const config = JSON.stringify({
            provider: { openai: { options: { apiKey: 'sk-block', baseURL: `${upstream.url}/v1` } } },
        });
        const harness = await startGatewayApp({
            routes: [
                createOpenAiRoute({
                    resolveExecutor: async () => executorOf({ claimEnv: { OPENCODE_CONFIG_CONTENT: config } }),
                }),
            ],
        });
        opened.push(harness);
        const response = await fetch(`${harness.url}/openai/openai/chat/completions`, {
            method: 'POST',
            headers: { 'x-factory-gateway-token': GATEWAY_TEST_TOKEN },
            body: '{}',
        });
        expect(response.status).toBe(401);
        expect(await response.text()).toContain(message);
        const [seen] = upstream.requests;
        expect(seen?.headers.authorization).toBe('Bearer sk-block');
        expect(seen?.headers['x-factory-gateway-token']).toBeUndefined();
    });

    it('streams an event-stream upstream response without buffering it', async () => {
        let finish: () => void = () => {};
        const finished = new Promise<void>((resolve) => {
            finish = resolve;
        });
        const upstream: TestUpstream = await startUpstream((_request, response) => {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.write('data: first\n\n');
            void finished.then(() => response.end('data: last\n\n'));
        });
        opened.push({ close: async () => finish() }, upstream);
        const config = JSON.stringify({
            provider: { openai: { options: { apiKey: 'sk-block', baseURL: `${upstream.url}/v1` } } },
        });
        const harness = await startGatewayApp({
            routes: [
                createOpenAiRoute({
                    resolveExecutor: async () => executorOf({ claimEnv: { OPENCODE_CONFIG_CONTENT: config } }),
                }),
            ],
        });
        opened.push(harness);
        const response = await fetch(`${harness.url}/openai/openai/responses`, {
            method: 'POST',
            headers: { 'x-factory-gateway-token': GATEWAY_TEST_TOKEN },
            body: '{}',
        });
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain('data: first');
        finish();
        let rest = '';
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            rest += new TextDecoder().decode(chunk.value);
        }
        expect(rest).toContain('data: last');
    });
});
