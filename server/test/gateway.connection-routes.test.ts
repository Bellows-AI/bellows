import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GatewayAttempt } from '../src/db/attempt-of-gateway-token.js';
import type { GatewayIntegrations } from '../src/gateway/gateway-integrations.js';
import { GATEWAY_ROUTES } from '../src/gateway/gateway-routes.js';
import { jiraRoute } from '../src/gateway/routes/jira.js';
import { linearRoute } from '../src/gateway/routes/linear.js';
import type { ResolveResult } from '../src/integrations/credential-resolver.js';
import type { TrustedIntegrationContext } from '../src/integrations/trusted-context.js';
import {
    attemptsFor,
    GATEWAY_TEST_ATTEMPT,
    GATEWAY_TEST_TOKEN,
    type GatewayHarness,
    startGatewayApp,
    startUpstream,
    type TestUpstream,
} from './helpers-gateway.js';

const CONN = '33333333-3333-4333-8333-333333333333';
const CLOUD = 'cloud-a';
const USER = '44444444-4444-4444-8444-444444444444';
const TOKEN = 'provider-access-SECRET';
const ATTEMPT: GatewayAttempt = { ...GATEWAY_TEST_ATTEMPT, executionUserId: USER };
const JIRA_ISSUE = `/jira/${CONN}/ex/jira/${CLOUD}/rest/api/3/issue/ABC-1`;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;

const granted = (scopes: string[], resource: string | null = CLOUD): ResolveResult => ({
    ok: true,
    credential: { accessToken: TOKEN, expiresAt: null, authority: { scopes } },
    resource,
    lifecycle: { refreshable: true, revocable: false },
});

interface Asked {
    orgId: string;
    context: TrustedIntegrationContext;
    request: { rootJobId: string; connectionId: string };
    signal: AbortSignal | undefined;
}

/** A resolver that records what it was asked and answers from `answer`; API bases point at `upstreamUrl`. */
function fakeIntegrations(upstreamUrl: string, answer: () => Promise<ResolveResult>) {
    const asked: Asked[] = [];
    const integrations: GatewayIntegrations = {
        resolverOf: (orgId) => ({
            resolveCredential: async (context, request, options) => {
                asked.push({ orgId, context, request, signal: options?.signal });
                return answer();
            },
        }),
        apiBaseOf: (provider, resource) =>
            provider === 'jira'
                ? `${upstreamUrl}/ex/jira/${resource}/rest/api/3`
                : provider === 'linear'
                  ? `${upstreamUrl}/graphql`
                  : null,
    };
    return { integrations, asked };
}

const harnesses: GatewayHarness[] = [];
const upstreams: TestUpstream[] = [];
afterEach(async () => {
    for (const harness of harnesses.splice(0)) await harness.close();
    for (const upstream of upstreams.splice(0)) await upstream.close();
});

interface CallOptions {
    method?: string;
    operation?: string;
    body?: string;
}

async function rig(
    answer: () => Promise<ResolveResult>,
    attempt: GatewayAttempt = ATTEMPT,
    answerBody = '{"key":"ABC-1"}'
) {
    const upstream = await startUpstream((_request, response) => {
        response.writeHead(HTTP_OK, { 'content-type': 'application/json' });
        response.end(answerBody);
    });
    upstreams.push(upstream);
    const { integrations, asked } = fakeIntegrations(upstream.url, answer);
    const harness = await startGatewayApp({
        routes: [jiraRoute, linearRoute],
        attemptOfGatewayToken: attemptsFor({ [GATEWAY_TEST_TOKEN]: attempt }),
        integrations,
    });
    harnesses.push(harness);
    const call = (path: string, { method = 'GET', operation, body }: CallOptions = {}) =>
        fetch(harness.url + path, {
            method,
            headers: {
                'x-factory-gateway-token': GATEWAY_TEST_TOKEN,
                ...(operation ? { 'x-factory-operation': operation } : {}),
                ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body }),
        });
    return { upstream, harness, asked, call };
}

/** An answer function that gives each call the next of `answers`. */
const inTurn = (answers: (() => Promise<ResolveResult>)[]) => {
    let index = 0;
    return () => (answers[index++] as () => Promise<ResolveResult>)();
};

const jsonOf = async (response: Response) => (await response.json()) as { code?: string; missingScopes?: string[] };

const readJira = (call: Awaited<ReturnType<typeof rig>>['call']) =>
    call(`${JIRA_ISSUE}?fields=summary`, { operation: 'getIssue' });

describe('the Jira and Linear gateway routes', () => {
    it('forwards a bound Jira read with the token and the attempt as the principal', async () => {
        const { upstream, asked, call } = await rig(() => Promise.resolve(granted(['read:jira-work'])));
        const response = await readJira(call);
        const text = await response.text();
        expect(response.status).toBe(HTTP_OK);
        expect(text).toBe('{"key":"ABC-1"}');
        expect(upstream.requests).toHaveLength(1);
        expect(upstream.requests[0]).toMatchObject({
            method: 'GET',
            url: '/ex/jira/cloud-a/rest/api/3/issue/ABC-1?fields=summary',
            headers: { authorization: `Bearer ${TOKEN}` },
        });
        expect(asked).toHaveLength(1);
        expect(asked[0]?.orgId).toBe(ATTEMPT.orgId);
        expect(asked[0]?.request).toEqual({ rootJobId: ATTEMPT.rootJobId, connectionId: CONN });
        expect(asked[0]?.context.principal).toEqual({ kind: 'user', userId: USER });
        expect(asked[0]?.context.initiator).toEqual({ kind: 'job', jobId: ATTEMPT.jobId, attempt: 1 });
        expect(asked[0]?.signal).toBeDefined();
        expect(JSON.stringify([...response.headers])).not.toContain(TOKEN);
        expect(text).not.toContain(TOKEN);
    });

    it('refuses a Jira path outside the bound site', async () => {
        const { upstream, call } = await rig(() => Promise.resolve(granted(['read:jira-work'])));
        for (const path of [
            `/jira/${CONN}/ex/jira/cloud-b/rest/api/3/issue/ABC-1`,
            `/jira/${CONN}/ex/jira/cloud-a/rest/api/3/../../../x`,
        ]) {
            const response = await call(path, { operation: 'getIssue' });
            expect(response.status).toBe(HTTP_BAD_REQUEST);
            expect((await jsonOf(response)).code).toBe('BAD_PATH');
        }
        expect(upstream.requests).toHaveLength(0);
    });

    it('refuses a missing connection id and a missing or unknown operation before resolving', async () => {
        const { upstream, asked, call } = await rig(() => Promise.resolve(granted(['read:jira-work'])));
        const noConnection = await call('/jira/ex/jira/cloud-a/rest/api/3/myself', { operation: 'myself' });
        const noOperation = await call(`/jira/${CONN}/ex/jira/cloud-a/rest/api/3/myself`);
        const unknownOperation = await call(`/jira/${CONN}/ex/jira/cloud-a/rest/api/3/myself`, {
            operation: 'constructor',
        });
        expect(noConnection.status).toBe(HTTP_BAD_REQUEST);
        expect((await jsonOf(noConnection)).code).toBe('BAD_PATH');
        expect(noOperation.status).toBe(HTTP_BAD_REQUEST);
        expect((await jsonOf(noOperation)).code).toBe('OPERATION_REQUIRED');
        expect(unknownOperation.status).toBe(HTTP_BAD_REQUEST);
        expect((await jsonOf(unknownOperation)).code).toBe('OPERATION_REQUIRED');
        expect(asked).toHaveLength(0);
        expect(upstream.requests).toHaveLength(0);
    });

    it('forwards a bound Linear GraphQL call with the token', async () => {
        const { upstream, call } = await rig(
            () => Promise.resolve(granted(['write'], 'org-a')),
            ATTEMPT,
            '{"data":{}}'
        );
        const body = '{"query":"mutation { x }"}';
        const response = await call(`/linear/${CONN}/graphql`, { method: 'POST', operation: 'addComment', body });
        expect(response.status).toBe(HTTP_OK);
        expect(await response.text()).toBe('{"data":{}}');
        expect(upstream.requests).toHaveLength(1);
        expect(upstream.requests[0]).toMatchObject({
            method: 'POST',
            url: '/graphql',
            body,
            headers: { authorization: `Bearer ${TOKEN}` },
        });
    });

    it('refuses a Linear request other than the GraphQL POST', async () => {
        const { upstream, call } = await rig(() => Promise.resolve(granted(['read'], 'org-a')));
        const responses = [
            await call(`/linear/${CONN}/graphql/extra`, { method: 'POST', operation: 'viewer', body: '{}' }),
            await call(`/linear/${CONN}/graphql?a=1`, { method: 'POST', operation: 'viewer', body: '{}' }),
            await call(`/linear/${CONN}/graphql`, { method: 'GET', operation: 'viewer' }),
        ];
        for (const response of responses) {
            expect(response.status).toBe(HTTP_BAD_REQUEST);
            expect((await jsonOf(response)).code).toBe('BAD_PATH');
        }
        expect(upstream.requests).toHaveLength(0);
    });

    it('answers integration_required as 409 and forbidden as 403', async () => {
        const { upstream, call } = await rig(
            inTurn([
                () =>
                    Promise.resolve({
                        ok: false,
                        outcome: { outcome: 'integration_required', reason: 'missing', provider: 'jira' },
                    } as ResolveResult),
                () =>
                    Promise.resolve({
                        ok: false,
                        outcome: { outcome: 'forbidden', reason: 'principal-mismatch' },
                    } as ResolveResult),
            ])
        );
        const first = await readJira(call);
        expect(first.status).toBe(HTTP_CONFLICT);
        expect((await jsonOf(first)).code).toBe('INTEGRATION_REQUIRED');
        const second = await readJira(call);
        expect(second.status).toBe(HTTP_FORBIDDEN);
        expect((await jsonOf(second)).code).toBe('CONNECTION_NOT_AUTHORIZED');
        expect(upstream.requests).toHaveLength(0);
    });

    it('answers an unconfirmed resolve as 503 UNAVAILABLE with retry-after', async () => {
        const { upstream, call } = await rig(
            inTurn([
                () =>
                    Promise.resolve({
                        ok: false,
                        outcome: { outcome: 'unavailable', reason: 'secret-unavailable', retryable: true },
                    } as ResolveResult),
                () =>
                    Promise.resolve({
                        ok: false,
                        outcome: { outcome: 'rate_limited', retryAfterMs: 5000 },
                    } as ResolveResult),
                () => Promise.reject(new Error('store down provider-words')),
            ])
        );
        for (let turn = 0; turn < 3; turn++) {
            const response = await readJira(call);
            const text = await response.text();
            expect(response.status).toBe(HTTP_UNAVAILABLE);
            expect(JSON.parse(text).code).toBe('UNAVAILABLE');
            expect(response.headers.get('retry-after')).toBe('1');
            expect(text).not.toContain('provider-words');
        }
        expect(upstream.requests).toHaveLength(0);
    });

    it('refuses a reviewer, an attempt without an execution user and a binding without a resource', async () => {
        const answer = () => Promise.resolve(granted(['read:jira-work']));
        const reviewer = await rig(answer, { ...ATTEMPT, review: true });
        const noUser = await rig(answer, { ...ATTEMPT, executionUserId: null });
        const noResource = await rig(() => Promise.resolve(granted(['read:jira-work'], null)));
        for (const { call, upstream, asked } of [reviewer, noUser, noResource]) {
            const response = await readJira(call);
            expect(response.status).toBe(HTTP_FORBIDDEN);
            expect((await jsonOf(response)).code).toBe('CONNECTION_NOT_AUTHORIZED');
            expect(upstream.requests).toHaveLength(0);
            if (call !== noResource.call) expect(asked).toHaveLength(0);
        }
    });

    it('refuses a replay attempt before resolving any credential', async () => {
        const { call, upstream, asked } = await rig(() => Promise.resolve(granted(['read:jira-work'])), {
            ...ATTEMPT,
            isReplay: true,
        });
        const response = await readJira(call);
        expect(response.status).toBe(HTTP_FORBIDDEN);
        expect((await jsonOf(response)).code).toBe('CONNECTION_NOT_AUTHORIZED');
        expect(upstream.requests).toHaveLength(0);
        expect(asked).toHaveLength(0);
    });

    it('refuses a read-only run every operation, reads included, before resolving any credential', async () => {
        const { call, upstream, asked } = await rig(() => Promise.resolve(granted(['read:jira-work'])), {
            ...ATTEMPT,
            readOnlyRun: true,
        });
        const response = await readJira(call);
        expect(response.status).toBe(HTTP_FORBIDDEN);
        expect((await jsonOf(response)).code).toBe('CONNECTION_NOT_AUTHORIZED');
        expect(upstream.requests).toHaveLength(0);
        expect(asked).toHaveLength(0);
    });

    it('refuses an operation whose scope the grant lacks and names the missing scopes', async () => {
        const { upstream, call } = await rig(() => Promise.resolve(granted(['read:jira-work'])));
        const response = await call(`${JIRA_ISSUE}/comment`, { method: 'POST', operation: 'addComment', body: '{}' });
        expect(response.status).toBe(HTTP_FORBIDDEN);
        const refusal = await jsonOf(response);
        expect(refusal.code).toBe('INSUFFICIENT_SCOPES');
        expect(refusal.missingScopes).toEqual(['write:jira-work']);
        expect(upstream.requests).toHaveLength(0);
    });

    it('checks the Linear operations including the helper-only comment read', async () => {
        const { upstream, call } = await rig(() => Promise.resolve(granted(['read'], 'org-a')), ATTEMPT, '{"data":{}}');
        const read = await call(`/linear/${CONN}/graphql`, { method: 'POST', operation: 'comment', body: '{}' });
        expect(read.status).toBe(HTTP_OK);
        const write = await call(`/linear/${CONN}/graphql`, { method: 'POST', operation: 'addComment', body: '{}' });
        expect(write.status).toBe(HTTP_FORBIDDEN);
        const refusal = await jsonOf(write);
        expect(refusal.code).toBe('INSUFFICIENT_SCOPES');
        expect(refusal.missingScopes).toEqual(['write']);
        expect(upstream.requests).toHaveLength(1);
    });

    it('registers the jira and linear routes once each', () => {
        expect(GATEWAY_ROUTES.filter((route) => route.id === 'jira')).toHaveLength(1);
        expect(GATEWAY_ROUTES.filter((route) => route.id === 'linear')).toHaveLength(1);
    });
});

describe('the organization Jira connection', () => {
    it('sends a Basic credential and marks it rejected only on a 401 or 403', async () => {
        const statuses = [401, 403, 500];
        const upstream = await startUpstream((_request, response) => {
            response.writeHead(statuses.shift() ?? 500, { 'content-type': 'application/json' });
            response.end('{}');
        });
        upstreams.push(upstream);
        const markRejected = vi.fn(async () => {});
        const { integrations } = fakeIntegrations(upstream.url, () =>
            Promise.resolve({ ...granted(['read:jira-work']), scheme: 'Basic', markRejected })
        );
        const harness = await startGatewayApp({
            routes: [jiraRoute, linearRoute],
            attemptOfGatewayToken: attemptsFor({ [GATEWAY_TEST_TOKEN]: ATTEMPT }),
            integrations,
        });
        harnesses.push(harness);
        const call = (path: string) =>
            fetch(harness.url + path, {
                headers: { 'x-factory-gateway-token': GATEWAY_TEST_TOKEN, 'x-factory-operation': 'getIssue' },
            });
        const responses: Response[] = [];
        for (let index = 0; index < 3; index += 1) responses.push(await call(`${JIRA_ISSUE}?fields=summary`));
        expect(upstream.requests.map((r) => r.headers.authorization)).toEqual([
            `Basic ${TOKEN}`,
            `Basic ${TOKEN}`,
            `Basic ${TOKEN}`,
        ]);
        expect(markRejected).toHaveBeenCalledTimes(2);
        for (const response of responses) {
            expect(JSON.stringify([...response.headers])).not.toContain(TOKEN);
            expect(await response.text()).not.toContain(TOKEN);
        }
    });
});
