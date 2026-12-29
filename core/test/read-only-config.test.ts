import { describe, expect, it, vi } from 'vitest';
import { STORED_CREDENTIAL_PREFIX } from '../src/deployment-mode.js';
import { MODEL_PROVIDERS, type ModelProvider } from '../src/model-providers.js';
import {
    type ReadOnlyConfigInput,
    readOnlyExecutorConfig,
    READ_ONLY_MODEL_INVALID_MESSAGE,
    READ_ONLY_NO_CONNECTION_MESSAGE,
    READ_ONLY_NO_MODEL_MESSAGE,
    READ_ONLY_PROVIDER_REFUSED_MESSAGE,
} from '../src/read-only-config.js';

const RELAY = 'http://127.0.0.1:18788/openai';
const input = (over: Partial<ReadOnlyConfigInput>): ReadOnlyConfigInput => ({
    type: 'opencode',
    provider: null,
    model: 'anthropic/claude-x-1',
    modelFromCredential: false,
    limit: null,
    ...over,
});
const claude = (over: Partial<ReadOnlyConfigInput>) => readOnlyExecutorConfig(input({ type: 'claude-code', ...over }));
const opencode = (over: Partial<ReadOnlyConfigInput>) => readOnlyExecutorConfig(input(over));

/** The built OpenCode configuration, parsed; fails on a refusal. */
const configOf = (over: Partial<ReadOnlyConfigInput>) => {
    const built = opencode(over);
    if (!built.ok) throw new Error(built.message);
    expect(Object.keys(built.env)).toEqual(['OPENCODE_CONFIG_CONTENT']);
    return JSON.parse(built.env.OPENCODE_CONFIG_CONTENT as string) as {
        model: string;
        provider: Record<string, { models: Record<string, { limit: unknown }> }>;
    };
};

describe('readOnlyExecutorConfig: the built configuration equals the expected object exactly', () => {
    it.each([
        ['anthropic', 'claude-x-1', 'anthropic', 'claude-x-1'],
        ['anthropic', 'anthropic/claude-x-1', 'anthropic', 'claude-x-1'],
        ['litellm', 'vendor/model-x', 'anthropic', 'vendor/model-x'],
        ['openai', 'openai/gpt-x', 'openai', 'gpt-x'],
        ['openrouter', 'openrouter/vendor/model-x:free', 'openrouter', 'vendor/model-x:free'],
        ['openrouter', 'vendor/model-x', 'openrouter', 'vendor/model-x'],
        ['openai-compatible', 'custom/local-a', 'custom', 'local-a'],
    ] as const)('OpenCode, a %s connection, model %s', (provider, model, id, name) => {
        expect(configOf({ provider, model })).toEqual({
            model: `${id}/${name}`,
            provider: {
                [id]: {
                    ...(id === 'custom' ? { npm: '@ai-sdk/openai-compatible' } : {}),
                    options: { apiKey: 'gateway', baseURL: `${RELAY}/${id}` },
                    models: { [name]: { name, tool_call: true, limit: { context: 200_000, output: 32_000 } } },
                },
            },
        });
    });

    it.each(['anthropic', 'openai', 'openrouter'])('OpenCode with no connection takes the prefix %s', (id) => {
        expect(configOf({ model: `${id}/vendor/model-x` })).toEqual(
            configOf({ provider: id as ModelProvider, model: `${id}/vendor/model-x` })
        );
    });

    it.each([null, 'anthropic', 'litellm', 'openrouter', 'subscription'] as const)(
        'Claude Code, connection %s: the model and nothing else',
        (provider) => {
            expect(claude({ provider, model: 'claude-x-1' })).toEqual({
                ok: true,
                env: { ANTHROPIC_MODEL: 'claude-x-1' },
                model: 'claude-x-1',
            });
        }
    );

    it('answers the model id the run is recorded with', () => {
        expect(opencode({ provider: 'litellm', model: 'vendor/model-x' })).toMatchObject({
            ok: true,
            model: 'anthropic/vendor/model-x',
        });
    });
});

describe('the declared limits', () => {
    const limitOf = (limit: ReadOnlyConfigInput['limit']) =>
        configOf({ limit }).provider.anthropic?.models['claude-x-1']?.limit;

    it('takes the executor’s own positive integers, each on its own', () => {
        expect(limitOf({ context: 1_000_000, output: 64_000 })).toEqual({ context: 1_000_000, output: 64_000 });
        expect(limitOf({ context: 8_000 })).toEqual({ context: 8_000, output: 32_000 });
    });

    it('a limit that is not a positive integer falls back to the default', () => {
        for (const bad of [
            0,
            -1,
            1.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            2 ** 60,
            '5',
            '{env:LIMIT}',
            null,
            {},
            [7],
        ]) {
            expect([bad, limitOf({ context: bad, output: bad })]).toEqual([bad, { context: 200_000, output: 32_000 }]);
        }
    });
});

describe('the model id', () => {
    const refused = { ok: false, message: READ_ONLY_MODEL_INVALID_MESSAGE };

    it('that holds a reference, a key prefix or any other character is refused, and the refusal does not quote it', () => {
        for (const model of [
            '{env:MODEL}',
            'anthropic/{provider:Main}',
            'claude-x {env:MODEL}',
            'claude x',
            'claude-x\n',
            'modèle',
            'claude-x"',
            'sk-abcdef',
            'anthropic/sk-ant-abcdef',
            'openrouter/key_abcdef',
            'ghp_abcdef',
            `${STORED_CREDENTIAL_PREFIX}1`,
            `anthropic/${STORED_CREDENTIAL_PREFIX}1`,
            'a'.repeat(201),
        ]) {
            expect([model, opencode({ provider: 'anthropic', model })]).toEqual([model, refused]);
            expect([model, claude({ model })]).toEqual([model, refused]);
            expect(READ_ONLY_MODEL_INVALID_MESSAGE).not.toContain(model);
        }
    });

    it('the board resolved from a stored credential is refused, however it reads', () => {
        expect(opencode({ modelFromCredential: true })).toEqual(refused);
        expect(claude({ model: 'claude-x-1', modelFromCredential: true })).toEqual(refused);
    });

    it('with nothing after the provider prefix is refused', () => {
        expect(opencode({ provider: 'anthropic', model: 'anthropic/' })).toEqual(refused);
    });

    it('dated and vendor-prefixed model names pass', () => {
        for (const model of [
            'claude-opus-4-5-20251101',
            'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
            'claude-sonnet-4@20250514',
            'vendor/a-very-long-model-name-with-many-parts-2025-09-29:free',
            'Qwen/Qwen3_Coder-480B',
            'a'.repeat(200),
        ]) {
            expect([model, claude({ model })]).toMatchObject([model, { ok: true, model }]);
        }
    });
});

describe('what cannot run read-only', () => {
    it('no model: Claude Code gets no ANTHROPIC_MODEL, OpenCode is refused', () => {
        for (const model of [null, '']) {
            expect(claude({ model })).toEqual({ ok: true, env: {}, model: null });
            expect(opencode({ provider: 'anthropic', model })).toEqual({
                ok: false,
                message: READ_ONLY_NO_MODEL_MESSAGE,
            });
        }
    });

    it('OpenCode with neither a connection nor a built-in prefix is refused, naming the connection', () => {
        for (const model of ['my-proxy/model-x', 'model-x', 'custom/model-x', 'toString/model-x']) {
            expect([model, opencode({ model })]).toEqual([
                model,
                { ok: false, message: READ_ONLY_NO_CONNECTION_MESSAGE },
            ]);
        }
        expect(READ_ONLY_NO_CONNECTION_MESSAGE).toContain('provider connection');
    });

    it('a provider the executor type cannot use is refused', () => {
        const refusal = { ok: false, message: READ_ONLY_PROVIDER_REFUSED_MESSAGE };
        expect(opencode({ provider: 'subscription' })).toEqual(refusal);
        expect(claude({ provider: 'openai', model: 'gpt-x' })).toEqual(refusal);
        expect(claude({ provider: 'openai-compatible', model: 'local-a' })).toEqual(refusal);
    });

    it('a provider with no operation row is refused', async () => {
        vi.resetModules();
        vi.doMock('../src/read-only-model-operations.js', () => ({ hasReadOnlyModelOperations: () => false }));
        try {
            const fresh = await import('../src/read-only-config.js');
            const refusal = { ok: false, message: READ_ONLY_PROVIDER_REFUSED_MESSAGE };
            for (const provider of MODEL_PROVIDERS) {
                expect([provider, fresh.readOnlyExecutorConfig(input({ provider }))]).toEqual([provider, refusal]);
            }
            expect(fresh.readOnlyExecutorConfig(input({ type: 'claude-code', model: null }))).toEqual(refusal);
        } finally {
            vi.doUnmock('../src/read-only-model-operations.js');
            vi.resetModules();
        }
    });
});
