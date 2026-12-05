import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { foreignCredentialNames } from '../../driver/src/claim.js';
import { MODEL_CREDENTIAL_NAMES, MODEL_KEYS } from '../src/model-providers.js';

const broker = createRequire(import.meta.url)('../../docker/executor-common/factory-tool.cjs') as {
    RUNNER_INTERNAL: string[];
};

/** `driver/` and `docker/` import nothing from `core`, so the broker keeps a copy of the credential names. */
describe('the tool broker’s copy of the model credential names', () => {
    it('withholds every name core knows a model credential by', () => {
        expect(MODEL_CREDENTIAL_NAMES.filter((name) => !broker.RUNNER_INTERNAL.includes(name))).toEqual([]);
    });

    it('withholds both inline executor configs', () => {
        expect(broker.RUNNER_INTERNAL).toEqual(
            expect.arrayContaining(['OPENCODE_CONFIG_CONTENT', 'CLAUDE_CODE_CONFIG_CONTENT'])
        );
    });

    it('names the credentials the issue lists, so a core list that shrinks fails here', () => {
        expect(MODEL_CREDENTIAL_NAMES).toEqual(
            expect.arrayContaining([
                'ANTHROPIC_API_KEY',
                'ANTHROPIC_AUTH_TOKEN',
                'CLAUDE_CODE_OAUTH_TOKEN',
                'OPENAI_API_KEY',
                'OPENROUTER_API_KEY',
                'OPENAI_COMPATIBLE_API_KEY',
            ])
        );
    });
});

/** The driver keeps its own per-executor key sets; what each executor must not receive is derived from core's. */
describe('the driver’s per-executor credential lists', () => {
    const expectedForeign = (own: 'claude-code' | 'opencode', other: 'claude-code' | 'opencode', config: string) =>
        [...MODEL_KEYS[other].filter((name) => !MODEL_KEYS[own].includes(name)), config].sort();

    it('withholds from an opencode run exactly what only Claude Code uses', () => {
        expect([...foreignCredentialNames({ executorType: 'opencode' })].sort()).toEqual(
            expectedForeign('opencode', 'claude-code', 'CLAUDE_CODE_CONFIG_CONTENT')
        );
    });

    it('withholds from a claude run exactly what only opencode uses', () => {
        expect([...foreignCredentialNames({ executorType: 'claude-code' })].sort()).toEqual(
            expectedForeign('claude-code', 'opencode', 'OPENCODE_CONFIG_CONTENT')
        );
    });
});
