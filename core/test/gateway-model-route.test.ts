import { describe, expect, it } from 'vitest';
import { modelRouteSlugMessage, modelRouteUnroutedKeyMessage, routeOpenCodeClaim } from '../src/gateway-model-route.js';

type Config = Record<string, unknown>;

const envOf = (config: Config, extra: Record<string, string> = {}): Record<string, string> => ({
    ...extra,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
});

function routed(env: Record<string, string>): { claimEnv: Record<string, string>; config: Config } {
    const result = routeOpenCodeClaim(env);
    if ('refusal' in result) throw new Error(`refused: ${result.refusal}`);
    return { claimEnv: result.claimEnv, config: JSON.parse(result.claimEnv.OPENCODE_CONFIG_CONTENT ?? '{}') as Config };
}

describe('routeOpenCodeClaim', () => {
    it('routes a provider block holding a key through the relay and keeps its other options', () => {
        const { config } = routed(
            envOf({
                provider: {
                    gw: {
                        npm: '@ai-sdk/openai-compatible',
                        options: { apiKey: 'sk-1', baseURL: 'https://gw.example.test/v1' },
                        models: { m: {} },
                    },
                },
            })
        );
        expect(config.provider).toEqual({
            gw: {
                npm: '@ai-sdk/openai-compatible',
                options: { apiKey: 'gateway', baseURL: 'http://127.0.0.1:18788/openai/gw' },
                models: { m: {} },
            },
        });
    });

    it('leaves a block with no key, and a config with no provider, alone', () => {
        for (const config of [
            { provider: { p: { options: { baseURL: 'https://p.example.test' } } } },
            { provider: { p: { options: { baseURL: 'https://p.example.test', apiKey: '' } } } },
            {},
        ] as Config[]) {
            const env = envOf(config);
            const { claimEnv, config: out } = routed(env);
            expect(out.provider).toEqual(config.provider);
            expect('provider' in out).toBe('provider' in config);
            expect(claimEnv).toEqual(env);
        }
    });

    it('returns the env unchanged when it holds no OpenCode config and no model key', () => {
        expect(routeOpenCodeClaim({ MY_OWN: 'x' })).toEqual({ claimEnv: { MY_OWN: 'x' } });
        const bad = routeOpenCodeClaim({ OPENCODE_CONFIG_CONTENT: 'not json', OPENAI_API_KEY: 'k' });
        expect('claimEnv' in bad && bad.claimEnv.OPENCODE_CONFIG_CONTENT).toBe('not json');
        expect('claimEnv' in bad && bad.claimEnv.OPENAI_API_KEY).toBe('');
    });

    it('routes the built-in provider of a model env name and blanks the name', () => {
        const { claimEnv, config } = routed({ OPENAI_API_KEY: 'sk-member', OPENCODE_CONFIG_CONTENT: '{}' });
        expect(claimEnv.OPENAI_API_KEY).toBe('');
        expect((config.provider as Config).openai).toEqual({
            options: { apiKey: 'gateway', baseURL: 'http://127.0.0.1:18788/openai/openai' },
        });
    });

    it('routes the provider of the configured model when no key is present anywhere', () => {
        const { config } = routed(envOf({ model: 'openai/gpt-5' }));
        expect((config.provider as Config).openai).toEqual({
            options: { apiKey: 'gateway', baseURL: 'http://127.0.0.1:18788/openai/openai' },
        });
        expect(config.model).toBe('openai/gpt-5');
    });

    it('routes a built-in provider named only by small_model', () => {
        const { config } = routed(envOf({ model: 'custom-host/m', small_model: 'openrouter/fast' }));
        expect((config.provider as Config).openrouter).toEqual({
            options: { apiKey: 'gateway', baseURL: 'http://127.0.0.1:18788/openai/openrouter' },
        });
    });

    it('routes a built-in provider named only by an agent model', () => {
        const { config } = routed(envOf({ agent: { build: { model: 'anthropic/claude' }, plan: { mode: 'x' } } }));
        expect((config.provider as Config).anthropic).toEqual({
            options: { apiKey: 'gateway', baseURL: 'http://127.0.0.1:18788/openai/anthropic' },
        });
    });

    it('routes a built-in provider named only by a command model', () => {
        const { config } = routed(envOf({ command: { review: { template: 'x', model: 'openai/gpt-5' } } }));
        expect((config.provider as Config).openai).toEqual({
            options: { apiKey: 'gateway', baseURL: 'http://127.0.0.1:18788/openai/openai' },
        });
    });

    it('routes a built-in provider named only by a mode model', () => {
        const { config } = routed(envOf({ mode: { build: { model: 'openrouter/fast' } } }));
        expect((config.provider as Config).openrouter).toEqual({
            options: { apiKey: 'gateway', baseURL: 'http://127.0.0.1:18788/openai/openrouter' },
        });
    });

    it('refuses a provider id the gateway path cannot carry', () => {
        expect(routeOpenCodeClaim(envOf({ provider: { my_proxy: { options: { apiKey: 'sk-1' } } } }))).toEqual({
            refusal: modelRouteSlugMessage('my_proxy'),
        });
    });

    describe('a key outside options.apiKey', () => {
        const CANARY = 'CANARY-opencode-provider-key';
        const own = (headers: Config): Config => ({ gw: { options: { headers } } });
        const model = (options: Config): Config => ({ gw: { models: { m: { options } } } });
        const placements: [string, Config, string][] = [
            ['an Authorization header', own({ Authorization: `Bearer ${CANARY}` }), 'the header "Authorization"'],
            ['a Cookie header', own({ Cookie: `session=${CANARY}` }), 'the header "Cookie"'],
            ['a made-up vendor header', own({ 'X-Vendor-Token': CANARY }), 'the header "X-Vendor-Token"'],
            ['a Cookie header on a model', model({ headers: { Cookie: CANARY } }), 'the header "Cookie"'],
            [
                'a vendor header on a model',
                model({ headers: { 'X-Vendor-Token': CANARY } }),
                'the header "X-Vendor-Token"',
            ],
            [
                'a header beside a routed apiKey',
                { gw: { options: { apiKey: 'sk-1', headers: { 'X-Goog-Api-Key': CANARY } } } },
                'the header "X-Goog-Api-Key"',
            ],
            ['a model-level apiKey', model({ apiKey: CANARY }), "an apiKey in a model's options"],
        ];

        it.each(placements)('refuses %s, naming it and never the value', (_name, provider, where) => {
            const result = routeOpenCodeClaim(envOf({ provider }, { OPENAI_API_KEY: 'sk-held' }));
            expect(result).toEqual({ refusal: modelRouteUnroutedKeyMessage('gw', where) });
            expect(JSON.stringify(result)).not.toContain(CANARY);
        });

        it('leaves the headers known to carry no credential alone, at both levels', () => {
            const headers = {
                'Anthropic-Version': '2023-06-01',
                'User-Agent': 'app',
                'X-Title': 'app',
                'HTTP-Referer': 'x',
            };
            const provider = { gw: { options: { headers }, models: { m: { options: { headers, temperature: 1 } } } } };
            expect(routed(envOf({ provider })).config.provider).toEqual(provider);
        });
    });

    it('blanks OPENAI_COMPATIBLE_API_KEY without adding a provider', () => {
        const result = routeOpenCodeClaim({ OPENAI_COMPATIBLE_API_KEY: 'sk-c' });
        expect(result).toEqual({ claimEnv: { OPENAI_COMPATIBLE_API_KEY: '' } });
    });

    it('adds no provider for a model of an unknown provider', () => {
        const env = envOf({ model: 'custom-host/m' });
        expect(routeOpenCodeClaim(env)).toEqual({ claimEnv: env });
    });
});
