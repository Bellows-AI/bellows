import type { Sql } from 'postgres';
import { afterEach, describe, expect, it } from 'vitest';
import type { ResolvedClaimExecutor } from '../src/db/jobs/job-store-claim-executor.js';
import { createOpenAiRoute } from '../src/gateway/routes/openai.js';
import type { GatewayRoute, GatewayRouteId } from '../src/gateway/gateway-route.js';
import { GATEWAY_TEST_TOKEN, startGatewayApp, startUpstream, testRoute, type TestUpstream } from './helpers-gateway.js';

/**
 * One row per (route, provider or client) the gateway serves: the headers that client really sends. Each must reach
 * the upstream through the real pipeline, while a header outside every list and a cookie never do. The `openai`
 * route is multiprovider (OpenCode's built-in anthropic, openai and openrouter providers, and any custom block), so it
 * has a row for each.
 */
const STAINLESS = {
    'x-stainless-lang': 'js',
    'x-stainless-package-version': '0.60.0',
    'x-stainless-os': 'Linux',
    'x-stainless-retry-count': '0',
};
const BASIC = { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'client/1.0' };

interface Row {
    name: string;
    route: GatewayRouteId;
    /** The provider block slug for the `openai` route. */
    slug?: string;
    path: string;
    headers: Record<string, string>;
}

const ROWS: Row[] = [
    {
        name: 'anthropic / Claude Code',
        route: 'anthropic',
        path: '/anthropic/v1/messages',
        headers: {
            ...BASIC,
            ...STAINLESS,
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14',
            'anthropic-dangerous-direct-browser-access': 'true',
            'x-app': 'cli',
            'x-claude-code-session-id': 'session',
            'accept-language': '*',
        },
    },
    {
        name: 'openai / anthropic provider (OpenCode, review model calls)',
        route: 'openai',
        slug: 'anthropic',
        path: '/openai/anthropic/messages',
        headers: {
            'content-type': 'application/json',
            'user-agent': 'ai-sdk/anthropic/2.0',
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'interleaved-thinking-2025-05-14',
            'anthropic-dangerous-direct-browser-access': 'true',
        },
    },
    {
        name: 'openai / openai provider (OpenCode)',
        route: 'openai',
        slug: 'openai',
        path: '/openai/openai/chat/completions',
        headers: {
            'content-type': 'application/json',
            'user-agent': 'ai-sdk/openai/2.0',
            'openai-organization': 'org',
            'openai-project': 'proj',
        },
    },
    {
        name: 'openai / openrouter provider (OpenCode)',
        route: 'openai',
        slug: 'openrouter',
        path: '/openai/openrouter/chat/completions',
        headers: {
            'content-type': 'application/json',
            'user-agent': 'ai-sdk/openrouter/1.0',
            'http-referer': 'https://opencode.ai/',
            'x-title': 'opencode',
        },
    },
    {
        name: 'openai / custom OpenAI-compatible provider (OpenCode)',
        route: 'openai',
        slug: 'acme',
        path: '/openai/acme/chat/completions',
        headers: { ...BASIC, 'user-agent': 'ai-sdk/openai-compatible/1.0' },
    },
    {
        name: 'git / smart-HTTP fetch and push',
        route: 'git',
        path: '/git/acme/widgets.git/git-receive-pack',
        headers: {
            accept: 'application/x-git-receive-pack-result',
            'content-type': 'application/x-git-receive-pack-request',
            'user-agent': 'git/2.45.0',
            'git-protocol': 'version=2',
            pragma: 'no-cache',
            'content-encoding': 'gzip',
        },
    },
    {
        name: 'github / gh REST and GraphQL',
        route: 'github',
        path: '/github/api/graphql',
        headers: {
            ...BASIC,
            'user-agent': 'GitHub CLI 2.50.0',
            'x-github-api-version': '2022-11-28',
            'x-github-next-global-id': '1',
            'graphql-features': 'merge_queue',
            'time-zone': 'UTC',
        },
    },
    {
        name: 'jira / helper',
        route: 'jira',
        path: '/jira/conn/rest/api/3/issue',
        headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-factory-operation': 'issue.read',
        },
    },
    {
        name: 'linear / helper',
        route: 'linear',
        path: '/linear/conn/graphql',
        headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-factory-operation': 'issue.read',
        },
    },
];

const executor = (claimEnv: Record<string, string>) =>
    ({
        claimEnv,
        executorType: 'opencode',
        executorRefusal: null,
        runModel: null,
        runnerClass: null,
        keySource: null,
    }) as unknown as ResolvedClaimExecutor;

const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
    await Promise.all(opened.splice(0).map((item) => item.close()));
});

function routeFor(row: Row, upstream: TestUpstream): GatewayRoute {
    if (row.route !== 'openai') return testRoute(row.route, upstream.url);
    const config = JSON.stringify({
        provider: { [row.slug as string]: { options: { apiKey: 'sk-block', baseURL: `${upstream.url}/v1` } } },
    });
    return createOpenAiRoute({ resolveExecutor: async () => executor({ OPENCODE_CONFIG_CONTENT: config }) });
}

describe('what each route forwards for the clients that really use it', () => {
    it.each(ROWS)('forwards $name headers and drops an unlisted one and a cookie', async (row) => {
        const upstream = await startUpstream((_request, response) => void response.end('{}'));
        opened.push(upstream);
        const harness = await startGatewayApp({
            routes: [routeFor(row, upstream)],
            routeDeps: { sql: {} as Sql },
        });
        opened.push(harness);
        await fetch(`${harness.url}${row.path}`, {
            method: 'POST',
            headers: {
                ...row.headers,
                'x-factory-gateway-token': GATEWAY_TEST_TOKEN,
                'x-unlisted': '1',
                cookie: 'a=b',
            },
            body: '{}',
        });
        const [seen] = upstream.requests;
        expect(seen, 'the upstream was called').toBeDefined();
        for (const [name, value] of Object.entries(row.headers)) expect(seen?.headers[name], name).toBe(value);
        expect(seen?.headers['x-unlisted']).toBeUndefined();
        expect(seen?.headers.cookie).toBeUndefined();
        expect(seen?.headers['x-factory-gateway-token']).toBeUndefined();
    });
});
