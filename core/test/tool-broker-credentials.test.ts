import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { MODEL_ROUTE_SLUG, modelRouteBaseUrl } from '../src/gateway-model-route.js';
import { CLAUDE_GATEWAY_NAMES, MODEL_CREDENTIAL_NAMES, MODEL_KEYS } from '../src/model-providers.js';

const broker = createRequire(import.meta.url)('../../docker/executor-common/factory-tool.cjs') as {
    RUNNER_INTERNAL: string[];
    toolEnv: (env: Record<string, string>) => Record<string, string>;
};

/** `driver/` and `docker/` import nothing from `core`, so the broker keeps a copy of the credential names. */
describe('the tool broker’s copy of the model credential names', () => {
    it('withholds every name core knows a model credential by', () => {
        expect(MODEL_CREDENTIAL_NAMES.filter((name) => !broker.RUNNER_INTERNAL.includes(name))).toEqual([]);
    });

    it('withholds the relay key: a command the repository runs must not call the relay as the task', () => {
        expect(broker.RUNNER_INTERNAL).toContain('BELLOWS_RELAY_KEY');
        expect(broker.toolEnv({ PATH: '/usr/bin', BELLOWS_RELAY_KEY: 'k' })).not.toHaveProperty('BELLOWS_RELAY_KEY');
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

/**
 * The driver keeps its own per-executor key sets (`driver/src/claim.ts`, read as text so this file does not widen the
 * driver's import reach); what each executor must not receive is derived from them, so it follows core's.
 */
describe('the driver’s per-executor credential key sets', () => {
    const claim = readFileSync(new URL('../../driver/src/claim.ts', import.meta.url), 'utf8');
    const copyOf = (name: string): string[] => {
        const body = new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(claim)?.[1] ?? '';
        return [...body.matchAll(/'([A-Z0-9_]+)'/g)].map((match) => match[1] as string);
    };

    it('copies the Claude Code key set from core', () => {
        expect(copyOf('CLAUDE_KEYS').sort()).toEqual([...MODEL_KEYS['claude-code']].sort());
    });

    it('copies the opencode key set from core', () => {
        expect(copyOf('OPENCODE_KEYS').sort()).toEqual([...MODEL_KEYS.opencode].sort());
    });

    it('derives each executor’s foreign list from the two sets, plus the other executor’s inline config', () => {
        expect(claim).toContain(
            "CLAUDE_KEYS.filter((name) => !OPENCODE_KEYS.includes(name)), 'CLAUDE_CODE_CONFIG_CONTENT'"
        );
        expect(claim).toContain(
            "OPENCODE_KEYS.filter((name) => !CLAUDE_KEYS.includes(name)), 'OPENCODE_CONFIG_CONTENT'"
        );
    });

    it('keeps the review gateway names the same in the driver and the runner', () => {
        for (const path of [
            'driver/src/claim.ts',
            'docker/executor-common/gateway-client.cjs',
            'docker/executor-common/factory-tool.cjs',
        ]) {
            const text = readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
            expect(text).toContain('FACTORY_REVIEW_GATEWAY_URL');
            expect(text).toContain('FACTORY_REVIEW_GATEWAY_TOKEN');
        }
    });

    it('keeps one list of Claude Code gateway-routed names across core and the entrypoint', () => {
        const entrypoint = readFileSync(new URL('../../docker/claude-executor/entrypoint.sh', import.meta.url), 'utf8');
        for (const name of CLAUDE_GATEWAY_NAMES) {
            expect(entrypoint).toContain(name);
        }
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

    it("keeps the routed relay prefix the same in core and in the driver's review gateway", () => {
        const text = readFileSync(new URL('../../driver/src/runner-plan/review-gateway.ts', import.meta.url), 'utf8');
        expect(text).toContain(`'${modelRouteBaseUrl('x').slice(0, -1)}'`);
        expect(text).toContain(MODEL_ROUTE_SLUG.toString());
    });
});
