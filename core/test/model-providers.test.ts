import { describe, expect, it } from 'vitest';
import { CLOUD, DEPLOYMENT_MODES, SELF_HOSTED } from '../src/deployment-mode.js';
import { CLAUDE_CODE, OPENCODE } from '../src/executors.js';
import {
    CLAUDE_CODE_CREDENTIAL_NAMES,
    CLAUDE_GATEWAY_NAMES,
    claimCredentialEnv,
    claudeCodeCredentialScope,
    currentProvider,
    executorBaseUrl,
    hasModelKey,
    inferProvider,
    isModelProvider,
    MODEL_PROVIDERS,
    modelFitsProvider,
    modelKeyRequired,
    NO_MODEL_MESSAGE,
    normalizeModelId,
    OPENROUTER_ANTHROPIC_BASE_URL,
    providerSupportsAgent,
    openRouterClaudeWiring,
    PROVIDER_AGENTS,
    PROVIDER_BASE_URL_ENV,
    PROVIDER_ENV,
    providerAvailable,
    providerEnvNames,
    stackClaudeCodeEnv,
} from '../src/model-providers.js';

describe('MODEL_PROVIDERS', () => {
    it('lists the providers a member can bring a key for, in display order', () => {
        expect(MODEL_PROVIDERS).toEqual([
            'anthropic',
            'openrouter',
            'openai',
            'litellm',
            'openai-compatible',
            'subscription',
        ]);
    });

    it('recognizes exactly the listed ids', () => {
        for (const id of MODEL_PROVIDERS) expect(isModelProvider(id)).toBe(true);
        for (const other of ['Anthropic', 'claude', '', null, 1, undefined]) expect(isModelProvider(other)).toBe(false);
    });
});

describe('provider env, agents and availability', () => {
    it('names the key each provider stores', () => {
        expect(PROVIDER_ENV).toEqual({
            anthropic: 'ANTHROPIC_API_KEY',
            openrouter: 'OPENROUTER_API_KEY',
            openai: 'OPENAI_API_KEY',
            litellm: 'ANTHROPIC_API_KEY',
            'openai-compatible': 'OPENAI_COMPATIBLE_API_KEY',
            subscription: 'CLAUDE_CODE_OAUTH_TOKEN',
        });
    });

    it('names the base-URL variable each provider takes, none for a subscription', () => {
        expect(PROVIDER_BASE_URL_ENV).toEqual({
            anthropic: 'ANTHROPIC_BASE_URL',
            openrouter: 'OPENROUTER_BASE_URL',
            openai: 'OPENAI_BASE_URL',
            litellm: 'ANTHROPIC_BASE_URL',
            'openai-compatible': null,
            subscription: null,
        });
        expect(providerEnvNames('openrouter')).toEqual(['OPENROUTER_API_KEY', 'OPENROUTER_BASE_URL']);
        expect(providerEnvNames('subscription')).toEqual(['CLAUDE_CODE_OAUTH_TOKEN']);
    });

    it('allows each provider its agents, the first being the default', () => {
        expect(PROVIDER_AGENTS).toEqual({
            anthropic: [CLAUDE_CODE, OPENCODE],
            openrouter: [OPENCODE, CLAUDE_CODE],
            openai: [OPENCODE],
            litellm: [CLAUDE_CODE, OPENCODE],
            'openai-compatible': [OPENCODE],
            subscription: [CLAUDE_CODE],
        });
    });

    it('offers a subscription only where the subscription token is allowed', () => {
        expect(providerAvailable('subscription', true)).toBe(true);
        expect(providerAvailable('subscription', false)).toBe(false);
        for (const provider of ['anthropic', 'openrouter', 'openai', 'litellm', 'openai-compatible'] as const) {
            for (const allowed of [true, false]) expect(providerAvailable(provider, allowed)).toBe(true);
        }
    });
});

describe('inferProvider', () => {
    it('reads the provider from the names a scope holds, a base URL beside an Anthropic key being LiteLLM', () => {
        expect(inferProvider([])).toBeNull();
        expect(inferProvider(['GITHUB_TOKEN'])).toBeNull();
        expect(inferProvider(['ANTHROPIC_API_KEY'])).toBe('anthropic');
        expect(inferProvider(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'])).toBe('litellm');
        expect(inferProvider(['OPENROUTER_API_KEY'])).toBe('openrouter');
        expect(inferProvider(['OPENAI_API_KEY'])).toBe('openai');
        expect(inferProvider(['CLAUDE_CODE_OAUTH_TOKEN'])).toBe('subscription');
    });
});

describe('executorBaseUrl', () => {
    const SAVED_FORMS = ['http://proxy:4000/v1', 'http://proxy:4000/v1/', 'http://proxy:4000/', 'http://proxy:4000'];

    it('gives Claude Code the base URL without a trailing /v1, whichever form was saved', () => {
        for (const url of SAVED_FORMS) {
            expect(executorBaseUrl('litellm', CLAUDE_CODE, url)).toBe('http://proxy:4000');
        }
    });

    it('gives OpenCode the base URL with exactly one /v1, whichever form was saved', () => {
        for (const url of SAVED_FORMS) {
            expect(executorBaseUrl('litellm', OPENCODE, url)).toBe('http://proxy:4000/v1');
        }
        expect(executorBaseUrl('anthropic', OPENCODE, 'https://gw.example.test/v1')).toBe('https://gw.example.test/v1');
    });

    it('keeps a path prefix and leaves the other providers untouched', () => {
        expect(executorBaseUrl('litellm', CLAUDE_CODE, 'https://gw.example.test/litellm/v1')).toBe(
            'https://gw.example.test/litellm'
        );
        expect(executorBaseUrl('litellm', OPENCODE, 'https://gw.example.test/litellm/v1')).toBe(
            'https://gw.example.test/litellm/v1'
        );
        for (const provider of ['openai-compatible', 'openai', 'openrouter'] as const) {
            for (const agent of [CLAUDE_CODE, OPENCODE]) {
                expect(executorBaseUrl(provider, agent, 'https://models.example.test/v1/')).toBe(
                    'https://models.example.test/v1/'
                );
            }
        }
    });
});

describe('currentProvider', () => {
    it('reads the provider from the names a scope holds, in provider order', () => {
        expect(currentProvider(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'])).toBe('litellm');
        expect(currentProvider(['ANTHROPIC_API_KEY'])).toBe('anthropic');
        expect(currentProvider(['OPENROUTER_API_KEY'])).toBe('openrouter');
        expect(currentProvider([])).toBeNull();
        expect(currentProvider(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'])).toBe('anthropic');
        expect(currentProvider(['OPENAI_API_KEY', 'OPENROUTER_API_KEY'])).toBe('openrouter');
        expect(currentProvider(['CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'])).toBe('openai');
    });
});

describe('Claude Code takes its model credentials from one scope', () => {
    it('names what Claude Code reads for its model, and nothing another agent reads', () => {
        expect([...CLAUDE_CODE_CREDENTIAL_NAMES].sort()).toEqual(
            [
                'ANTHROPIC_API_KEY',
                'ANTHROPIC_AUTH_TOKEN',
                'ANTHROPIC_BASE_URL',
                'CLAUDE_CODE_OAUTH_TOKEN',
                'OPENROUTER_API_KEY',
            ].sort()
        );
    });

    it('the highest scope naming any of them owns them; another provider’s key is no trigger', () => {
        expect(claudeCodeCredentialScope([['ANTHROPIC_API_KEY'], ['OPENROUTER_API_KEY'], []])).toBe(1);
        expect(claudeCodeCredentialScope([['ANTHROPIC_API_KEY'], ['OTHER'], ['OPENAI_API_KEY']])).toBe(0);
        expect(claudeCodeCredentialScope([['OTHER'], [], ['OPENAI_BASE_URL']])).toBe(-1);
    });

    it('drops a lower scope’s Claude Code names and stacks the rest, the higher scope winning', () => {
        expect(
            stackClaudeCodeEnv([
                { ANTHROPIC_API_KEY: 'org', ANTHROPIC_BASE_URL: 'https://org.example.test', SHARED: 'org', A: 'a' },
                { OPENROUTER_API_KEY: 'mine', SHARED: 'mine' },
                {},
            ])
        ).toEqual({ A: 'a', SHARED: 'mine', OPENROUTER_API_KEY: 'mine' });
        expect(stackClaudeCodeEnv([{ ANTHROPIC_API_KEY: 'org' }, {}, { OPENAI_API_KEY: 'repo' }])).toEqual({
            ANTHROPIC_API_KEY: 'org',
            OPENAI_API_KEY: 'repo',
        });
        expect(stackClaudeCodeEnv([{}, { OPENROUTER_API_KEY: 'mine' }, { ANTHROPIC_API_KEY: 'repo' }])).toEqual({
            ANTHROPIC_API_KEY: 'repo',
        });
    });
});

describe('normalizeModelId', () => {
    it('prefixes an OpenCode model with the provider that serves it, once', () => {
        expect(normalizeModelId('anthropic', OPENCODE, 'claude-sonnet-4-5')).toBe('anthropic/claude-sonnet-4-5');
        expect(normalizeModelId('anthropic', OPENCODE, 'anthropic/claude-sonnet-4-5')).toBe(
            'anthropic/claude-sonnet-4-5'
        );
        expect(normalizeModelId('openrouter', OPENCODE, 'anthropic/claude-sonnet-4.5')).toBe(
            'openrouter/anthropic/claude-sonnet-4.5'
        );
        expect(normalizeModelId('openai', OPENCODE, 'gpt-5')).toBe('openai/gpt-5');
        expect(normalizeModelId('litellm', OPENCODE, 'claude-sonnet-4-5')).toBe('anthropic/claude-sonnet-4-5');
    });

    it('keeps a Claude Code model as given, an OpenRouter `anthropic/<model>` included', () => {
        expect(normalizeModelId('anthropic', CLAUDE_CODE, 'claude-sonnet-4-5')).toBe('claude-sonnet-4-5');
        expect(normalizeModelId('openrouter', CLAUDE_CODE, 'anthropic/claude-sonnet-4.5')).toBe(
            'anthropic/claude-sonnet-4.5'
        );
    });
});

describe('openRouterClaudeWiring', () => {
    const KEY = 'sk-or-test-value';

    it('points Claude Code at OpenRouter with the member key and blanks the platform Anthropic key', () => {
        expect(openRouterClaudeWiring({ OPENROUTER_API_KEY: KEY, OTHER: 'x' }, CLAUDE_CODE)).toEqual({
            ANTHROPIC_BASE_URL: OPENROUTER_ANTHROPIC_BASE_URL,
            ANTHROPIC_AUTH_TOKEN: KEY,
            ANTHROPIC_API_KEY: '',
        });
        expect(OPENROUTER_ANTHROPIC_BASE_URL).toBe('https://openrouter.ai/api');
    });

    it('wires nothing for opencode, without an OpenRouter key, or when the env already names an Anthropic credential or host', () => {
        expect(openRouterClaudeWiring({ OPENROUTER_API_KEY: KEY }, OPENCODE)).toBeNull();
        expect(openRouterClaudeWiring({}, CLAUDE_CODE)).toBeNull();
        expect(openRouterClaudeWiring({ OPENROUTER_API_KEY: '' }, CLAUDE_CODE)).toBeNull();
        for (const name of [
            'ANTHROPIC_API_KEY',
            'CLAUDE_CODE_OAUTH_TOKEN',
            'ANTHROPIC_AUTH_TOKEN',
            'ANTHROPIC_BASE_URL',
        ]) {
            expect(openRouterClaudeWiring({ OPENROUTER_API_KEY: KEY, [name]: 'member-value' }, CLAUDE_CODE)).toBeNull();
        }
    });
});

describe('claimCredentialEnv', () => {
    const bearer = { ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: 't' };

    it('wires OpenRouter for Claude Code, its platform key blank, in both modes', () => {
        for (const mode of DEPLOYMENT_MODES) {
            expect(claimCredentialEnv({ OPENROUTER_API_KEY: 'k' }, CLAUDE_CODE, mode)).toEqual(
                openRouterClaudeWiring({ OPENROUTER_API_KEY: 'k' }, CLAUDE_CODE)
            );
            expect(claimCredentialEnv({ OPENROUTER_API_KEY: 'k' }, OPENCODE, mode)).toEqual({});
        }
    });

    it('in cloud, blanks the platform key beside any other member redirect without the member key', () => {
        expect(claimCredentialEnv(bearer, CLAUDE_CODE, CLOUD)).toEqual({ ANTHROPIC_API_KEY: '' });
        expect(claimCredentialEnv(bearer, OPENCODE, CLOUD)).toEqual({ ANTHROPIC_API_KEY: '' });
        expect(claimCredentialEnv({ ...bearer, ANTHROPIC_API_KEY: 'member' }, CLAUDE_CODE, CLOUD)).toEqual({});
    });

    it('self-hosted keeps a member redirect beside the platform key: nothing is blanked', () => {
        expect(claimCredentialEnv(bearer, CLAUDE_CODE, SELF_HOSTED)).toEqual({});
        expect(claimCredentialEnv({ OPENAI_BASE_URL: 'https://proxy.example.test' }, OPENCODE, SELF_HOSTED)).toEqual(
            {}
        );
    });
});

describe('hasModelKey', () => {
    it('Claude Code runs on an Anthropic key or token, a subscription token, or an OpenRouter key (its claim wiring)', () => {
        for (const name of [
            'ANTHROPIC_API_KEY',
            'ANTHROPIC_AUTH_TOKEN',
            'CLAUDE_CODE_OAUTH_TOKEN',
            'OPENROUTER_API_KEY',
        ]) {
            expect(hasModelKey([name], null, CLAUDE_CODE)).toBe(true);
        }
        expect(hasModelKey(['OPENAI_API_KEY', 'ANTHROPIC_BASE_URL', 'GITHUB_TOKEN'], null, CLAUDE_CODE)).toBe(false);
        expect(hasModelKey([], {}, CLAUDE_CODE)).toBe(false);
    });

    it('OpenCode runs on an Anthropic, OpenRouter or OpenAI key, and on nothing else', () => {
        for (const name of ['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY']) {
            expect(hasModelKey([name], null, OPENCODE)).toBe(true);
        }
        expect(hasModelKey(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'], null, OPENCODE)).toBe(false);
    });

    it('counts a credential the executor profile holds: a Claude Code `env` key, an OpenCode provider `apiKey`', () => {
        expect(hasModelKey([], { env: { ANTHROPIC_API_KEY: 'stored-credential:r' } }, CLAUDE_CODE)).toBe(true);
        expect(hasModelKey([], { env: { ANTHROPIC_API_KEY: '' } }, CLAUDE_CODE)).toBe(false);
        expect(hasModelKey([], { env: { SOME_ACCESS_TOKEN: 'x' } }, CLAUDE_CODE)).toBe(false);
        const provider = { provider: { anthropic: { options: { apiKey: 'stored-credential:r' } } } };
        expect(hasModelKey([], provider, OPENCODE)).toBe(true);
        expect(hasModelKey([], provider, CLAUDE_CODE)).toBe(false);
        expect(hasModelKey([], { provider: { anthropic: { options: { apiKey: '' } } } }, OPENCODE)).toBe(false);
    });

    it('counts only a key the run will have: a Claude Code profile env that clears a key removes it', () => {
        expect(hasModelKey(['ANTHROPIC_API_KEY'], { env: { ANTHROPIC_API_KEY: '' } }, CLAUDE_CODE)).toBe(false);
        expect(
            hasModelKey(['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'], { env: { ANTHROPIC_API_KEY: '' } }, CLAUDE_CODE)
        ).toBe(true);
    });

    it('OpenCode counts a literal provider apiKey, or `{env:NAME}` when NAME is present; nothing else', () => {
        const withKey = (options: Record<string, unknown>) => ({ provider: { custom: { options } } });
        expect(hasModelKey([], withKey({ apiKey: 'sk-literal' }), OPENCODE)).toBe(true);
        expect(hasModelKey(['PRESENT'], withKey({ apiKey: '{env:PRESENT}' }), OPENCODE)).toBe(true);
        expect(hasModelKey(['PRESENT'], withKey({ apiKey: '{env:MISSING}' }), OPENCODE)).toBe(false);
        expect(hasModelKey([], withKey({ apiKey: '{file:/run/key}' }), OPENCODE)).toBe(false);
        expect(hasModelKey([], withKey({ password: 'p' }), OPENCODE)).toBe(false);
        expect(hasModelKey([], withKey({ accessToken: 't' }), OPENCODE)).toBe(false);
    });

    it('is required in cloud only', () => {
        expect(modelKeyRequired(CLOUD)).toBe(true);
        expect(modelKeyRequired(SELF_HOSTED)).toBe(false);
        expect(NO_MODEL_MESSAGE).toBe(
            'Connect a provider in Settings → Providers and executors, or ask an admin to connect one for the organization.'
        );
    });
});

describe('openai-compatible provider', () => {
    it('is a model provider that only OpenCode can run', () => {
        expect(isModelProvider('openai-compatible')).toBe(true);
        expect(providerSupportsAgent('openai-compatible', OPENCODE)).toBe(true);
        expect(providerSupportsAgent('openai-compatible', CLAUDE_CODE)).toBe(false);
    });

    it("counts as the OpenCode run's model key when selected", () => {
        expect(hasModelKey([], {}, OPENCODE, 'openai-compatible')).toBe(true);
        expect(hasModelKey([], {}, OPENCODE)).toBe(false);
    });

    it('accepts any model id, a known vendor prefix included', () => {
        expect(modelFitsProvider('openai-compatible', OPENCODE, 'anthropic/claude-x')).toBe(true);
    });

    it('prefixes a stored OpenCode model id with the fixed custom provider id, once', () => {
        expect(normalizeModelId('openai-compatible', OPENCODE, 'local-a')).toBe('custom/local-a');
        expect(normalizeModelId('openai-compatible', OPENCODE, 'custom/local-a')).toBe('custom/local-a');
    });

    it('names the Claude Code model names a gateway route replaces', () => {
        expect([...CLAUDE_GATEWAY_NAMES].sort()).toEqual(
            [
                'ANTHROPIC_API_KEY',
                'ANTHROPIC_AUTH_TOKEN',
                'ANTHROPIC_BASE_URL',
                'CLAUDE_CODE_OAUTH_TOKEN',
                'OPENROUTER_API_KEY',
                'OPENROUTER_BASE_URL',
                'CLAUDE_CODE_USE_BEDROCK',
                'CLAUDE_CODE_USE_VERTEX',
                'CLAUDE_CODE_USE_FOUNDRY',
                'ANTHROPIC_BEDROCK_BASE_URL',
                'ANTHROPIC_VERTEX_BASE_URL',
            ].sort()
        );
    });
});
