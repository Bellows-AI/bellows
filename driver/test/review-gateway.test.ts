import { describe, expect, it } from 'vitest';
import type { BoardJob, ReviewClaim } from '../src/board/board.js';
import { RESERVED_ENV_NAMES } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { reviewStepEnv, runReviewSteps } from '../src/runner-plan/review-step.js';
import type { StepSink } from '../src/step-control.js';
import { SUPERVISOR_ENV, type StepRequest } from '../src/supervisor-contract.js';

const ROOT = '55555555-5555-4555-8555-555555555555';
const USER = '44444444-4444-4444-8444-444444444444';
const GATEWAY = 'http://gateway:8081';
const SESSION = { id: 'sess-1', resume: false };
const config = (gatewayUrl: string | null) => ({ ...loadDriverConfig({}), gatewayUrl });
const claude = {
    id: '66666666-6666-4666-8666-666666666666',
    ingestToken: '99999999-9999-4999-8999-999999999999',
    rootJobId: ROOT,
    command: 'review the work',
    rootCommand: 'review the work',
    executorType: 'claude-code',
    masterPrompt: 'Factory execution contract (factory-master-prompt/v1)',
    resumeSessionId: null,
    userId: USER,
    workspacePath: `bellows/${USER}`,
    repo: 'example-org/example-repo',
    env: {},
    gatewayToken: 'gwt_review',
    reviewRun: { profile: 'security', ref: `refs/factory/review/${ROOT}/sec-1`, timeoutMinutes: 5 },
} as unknown as ReviewClaim;

describe('the review step gateway pair', () => {
    it("names the review's own gateway pair in a Claude Code review step, and only when both exist", () => {
        const step = reviewStepEnv({ config: config(GATEWAY) }, claude, SESSION);
        expect(step?.env).toMatchObject({
            FACTORY_REVIEW_GATEWAY_URL: GATEWAY,
            FACTORY_REVIEW_GATEWAY_TOKEN: 'gwt_review',
        });
        const others = [
            reviewStepEnv({ config: config(null) }, claude, SESSION),
            reviewStepEnv(
                { config: config(GATEWAY) },
                { ...claude, gatewayToken: undefined } as unknown as ReviewClaim,
                SESSION
            ),
            reviewStepEnv(
                { config: config(GATEWAY) },
                { ...claude, executorType: 'opencode' } as unknown as ReviewClaim,
                { ...SESSION, resume: true }
            ),
        ];
        for (const other of others) {
            expect(other?.env).not.toHaveProperty('FACTORY_REVIEW_GATEWAY_URL');
            expect(other?.env).not.toHaveProperty('FACTORY_REVIEW_GATEWAY_TOKEN');
        }
    });

    it('a reviewer gets no bellows tools whatever its claim says, in either executor (guard)', () => {
        const asked = { ...claude, boardTools: true } as unknown as ReviewClaim;
        const step = reviewStepEnv({ config: config(GATEWAY) }, asked, SESSION);
        expect(step?.argv).not.toContain('--mcp-config');
        const open = {
            ...asked,
            executorType: 'opencode',
            repo: 'example-org/example-repo',
        } as unknown as ReviewClaim;
        const oc = reviewStepEnv({ config: config(GATEWAY) }, open, { ...SESSION, resume: true });
        expect(oc?.env.OPENCODE_CONFIG_CONTENT).toBeDefined();
        expect(JSON.parse(oc!.env.OPENCODE_CONFIG_CONTENT!).mcp?.bellows).toBeUndefined();
    });

    it('reserves both review gateway names against member env', () => {
        expect(RESERVED_ENV_NAMES).toEqual(
            expect.arrayContaining(['FACTORY_REVIEW_GATEWAY_URL', 'FACTORY_REVIEW_GATEWAY_TOKEN'])
        );
    });
});

describe('an OpenCode review step', () => {
    const CONFIG = JSON.stringify({
        provider: {
            gw: {
                npm: '@ai-sdk/openai-compatible',
                options: { apiKey: 'gateway', baseURL: 'http://127.0.0.1:18788/openai/gw', timeout: 600000 },
                models: { m: {} },
            },
            local: { options: { baseURL: 'http://models.example.test/v1' } },
        },
        model: 'gw/m',
    });
    const opencode = {
        ...claude,
        executorType: 'opencode',
        env: { OPENCODE_CONFIG_CONTENT: CONFIG },
    } as unknown as ReviewClaim;
    const submitted = (answer = { exitCode: 0, stdout: '', stderr: '', timedOut: false }) => {
        const steps: StepRequest[] = [];
        const sink = {
            submit: async (_token: string, step: StepRequest) => {
                steps.push(step);
                return answer;
            },
            cancel: () => undefined,
        } as unknown as StepSink;
        return { steps, sink };
    };
    const caller = {
        ...opencode,
        id: '77777777-7777-4777-8777-777777777777',
        supervisorEnv: { [SUPERVISOR_ENV.controlToken]: 'ctl-token' },
    } as unknown as BoardJob;
    const withConfig = (content: unknown) =>
        ({ ...opencode, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(content) } }) as unknown as ReviewClaim;

    it("points an OpenCode review's routed providers at the gateway under the review's token", () => {
        const step = reviewStepEnv({ config: config(GATEWAY) }, opencode, null);
        const parsed = JSON.parse(step?.env.OPENCODE_CONFIG_CONTENT as string);
        expect(parsed.provider.gw.options).toEqual({
            apiKey: 'gwt_review',
            baseURL: 'http://gateway:8081/openai/gw',
            timeout: 600000,
        });
        expect(parsed.provider.local).toEqual({ options: { baseURL: 'http://models.example.test/v1' } });
        expect(step?.env).not.toHaveProperty('FACTORY_REVIEW_GATEWAY_URL');
        expect(step?.env).not.toHaveProperty('FACTORY_REVIEW_GATEWAY_TOKEN');
    });

    it("a reviewer's routed provider carries no relay key, only the review's token, on the gateway route", () => {
        const keyed = withConfig({
            provider: {
                gw: {
                    options: {
                        apiKey: 'gateway',
                        baseURL: 'http://127.0.0.1:18788/openai/gw',
                        headers: { 'x-bellows-relay-key': '{env:BELLOWS_RELAY_KEY}', 'x-other': 'kept' },
                    },
                },
            },
        });
        const step = reviewStepEnv({ config: config(GATEWAY) }, keyed, null);
        const options = JSON.parse(step?.env.OPENCODE_CONFIG_CONTENT as string).provider.gw.options;
        expect(options.baseURL).toBe('http://gateway:8081/openai/gw');
        expect(options.apiKey).toBe('gwt_review');
        expect(options.headers).toEqual({ 'x-other': 'kept' });
    });

    it('refuses an OpenCode review routed through the relay when it has no gateway pair, before any step', async () => {
        const noToken = { ...opencode, gatewayToken: undefined } as unknown as ReviewClaim;
        for (const [gatewayUrl, review] of [
            [null, opencode],
            [GATEWAY, noToken],
        ] as const) {
            const { steps, sink } = submitted();
            const result = await runReviewSteps(
                { config: config(gatewayUrl), sink },
                { caller, review, session: null }
            );
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain('set GATEWAY_URL on the driver');
            expect(steps).toEqual([]);
        }
    });

    it('leaves an OpenCode review with no routed provider alone, with or without a gateway', async () => {
        const local = withConfig({ provider: { local: { options: { baseURL: 'http://models.example.test/v1' } } } });
        for (const gatewayUrl of [null, GATEWAY]) {
            const step = reviewStepEnv({ config: config(gatewayUrl) }, local, null);
            expect(JSON.parse(step?.env.OPENCODE_CONFIG_CONTENT as string).provider.local).toEqual({
                options: { baseURL: 'http://models.example.test/v1' },
            });
        }
        const { sink } = submitted({
            exitCode: 0,
            stdout: '{"ok":false,"reason":"gone"}',
            stderr: '',
            timedOut: false,
        });
        const result = await runReviewSteps({ config: config(null), sink }, { caller, review: local, session: null });
        expect(result.stderr).not.toContain('GATEWAY_URL');
    });

    it('refuses an OpenCode review block that names the relay with another spelling or a mismatched id', async () => {
        const spellings = [
            'http://127.0.0.1:18788/openai/../anthropic',
            'http://127.0.0.1:18788/openai/other',
            'http://localhost:18788/openai/gw',
            'http://127.0.0.1:18788/anthropic/gw',
            'http://127.0.0.1:018788/openai/gw',
        ];
        for (const baseURL of spellings) {
            const review = withConfig({ provider: { gw: { options: { apiKey: 'gateway', baseURL } } } });
            const { steps, sink } = submitted();
            const result = await runReviewSteps({ config: config(GATEWAY), sink }, { caller, review, session: null });
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain('unsupported URL');
            expect(steps).toEqual([]);
        }
    });

    it('refuses a relay URL whose provider id fails the route slug pattern', async () => {
        for (const id of ['bad_id', '-gw', 'a'.repeat(64)]) {
            const baseURL = `http://127.0.0.1:18788/openai/${id}`;
            const review = withConfig({ provider: { [id]: { options: { apiKey: 'gateway', baseURL } } } });
            const { steps, sink } = submitted();
            const result = await runReviewSteps({ config: config(GATEWAY), sink }, { caller, review, session: null });
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain('unsupported URL');
            expect(steps).toEqual([]);
        }
    });

    it('leaves a URL on another port alone, even one that contains the relay port digits', () => {
        const other = withConfig({
            provider: { local: { options: { baseURL: 'http://models.example.test:187880/v1' } } },
        });
        const step = reviewStepEnv({ config: config(GATEWAY) }, other, null);
        expect(JSON.parse(step?.env.OPENCODE_CONFIG_CONTENT as string).provider.local.options.baseURL).toBe(
            'http://models.example.test:187880/v1'
        );
    });
});
