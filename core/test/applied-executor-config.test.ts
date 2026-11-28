import { describe, expect, it } from 'vitest';
import {
    appliedExecutorConfig,
    missingProviderKeyMessage,
    ownExecutorKeys,
    referencedNames,
    resolveConfigReferences,
} from '../src/applied-executor-config.js';

const CLAUDE = {
    type: 'claude-code',
    provider: 'anthropic',
    connectionName: 'Anthropic',
    baseUrl: null,
    model: 'claude-sonnet-5-5',
} as const;
const OPENCODE_FIELDS = {
    type: 'opencode',
    provider: 'openai',
    connectionName: 'OpenAI',
    baseUrl: 'https://gw.example.test/v1',
    model: 'openai/gpt-x',
} as const;
const CUSTOM = {
    type: 'opencode',
    provider: 'openai-compatible',
    connectionName: 'Local',
    baseUrl: 'https://models.example.test/v1',
    model: 'custom/local-a',
} as const;

describe('appliedExecutorConfig', () => {
    it('gives Claude Code the model and the key by reference, over the executor’s own keys', () => {
        const own = { permissions: { allow: ['Bash(ls)'] }, env: { FOO: '{env:FOO_SECRET}' } };
        expect(appliedExecutorConfig({ ...CLAUDE, own })).toEqual({
            model: 'claude-sonnet-5-5',
            env: { FOO: '{env:FOO_SECRET}', ANTHROPIC_API_KEY: '{provider:Anthropic}' },
            permissions: { allow: ['Bash(ls)'] },
        });
    });

    it('lets the generated key and endpoint win over stale stored copies', () => {
        const own = { env: { ANTHROPIC_API_KEY: 'sk-stale' }, model: 'stale' };
        const applied = appliedExecutorConfig({ ...CLAUDE, own });
        expect(applied).toEqual({ model: CLAUDE.model, env: { ANTHROPIC_API_KEY: '{provider:Anthropic}' } });
    });

    it('gives OpenCode the provider block with the key by reference and the endpoint', () => {
        expect(appliedExecutorConfig({ ...OPENCODE_FIELDS, own: { share: 'disabled' } })).toEqual({
            model: 'openai/gpt-x',
            share: 'disabled',
            provider: {
                openai: { options: { baseURL: 'https://gw.example.test/v1', apiKey: '{provider:OpenAI}' } },
            },
        });
    });

    it('renders an OpenAI-compatible endpoint as the fixed custom block declaring the model', () => {
        const applied = appliedExecutorConfig({ ...CUSTOM, own: {} }) as {
            provider: { custom: Record<string, unknown> };
        };
        expect(applied.provider.custom).toMatchObject({
            npm: '@ai-sdk/openai-compatible',
            name: 'custom',
            options: { baseURL: CUSTOM.baseUrl, apiKey: '{provider:Local}' },
            models: { 'local-a': { name: 'local-a' } },
        });
    });

    it('generates nothing for a key when the executor has no connection', () => {
        expect(
            appliedExecutorConfig({ ...CLAUDE, provider: null, connectionName: null, own: { env: { A: 'b' } } })
        ).toEqual({ model: CLAUDE.model, env: { A: 'b' } });
    });
});

describe('ownExecutorKeys', () => {
    it('round-trips the executor’s own keys', () => {
        const owns = [
            { permissions: { allow: ['Bash(ls)'] }, env: { FOO: '{env:FOO_SECRET}' } },
            {},
        ];
        for (const own of owns) {
            const applied = appliedExecutorConfig({ ...CLAUDE, own });
            expect(ownExecutorKeys(applied, CLAUDE)).toEqual(own);
        }
        const opencodeOwn = { share: 'disabled', provider: { openai: { options: { timeout: 5 } } } };
        for (const fields of [OPENCODE_FIELDS, CUSTOM]) {
            const applied = appliedExecutorConfig({ ...fields, own: opencodeOwn });
            const stripped = ownExecutorKeys(applied, fields) as Record<string, unknown>;
            expect(stripped.share).toBe('disabled');
            expect(JSON.stringify(stripped)).not.toContain('{provider:');
            expect(JSON.stringify(stripped)).not.toContain('baseURL');
        }
        const applied = appliedExecutorConfig({ ...OPENCODE_FIELDS, own: opencodeOwn });
        expect(ownExecutorKeys(applied, OPENCODE_FIELDS)).toEqual(opencodeOwn);
    });
});

describe('referencedNames', () => {
    it('lists each env and provider name once, from any string value', () => {
        const config = {
            env: { A: '{env:SECRET_A}', B: '{env:SECRET_A}', K: '{provider:Anthropic}' },
            nested: [{ deep: '{env:SECRET_B}' }],
            embedded: 'prefix {env:IGNORED}',
        };
        expect(referencedNames(config)).toEqual([
            { name: 'SECRET_A', kind: 'env' },
            { name: 'Anthropic', kind: 'provider' },
            { name: 'SECRET_B', kind: 'env' },
        ]);
    });
});

describe('resolveConfigReferences', () => {
    const config = { env: { A: '{env:SECRET_A}', K: '{provider:Anthropic}' }, list: ['{env:SECRET_A}', 'plain'] };

    it('replaces exact references in any string value and never mutates the input', () => {
        const out = resolveConfigReferences(config, { env: { SECRET_A: 'a-value' }, providerKey: () => 'sk-key' });
        expect(out.missing).toEqual([]);
        expect(out.config).toEqual({ env: { A: 'a-value', K: 'sk-key' }, list: ['a-value', 'plain'] });
        expect(config.env.A).toBe('{env:SECRET_A}');
    });

    it('names every unresolved reference, an empty value included', () => {
        const out = resolveConfigReferences(config, { env: { SECRET_A: '' }, providerKey: () => undefined });
        expect(out.missing).toEqual([
            { name: 'SECRET_A', kind: 'env' },
            { name: 'Anthropic', kind: 'provider' },
        ]);
    });

    it('names the missing connection without echoing a value', () => {
        expect(missingProviderKeyMessage(['Anthropic'])).toContain('Anthropic');
    });
});
