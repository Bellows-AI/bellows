import { ERROR_CODES, MAX_CONFIG_DEPTH } from '@factory-ai/core';
import { describe, expect, it } from 'vitest';
import { OwnConfigStaleError } from '../src/db/executor-own-config.js';
import { executorFieldRefusal, lifecycleRefusal, parseExecutorFields } from '../src/routes/executor-fields.js';

/**
 * The checks the claim applies to an executor's config run when it is saved too (docs/env.md): both save routes share
 * `parseExecutorFields`, so a config the claim would refuse is refused 400 with the reason instead of failing a task.
 * The claim keeps its own checks for rows saved earlier (server/test-db/job-store.config-references.test.ts).
 */

const CONNECTION = '33333333-3333-4333-8333-333333333333';
const parse = (type: string, config: Record<string, unknown>) =>
    parseExecutorFields({ name: 'main', type, config, providerConnectionId: CONNECTION }, 'self-hosted', true);

describe('save-time config checks', () => {
    const refused: [string, string, Record<string, unknown>, string][] = [
        ['a malformed reference', 'claude-code', { env: { A: '{provider:a}b}' } }, 'reference'],
        [
            'a malformed reference (opencode)',
            'opencode',
            { provider: { x: { options: { apiKey: '{env:a}b}' } } } },
            'reference',
        ],
        ['a Claude Code reference outside env', 'claude-code', { mcp: { token: '{env:T}' } }, 'only under "env"'],
        [
            'a Claude Code reference under a reserved name',
            'claude-code',
            { env: { LD_PRELOAD: '{env:T}' } },
            'LD_PRELOAD',
        ],
        ['a Claude Code stored credential outside env', 'claude-code', { mcp: { apiKey: 'sk-literal' } }, 'mcp.apiKey'],
    ];
    for (const [label, type, config, reason] of refused) {
        it(`refuses ${label} with 400 and the reason`, () => {
            const result = parse(type, config);
            expect(typeof result).toBe('string');
            expect(result as string).toContain('config for "main"');
            expect(result as string).toContain(reason);
            expect(executorFieldRefusal(result as string)).toBe(ERROR_CODES.BAD_BODY);
        });
    }

    it('refuses a config nested past the bound', () => {
        let deep: Record<string, unknown> = { v: 'x' };
        for (let i = 0; i <= MAX_CONFIG_DEPTH; i += 1) deep = { next: deep };
        expect(parse('claude-code', deep)).toContain('nests deeper');
    });

    it('accepts what the claim resolves: references under env, OpenCode references anywhere, plain settings', () => {
        expect(typeof parse('claude-code', { model: 'm', env: { FOO: '{env:F}', K: '{provider:Y}' } })).toBe('object');
        expect(typeof parse('opencode', { provider: { gateway: { options: { apiKey: '{provider:Gateway}' } } } })).toBe(
            'object'
        );
        expect(
            typeof parse('claude-code', { env: { ANTHROPIC_API_KEY: 'sk-ant-pasted' }, permissions: { allow: [] } })
        ).toBe('object');
    });

    it('a save that raced a connection change answers 409 EXECUTOR_CHANGED', () => {
        expect(lifecycleRefusal(new OwnConfigStaleError())).toMatchObject({
            code: ERROR_CODES.EXECUTOR_CHANGED,
            status: 409,
            message: expect.stringContaining('reload'),
        });
    });
});
