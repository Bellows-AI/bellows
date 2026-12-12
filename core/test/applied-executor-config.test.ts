import { describe, expect, it } from 'vitest';
import {
    appliedExecutorConfig,
    ConfigDepthError,
    executorConfigRefusal,
    MAX_CONFIG_DEPTH,
    missingProviderKeyMessage,
    ownExecutorKeys,
    referencedNames,
    resolveConfigReferences,
    routeClaudeSecrets,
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
    it('gives Claude Code a LiteLLM endpoint without /v1 however it was saved', () => {
        for (const baseUrl of ['http://proxy:4000/v1', 'http://proxy:4000']) {
            const fields = {
                type: 'claude-code',
                provider: 'litellm',
                connectionName: 'Proxy',
                baseUrl,
                model: 'claude-sonnet-5-5',
            } as const;
            const config = appliedExecutorConfig({ ...fields, own: {} }) as { env: { ANTHROPIC_BASE_URL: string } };
            expect(config.env.ANTHROPIC_BASE_URL).toBe('http://proxy:4000');
        }
    });

    it('gives OpenCode a LiteLLM endpoint with /v1 however it was saved', () => {
        for (const baseUrl of ['http://proxy:4000', 'http://proxy:4000/v1/']) {
            const fields = {
                type: 'opencode',
                provider: 'litellm',
                connectionName: 'Proxy',
                baseUrl,
                model: 'anthropic/claude-sonnet-5-5',
            } as const;
            const config = appliedExecutorConfig({ ...fields, own: {} }) as {
                provider: { anthropic: { options: { baseURL: string } } };
            };
            expect(config.provider.anthropic.options.baseURL).toBe('http://proxy:4000/v1');
        }
    });

    describe('a LiteLLM connection under OpenCode', () => {
        const LITELLM = {
            type: 'opencode',
            provider: 'litellm',
            connectionName: 'Proxy',
            baseUrl: 'http://proxy:4000',
            model: 'anthropic/proxy-model-a',
        } as const;
        const modelsOf = (applied: unknown) =>
            (applied as { provider: { anthropic: { models?: Record<string, unknown> } } }).provider.anthropic.models;

        it('declares the model without the anthropic/ prefix, with the default limit', () => {
            const models = modelsOf(appliedExecutorConfig({ ...LITELLM, own: {} }));
            expect(Object.keys(models ?? {})).toEqual(['proxy-model-a']);
            expect(models?.['proxy-model-a']).toEqual({
                name: 'proxy-model-a',
                limit: { context: 200000, output: 32000 },
            });
        });

        it('keeps every own field of the model entry through a save, for LiteLLM and OpenAI-compatible alike', () => {
            const entry = { options: { reasoning: true }, modalities: { input: ['text'] }, limit: { output: 8192 } };
            const cases = [
                { fields: LITELLM, id: 'anthropic', name: 'proxy-model-a' },
                { fields: CUSTOM, id: 'custom', name: 'local-a' },
            ] as const;
            for (const { fields, id, name } of cases) {
                const own = { provider: { [id]: { models: { [name]: entry } } } };
                const applied = appliedExecutorConfig({ ...fields, own });
                const saved = ownExecutorKeys(applied, fields);
                expect(saved).toEqual(own);
                expect(appliedExecutorConfig({ ...fields, own: saved })).toEqual(applied);
            }
        });

        it('keeps a hand-declared model entry, its own name included, unchanged through a save', () => {
            const own = {
                provider: { anthropic: { models: { 'proxy-model-a': { name: 'Proxy A', options: { x: 1 } } } } },
            };
            const applied = appliedExecutorConfig({ ...LITELLM, own });
            expect(ownExecutorKeys(applied, LITELLM)).toEqual(own);
        });

        it('lets the profile’s own limit win and round-trips through ownExecutorKeys', () => {
            const own = { provider: { anthropic: { models: { 'proxy-model-a': { limit: { output: 8192 } } } } } };
            const applied = appliedExecutorConfig({ ...LITELLM, own });
            expect(modelsOf(applied)?.['proxy-model-a']).toMatchObject({ limit: { context: 200000, output: 8192 } });
            expect(ownExecutorKeys(applied, LITELLM)).toEqual(own);
            expect(ownExecutorKeys(appliedExecutorConfig({ ...LITELLM, own: {} }), LITELLM)).toEqual({});
        });
    });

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

    it('declares a 32000-token output default for an OpenAI-compatible model', () => {
        const applied = appliedExecutorConfig({ ...CUSTOM, own: {} });
        const model = (applied as { provider: { custom: { models: Record<string, unknown> } } }).provider.custom.models[
            'local-a'
        ];
        expect((model as { limit: unknown }).limit).toEqual({ context: 200000, output: 32000 });
    });

    it('lets the profile’s own limit for the connection’s model win over the default', () => {
        const withLimit = (limit: Record<string, number>) => ({
            provider: { custom: { models: { 'local-a': { limit } } } },
        });
        const modelOf = (applied: unknown) =>
            (applied as { provider: { custom: { models: Record<string, unknown> } } }).provider.custom.models[
                'local-a'
            ];
        expect(
            modelOf(appliedExecutorConfig({ ...CUSTOM, own: withLimit({ context: 1000000, output: 65536 }) }))
        ).toEqual({
            name: 'local-a',
            tool_call: true,
            limit: { context: 1000000, output: 65536 },
        });
        const partial = modelOf(appliedExecutorConfig({ ...CUSTOM, own: withLimit({ output: 65536 }) }));
        expect((partial as { limit: unknown }).limit).toEqual({ context: 200000, output: 65536 });
    });

    it('generates nothing for a key when the executor has no connection', () => {
        expect(
            appliedExecutorConfig({ ...CLAUDE, provider: null, connectionName: null, own: { env: { A: 'b' } } })
        ).toEqual({ model: CLAUDE.model, env: { A: 'b' } });
    });
});

describe('ownExecutorKeys', () => {
    it('round-trips the executor’s own keys', () => {
        const owns = [{ permissions: { allow: ['Bash(ls)'] }, env: { FOO: '{env:FOO_SECRET}' } }, {}];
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

    it('keeps an own limit on save and never stores the generated default', () => {
        const own = { provider: { custom: { models: { 'local-a': { limit: { context: 1000000, output: 65536 } } } } } };
        expect(ownExecutorKeys(appliedExecutorConfig({ ...CUSTOM, own }), CUSTOM)).toEqual(own);
        expect(ownExecutorKeys(appliedExecutorConfig({ ...CUSTOM, own: {} }), CUSTOM)).toEqual({});
    });
});

describe('ownExecutorKeys after a switch', () => {
    it('strips the previous agent’s slots by that agent, in both directions', () => {
        const own = { share: 'manual' };
        const claudeApplied = appliedExecutorConfig({ ...CLAUDE, own });
        expect(ownExecutorKeys(claudeApplied, OPENCODE_FIELDS, CLAUDE)).toEqual(own);
        const openApplied = appliedExecutorConfig({ ...OPENCODE_FIELDS, own });
        expect(ownExecutorKeys(openApplied, CLAUDE, OPENCODE_FIELDS)).toEqual(own);
    });

    it('keeps a member’s own block of another id and strips a provider switch within one agent', () => {
        const own = { provider: { other: { options: { timeout: 5 } } } };
        const other = { ...OPENCODE_FIELDS, provider: 'anthropic', connectionName: 'A', baseUrl: null } as const;
        const applied = appliedExecutorConfig({ ...OPENCODE_FIELDS, own });
        expect(ownExecutorKeys(applied, other, OPENCODE_FIELDS)).toEqual(own);
    });
});

describe('ownExecutorKeys with no previous connection', () => {
    it('keeps a hand-written key shaped like another agent’s slot, stripping only generated ones', () => {
        const mine = { provider: { custom: { options: { apiKey: '{provider:Other}' } } } };
        const applied = appliedExecutorConfig({ ...CLAUDE, own: mine });
        expect(ownExecutorKeys(applied, CLAUDE)).toEqual(mine);
        const claudeShaped = { env: { ANTHROPIC_API_KEY: '{provider:Other}', MINE: 'x' } };
        const openApplied = appliedExecutorConfig({ ...OPENCODE_FIELDS, own: claudeShaped });
        expect(ownExecutorKeys(openApplied, OPENCODE_FIELDS)).toEqual(claudeShaped);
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

describe('the claim fills the key slot from the credential, never from a parsed name', () => {
    it('puts the literal key in the slot, whatever the connection is called', () => {
        const key = 'sk-ant-literal';
        const odd = { ...CLAUDE, connectionName: 'a}b', key, own: {} };
        expect(appliedExecutorConfig(odd)).toEqual({ model: CLAUDE.model, env: { ANTHROPIC_API_KEY: key } });
        const code = appliedExecutorConfig({ ...OPENCODE_FIELDS, connectionName: 'x{y', key, own: {} }) as {
            provider: { openai: { options: { apiKey: string } } };
        };
        expect(code.provider.openai.options.apiKey).toBe(key);
    });

    it('a value that opens a reference without being one is missing, never passed through', () => {
        const config = { env: { A: '{provider:a}b}', B: '{env:x}y', C: 'text {env:IN_TEXT}' } };
        const out = resolveConfigReferences(config, { env: { x: '1' }, providerKey: () => 'k' });
        expect(out.missing.map((m) => m.kind)).toEqual(['malformed', 'malformed']);
        expect(referencedNames(config).map((r) => r.kind)).toEqual(['malformed', 'malformed']);
        expect(out.config).toEqual(config);
    });
});

describe('ownExecutorKeys after a connection switch', () => {
    const OLD = { ...CLAUDE, connectionName: 'Old' };
    const NEW = {
        ...CLAUDE,
        provider: 'openrouter',
        connectionName: 'Router',
        baseUrl: 'https://openrouter.test',
    } as const;

    it('drops the previous connection’s generated entries too', () => {
        const editorSaw = appliedExecutorConfig({ ...OLD, baseUrl: 'https://old.test', own: { env: { FOO: 'bar' } } });
        const own = ownExecutorKeys(editorSaw, NEW, { ...OLD, baseUrl: 'https://old.test' });
        expect(own).toEqual({ env: { FOO: 'bar' } });
    });

    it('keeps a hand-written reference: only the connections’ own slots are generated', () => {
        const claude = {
            env: { OPENAI_API_KEY: '{provider:Y}', ANTHROPIC_API_KEY: '{provider:Old}', FOO: '{env:F}' },
        };
        expect(ownExecutorKeys(claude, NEW, OLD)).toEqual({ env: { OPENAI_API_KEY: '{provider:Y}', FOO: '{env:F}' } });
        const opencode = {
            share: 'disabled',
            provider: {
                gateway: { options: { apiKey: '{provider:Gateway}', baseURL: 'https://gw.test/v1' } },
                openai: { options: { apiKey: '{provider:OpenAI}', timeout: 5 } },
            },
        };
        expect(ownExecutorKeys(opencode, OPENCODE_FIELDS)).toEqual({
            share: 'disabled',
            provider: {
                gateway: { options: { apiKey: '{provider:Gateway}', baseURL: 'https://gw.test/v1' } },
                openai: { options: { timeout: 5 } },
            },
        });
    });

    it('round-trips a save: the applied config of the editor stores back only the own keys, references included', () => {
        const own = {
            env: { OPENAI_API_KEY: '{provider:Y}', FOO: '{env:F}' },
            permissions: { allow: [] },
        };
        const applied = appliedExecutorConfig({ ...CLAUDE, own });
        expect(ownExecutorKeys(applied, CLAUDE)).toEqual(own);
    });

    it('does the same for an OpenCode block of another provider shape', () => {
        const editorSaw = appliedExecutorConfig({ ...OPENCODE_FIELDS, own: { share: 'disabled' } });
        const switched = { ...CUSTOM };
        expect(ownExecutorKeys(editorSaw, switched, OPENCODE_FIELDS)).toEqual({ share: 'disabled' });
    });
});

describe('routeClaudeSecrets', () => {
    it('keeps every secret out of the settings: generated names and reference entries leave env', () => {
        const applied = appliedExecutorConfig({
            ...CLAUDE,
            key: 'sk-ant-literal',
            own: { env: { FOO: '{env:FOO_SECRET}', PLAIN: 'x' }, permissions: { allow: [] } },
        });
        const routed = routeClaudeSecrets(applied, CLAUDE);
        expect(routed.refEnv).toEqual({ FOO: '{env:FOO_SECRET}' });
        expect(routed.settings).toEqual({ model: CLAUDE.model, env: { PLAIN: 'x' }, permissions: { allow: [] } });
        expect(JSON.stringify(routed.settings)).not.toContain('sk-ant-literal');
        expect(routed.misplaced).toEqual([]);
        expect(routed.unroutable).toEqual([]);
    });

    it('reports a reference under an env name the container env cannot carry', () => {
        const applied = appliedExecutorConfig({
            ...CLAUDE,
            own: { env: { LD_PRELOAD: '{env:X}', 'BAD NAME': '{env:Y}', OK: '{env:Z}' } },
        });
        expect(routeClaudeSecrets(applied, CLAUDE).unroutable).toEqual(['LD_PRELOAD', 'BAD NAME']);
    });

    it('reports a reference outside env, which has no env to ride', () => {
        const applied = appliedExecutorConfig({ ...CLAUDE, own: { mcp: { token: '{env:T}' } } });
        expect(routeClaudeSecrets(applied, CLAUDE).misplaced).toEqual([{ name: 'T', kind: 'env' }]);
    });
});

describe('depth', () => {
    const deep = (levels: number) => {
        let value: unknown = '{env:X}';
        for (let i = 0; i < levels; i += 1) value = { next: value };
        return value as Record<string, unknown>;
    };
    it('refuses a config nested past the bound, everywhere it is walked', () => {
        expect(() => referencedNames(deep(MAX_CONFIG_DEPTH + 1))).toThrow(ConfigDepthError);
        expect(() =>
            resolveConfigReferences(deep(MAX_CONFIG_DEPTH + 1), { env: {}, providerKey: () => undefined })
        ).toThrow(ConfigDepthError);
        expect(referencedNames(deep(MAX_CONFIG_DEPTH - 1))).toEqual([{ name: 'X', kind: 'env' }]);
    });
});

describe('executorConfigRefusal', () => {
    it('refuses what the claim refuses, with the reason', () => {
        const cases: [string, Record<string, unknown>, string][] = [
            ['claude-code', { env: { A: '{provider:a}b}' } }, 'reference'],
            ['opencode', { provider: { x: { options: { apiKey: '{env:a}b}' } } } }, 'reference'],
            ['claude-code', { mcp: { token: '{env:T}' } }, 'only under "env"'],
            ['claude-code', { env: { LD_PRELOAD: '{env:T}' } }, 'LD_PRELOAD'],
            ['claude-code', { mcp: { apiKey: 'sk-literal' } }, 'mcp.apiKey'],
            [
                'opencode',
                { env: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`K${i}`, `{provider:N${i}}`])) },
                'more than 16',
            ],
        ];
        for (const [type, config, reason] of cases)
            expect(executorConfigRefusal(type, config), reason).toContain(reason);
        let deep: Record<string, unknown> = { v: 'x' };
        for (let i = 0; i <= MAX_CONFIG_DEPTH; i += 1) deep = { next: deep };
        expect(executorConfigRefusal('claude-code', deep)).toContain('nests deeper');
    });

    it('accepts what the claim resolves, and sixteen provider names exactly', () => {
        expect(executorConfigRefusal('claude-code', { env: { FOO: '{env:F}', K: '{provider:Y}' } })).toBeNull();
        expect(
            executorConfigRefusal('opencode', { provider: { g: { options: { apiKey: '{provider:G}' } } } })
        ).toBeNull();
        const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`K${i}`, `{provider:N${i}}`]));
        expect(executorConfigRefusal('claude-code', { env: sixteen })).toBeNull();
        expect(executorConfigRefusal('claude-code', { env: { ANTHROPIC_API_KEY: 'sk-ant' } })).toBeNull();
    });
});
