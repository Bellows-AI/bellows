import { READ_ONLY_MODEL_OPERATIONS } from '@factory-ai/core/contract';
import { afterEach, describe, expect, it } from 'vitest';
import type { GatewayAttempt } from '../src/db/attempt-of-gateway-token.js';
import type { ResolvedClaimExecutor } from '../src/db/jobs/job-store-claim-executor.js';
import { createAnthropicRoute } from '../src/gateway/routes/anthropic.js';
import { createOpenAiRoute } from '../src/gateway/routes/openai.js';
import {
    attemptsFor,
    GATEWAY_TEST_ATTEMPT,
    GATEWAY_TEST_TOKEN,
    startGatewayApp,
    startUpstream,
} from './helpers-gateway.js';

/** The operations a read-only run may ask a model provider for, over a real local upstream. */
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
    await Promise.all(opened.splice(0).map((thing) => thing.close()));
});

/** Both model routes over one upstream, for one attempt; `resolved` counts the executor resolutions. */
async function setup(over: Partial<GatewayAttempt>, block = 'custom') {
    const upstream = await startUpstream((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: first\n\n');
        response.end('data: last\n\n');
    });
    opened.push(upstream);
    const resolved = { count: 0 };
    const provider = Object.fromEntries(
        ['anthropic', 'openai', 'openrouter', block].map((id) => [
            id,
            { options: { apiKey: 'sk-block', baseURL: `${upstream.url}/v1` } },
        ])
    );
    const executor = (executorType: string, claimEnv: Record<string, string>) => async () => {
        resolved.count += 1;
        return { claimEnv, executorType, executorRefusal: null } as unknown as ResolvedClaimExecutor;
    };
    const gateway = await startGatewayApp({
        routes: [
            createAnthropicRoute({
                resolveExecutor: executor('claude-code', {
                    ANTHROPIC_API_KEY: 'sk-member',
                    ANTHROPIC_BASE_URL: upstream.url,
                }),
            }),
            createOpenAiRoute({
                resolveExecutor: executor('opencode', { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider }) }),
            }),
        ],
        attemptOfGatewayToken: attemptsFor({ [GATEWAY_TEST_TOKEN]: { ...GATEWAY_TEST_ATTEMPT, ...over } }),
    });
    opened.push(gateway);
    const call = async (method: string, path: string) => {
        const response = await fetch(`${gateway.url}${path}`, {
            method,
            headers: { 'x-factory-gateway-token': GATEWAY_TEST_TOKEN },
            ...(method === 'POST' ? { body: '{}' } : {}),
        });
        const text = await response.text();
        return { status: response.status, text };
    };
    const seen = () => upstream.requests.map((request) => `${request.method} ${request.url}`);
    return { call, resolved, seen };
}

const REFUSED: readonly (readonly [string, string])[] = [
    ['POST', '/anthropic/v1/files'],
    ['POST', '/anthropic/v1/messages/batches'],
    ['DELETE', '/anthropic/v1/files/file_1'],
    ['GET', '/anthropic/v1/models'],
    ['GET', '/anthropic/v1/messages'],
    ['POST', '/anthropic/v1/messages/'],
    ['POST', '/anthropic/v1//messages'],
    ['POST', '/anthropic/v1/message%73'],
    ['POST', '/openai/openai/files'],
    ['POST', '/openai/openai/batches'],
    ['DELETE', '/openai/openai/files/file_1'],
    ['GET', '/openai/openai/models'],
    ['GET', '/openai/openai/responses'],
    ['POST', '/openai/openai/response%73'],
    ['POST', '/openai/openai/responses/'],
    ['POST', '/openai/anthropic/files'],
    ['POST', '/openai/custom/files'],
    ['POST', '/openai/openrouter/files'],
    ['POST', '/openai/my-proxy/chat/completions'],
];

describe('the model operations of a read-only run at the gateway', () => {
    it('forwards every row of the table, its query unchanged, and streams the answer', async () => {
        const { call, seen } = await setup({ readOnlyRun: true });
        const forwarded: string[] = [];
        for (const [route, operations] of Object.entries(READ_ONLY_MODEL_OPERATIONS)) {
            for (const { method, path } of operations) {
                const answer = await call(method, `/${route}${path}?beta=true`);
                expect([route, path, answer.status]).toEqual([route, path, 200]);
                expect(answer.text).toBe('data: first\n\ndata: last\n\n');
                forwarded.push(`${method} ${route === 'anthropic' ? '' : '/v1'}${path}?beta=true`);
            }
        }
        expect(seen()).toEqual(forwarded);
    });

    it('never lets a provider mutation reach the upstream, nor reads the executor for one', async () => {
        const { call, resolved, seen } = await setup({ readOnlyRun: true }, 'my-proxy');
        for (const [method, path] of REFUSED) {
            const answer = await call(method, path);
            expect([method, path, answer.status]).toEqual([method, path, 403]);
            expect(answer.text).toContain('MODEL_OPERATION_REFUSED');
        }
        expect(seen()).toEqual([]);
        expect(resolved.count).toBe(0);
    });

    it('checks a Claude Code review the same way on /anthropic', async () => {
        const { call, resolved, seen } = await setup({ review: true });
        expect((await call('POST', '/anthropic/v1/files')).status).toBe(403);
        expect(resolved.count).toBe(0);
        const answer = await call('POST', '/anthropic/v1/messages?beta=true');
        expect(answer).toEqual({ status: 200, text: 'data: first\n\ndata: last\n\n' });
        expect(seen()).toEqual(['POST /v1/messages?beta=true']);
    });

    it('leaves a review with a pasted provider, a replay and an ordinary task as they were', async () => {
        const review = await setup({ review: true }, 'my-proxy');
        expect((await review.call('POST', '/openai/my-proxy/chat/completions')).status).toBe(200);
        for (const attempt of [{}, { isReplay: true }]) {
            const task = await setup(attempt, 'my-proxy');
            expect((await task.call('GET', '/anthropic/v1/models')).status).toBe(200);
            expect((await task.call('POST', '/openai/my-proxy/files')).status).toBe(200);
        }
    });
});
