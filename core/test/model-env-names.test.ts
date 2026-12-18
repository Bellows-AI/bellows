import { describe, expect, it } from 'vitest';
import { isModelEnvName } from '../src/model-providers.js';

const MODEL_ENV = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'OPENAI_COMPATIBLE_API_KEY',
    'ANTHROPIC_BASE_URL',
    'OPENAI_BASE_URL',
    'OPENROUTER_BASE_URL',
    'ANTHROPIC_BEDROCK_BASE_URL',
    'ANTHROPIC_VERTEX_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
];

describe('isModelEnvName', () => {
    it('recognises every model credential and endpoint name and nothing else', () => {
        for (const name of MODEL_ENV) expect(isModelEnvName(name)).toBe(true);
        expect(isModelEnvName('MY_OWN')).toBe(false);
    });
});
