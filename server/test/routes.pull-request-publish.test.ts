import { describe, expect, it, vi } from 'vitest';
import { MAX_PR_BODY_CHARS, MAX_PR_TITLE_CHARS } from '@factory-ai/core/contract';
import { bridgedRequestClass } from '../src/bridge-binding.js';
import { createBridge } from '../src/mcp/bridge.js';
import { createPullRequestClient } from '../src/github/pull-request-write.js';
import { buildJobsApp } from './harness-area.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { signedIn } from './helpers-identity.js';
import {
    HTTP_BAD_REQUEST,
    HTTP_CONFLICT,
    HTTP_CREATED,
    HTTP_FORBIDDEN,
    HTTP_OK,
    HTTP_SERVICE_UNAVAILABLE,
    HTTP_TOO_MANY_REQUESTS,
    HTTP_UNPROCESSABLE,
    trackApps,
} from './helpers-http.js';
import { jobStoreSlice, staticRegistry } from './helpers-registry.js';

/**
 * `POST /api/pull-requests` over the real route and the real GitHub client, with only GitHub's wire faked: the target
 * is the attempt's record, each refused caller, each refused input, each classified failure.
 */

const track = trackApps();
const ROOT = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const SECRET_TOKEN = 'ghs_installation_secret_token';
const HTTP_FAILED_DEPENDENCY = 424;
const HEAD = `factory/${ROOT}`;

type Call = { method: string; url: string; body: Record<string, unknown> | null };
type Wire = (call: Call) => Response | Promise<Response>;

const json = (status: number, payload: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(payload), { status, headers });
const pull = (number: number, base = 'main', head = HEAD) => ({
    number,
    html_url: `https://github.test/acme/web/pull/${number}`,
    state: 'open',
    base: { ref: base },
    head: { ref: head },
});
const LISTING = /\/pulls\?state=open/;
const isList = (call: Call) => call.method === 'GET' && LISTING.test(call.url);
const isCreate = (call: Call) => call.method === 'POST';

interface Scenario {
    repo?: string | null;
    baseBranch?: string | null;
    defaults?: 'missing' | 'throws';
    installed?: boolean;
}

async function boot(wire: Wire, scenario: Scenario = {}) {
    const calls: Call[] = [];
    const asked: string[] = [];
    const auth = memoryAuthStore();
    const member = auth.seedMember('test-org', 'octocat');
    const fetchFn = (async (url: string, init: RequestInit) => {
        const call = {
            method: init.method ?? 'GET',
            url,
            body: init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
        };
        calls.push(call);
        expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET_TOKEN}`);
        const answer = Promise.resolve(wire(call));
        const { signal } = init;
        if (!signal) return answer;
        // A real fetch rejects once its signal aborts, whatever GitHub later answers.
        return Promise.race([
            answer,
            new Promise<never>((_, reject) => {
                const fail = () => reject(new DOMException('aborted', 'AbortError'));
                if (signal.aborted) fail();
                else signal.addEventListener('abort', fail, { once: true });
            }),
        ]);
    }) as unknown as typeof fetch;
    const jobs = jobStoreSlice({
        async subtaskDefaultsOf(runId: string) {
            asked.push(runId);
            if (scenario.defaults === 'throws')
                throw Object.assign(new Error('database down'), { code: 'ECONNREFUSED' });
            if (scenario.defaults === 'missing') return null;
            return {
                repo: scenario.repo === undefined ? 'acme/web' : scenario.repo,
                executor: null,
                executorScope: null,
                agentModel: null,
                baseBranch: scenario.baseBranch === undefined ? 'release' : scenario.baseBranch,
            };
        },
    });
    const config = testConfig({ auth: githubAuth() });
    const app = track(
        await buildJobsApp({
            config,
            orgs: staticRegistry({
                config,
                jobs,
                ...(scenario.installed === false
                    ? {}
                    : {
                          pullRequestWrites: createPullRequestClient({
                              apiUrl: 'https://api.github.test',
                              tokens: { get: async () => SECRET_TOKEN },
                              fetchFn,
                          }),
                      }),
            }),
            auth,
        })
    );
    const asTask = (task: Partial<{ kind: 'task' | 'coordinator'; scopes: string[] }> = {}) => ({
        Request: bridgedRequestClass({
            ...member,
            scopes: task.scopes ?? ['factory:read', 'factory:write'],
            task: { jobId: RUN, rootJobId: ROOT, claimSeq: 1, kind: task.kind ?? 'task', delegation: true },
        } as never),
    });
    const publish = (payload: unknown, task?: Parameters<typeof asTask>[0]) =>
        app.inject({ ...asTask(task), method: 'POST', url: '/api/pull-requests', payload: payload as object });
    return { app, calls, asked, publish, auth, member };
}

const TEXT = { title: 'Fix the thing', body: '## Review\n\nclean\n\n## Antislop\n\nn/a' };
const writes = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');

describe('POST /api/pull-requests: the target', () => {
    it('opens a pull request on the attempt’s own repository, head and base, and answers number, url and created', async () => {
        const b = await boot((call) => (isList(call) ? json(HTTP_OK, []) : json(HTTP_CREATED, pull(7, 'release'))));
        const res = await b.publish({ ...TEXT, draft: true });
        expect(res.statusCode).toBe(HTTP_CREATED);
        expect(res.json()).toEqual({ number: 7, url: 'https://github.test/acme/web/pull/7', action: 'created' });
        expect(b.asked).toEqual([RUN]);
        expect(b.calls[0]?.url).toBe(
            `https://api.github.test/repos/acme/web/pulls?state=open&head=acme%3A${encodeURIComponent(HEAD)}&per_page=100`
        );
        expect(b.calls[1]).toMatchObject({
            method: 'POST',
            url: 'https://api.github.test/repos/acme/web/pulls',
            body: { title: TEXT.title, body: TEXT.body, head: HEAD, base: 'release', draft: true },
        });
    });

    it('asks GitHub for the default branch when the thread has no base branch, and opens ready for review by default', async () => {
        const b = await boot(
            (call) => {
                if (isList(call)) return json(HTTP_OK, []);
                if (isCreate(call)) return json(HTTP_CREATED, pull(8, 'trunk'));
                return json(HTTP_OK, { default_branch: 'trunk' });
            },
            { baseBranch: null }
        );
        expect((await b.publish(TEXT)).statusCode).toBe(HTTP_CREATED);
        expect(b.calls.find(isCreate)?.body).toMatchObject({ base: 'trunk', draft: false });
    });

    it('rewrites the open pull request’s title and body and opens no second', async () => {
        const b = await boot((call) => (isList(call) ? json(HTTP_OK, [pull(5)]) : json(HTTP_OK, pull(5))));
        const res = await b.publish({ ...TEXT, draft: true });
        expect(res.statusCode).toBe(HTTP_OK);
        expect(res.json()).toEqual({ number: 5, url: 'https://github.test/acme/web/pull/5', action: 'updated' });
        expect(writes(b.calls)).toEqual([
            {
                method: 'PATCH',
                url: 'https://api.github.test/repos/acme/web/pulls/5',
                body: { title: TEXT.title, body: TEXT.body },
            },
        ]);
    });

    it('refuses a field that names the target: a repository, a branch, a base', async () => {
        const b = await boot(() => json(HTTP_OK, []));
        for (const extra of [{ repo: 'evil/x' }, { head: 'main' }, { base: 'main' }, { branch: 'main' }]) {
            const res = await b.publish({ ...TEXT, ...extra });
            expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
            expect(res.json()).toMatchObject({ code: 'BAD_PULL_REQUEST' });
        }
        expect(b.calls).toEqual([]);
    });

    it('is a 503 and creates nothing when the attempt’s record cannot be read, and 403 when the run or repository is missing', async () => {
        const down = await boot(() => json(HTTP_OK, []), { defaults: 'throws' });
        expect((await down.publish(TEXT)).statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
        const gone = await boot(() => json(HTTP_OK, []), { defaults: 'missing' });
        expect((await gone.publish(TEXT)).statusCode).toBe(HTTP_FORBIDDEN);
        const bare = await boot(() => json(HTTP_OK, []), { repo: null });
        expect((await bare.publish(TEXT)).statusCode).toBe(HTTP_FORBIDDEN);
        expect([...down.calls, ...gone.calls, ...bare.calls]).toEqual([]);
    });

    it('is a 503 when the organization has no GitHub installation', async () => {
        const b = await boot(() => json(HTTP_OK, []), { installed: false });
        expect((await b.publish(TEXT)).statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
    });
});

describe('POST /api/pull-requests: who may call', () => {
    it('refuses a coordinator, a read-only (replay) principal and a person, and calls GitHub for none', async () => {
        const b = await boot(() => json(HTTP_OK, []));
        const coordinator = await b.publish(TEXT, { kind: 'coordinator' });
        expect(coordinator.statusCode).toBe(HTTP_FORBIDDEN);
        const replay = await b.publish(TEXT, { scopes: ['factory:read'] });
        expect(replay.statusCode).toBe(HTTP_FORBIDDEN);
        const person = await b.app.inject({
            method: 'POST',
            url: '/api/pull-requests',
            headers: { cookie: await signedIn(b.auth, b.member) },
            payload: TEXT,
        });
        expect(person.statusCode).toBe(HTTP_FORBIDDEN);
        expect(b.calls).toEqual([]);
        expect(b.asked).toEqual([]);
    });
});

describe('POST /api/pull-requests: input', () => {
    it.each([
        ['an empty title', { title: '', body: 'x' }],
        ['a blank title', { title: '   ', body: 'x' }],
        ['an oversized title', { title: 'x'.repeat(MAX_PR_TITLE_CHARS + 1), body: 'x' }],
        ['an empty body', { title: 'x', body: '' }],
        ['an oversized body', { title: 'x', body: 'x'.repeat(MAX_PR_BODY_CHARS + 1) }],
        ['a missing body', { title: 'x' }],
        ['a non-boolean draft', { title: 'x', body: 'x', draft: 'yes' }],
    ])('refuses %s before GitHub is called', async (_name, payload) => {
        const b = await boot(() => json(HTTP_OK, []));
        const res = await b.publish(payload);
        expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(res.json()).toMatchObject({ code: 'BAD_PULL_REQUEST' });
        expect(b.calls).toEqual([]);
    });

    it('accepts a title and a body at GitHub’s limits', async () => {
        const b = await boot((call) => (isList(call) ? json(HTTP_OK, []) : json(HTTP_CREATED, pull(9, 'release'))));
        const res = await b.publish({ title: 'x'.repeat(MAX_PR_TITLE_CHARS), body: 'y'.repeat(MAX_PR_BODY_CHARS) });
        expect(res.statusCode).toBe(HTTP_CREATED);
    });
});

describe('POST /api/pull-requests: an unconfirmed lookup is not "no pull request"', () => {
    const failures: [string, Wire][] = [
        ['a 500', () => json(500, {})],
        [
            'a timeout',
            () => {
                throw new DOMException('timed out', 'TimeoutError');
            },
        ],
        ['a body that is not a list', () => json(HTTP_OK, { message: 'hello' })],
        ['a list with a malformed entry', () => json(HTTP_OK, [{ number: 'x' }])],
        ['an unreadable body', () => new Response('not json', { status: HTTP_OK })],
        ['a list of another branch’s pull requests', () => json(HTTP_OK, [pull(3, 'main', 'other')])],
    ];
    it.each(failures)('answers an error and creates nothing after %s', async (_name, wire) => {
        const b = await boot(wire);
        const res = await b.publish(TEXT);
        expect(res.statusCode).toBe(HTTP_FAILED_DEPENDENCY);
        expect(res.json()).toMatchObject({ code: 'PR_GITHUB_UNAVAILABLE' });
        expect(writes(b.calls)).toEqual([]);
    });
});

describe('POST /api/pull-requests: a create whose answer is lost', () => {
    const lists = (open: unknown[][]) => {
        const queue = [...open];
        return (call: Call, create: () => Response) =>
            isList(call) ? json(HTTP_OK, queue.shift() ?? []) : isCreate(call) ? create() : json(HTTP_OK, pull(11));
    };

    it('looks the branch up again after a timeout and returns the pull request that is open', async () => {
        const wire = lists([[], [pull(11)]]);
        const b = await boot((call) =>
            wire(call, () => {
                throw new DOMException('timed out', 'TimeoutError');
            })
        );
        const res = await b.publish(TEXT);
        // The create landed: this call opened it, so it says created.
        expect(res.statusCode).toBe(HTTP_CREATED);
        expect(res.json()).toMatchObject({ number: 11, action: 'created' });
        expect(b.calls.filter(isCreate)).toHaveLength(1);
    });

    it('looks the branch up again when GitHub says one already exists', async () => {
        const wire = lists([[], [pull(12)]]);
        const b = await boot((call) =>
            wire(call, () =>
                json(HTTP_UNPROCESSABLE, {
                    message: 'Validation Failed',
                    errors: [{ message: 'A pull request already exists for acme:factory/x.' }],
                })
            )
        );
        expect((await b.publish(TEXT)).json()).toMatchObject({ number: 11, action: 'updated' });
        expect(b.calls.filter(isCreate)).toHaveLength(1);
        expect(b.calls.find((call) => call.method === 'PATCH')?.url).toMatch(/\/pulls\/12$/);
    });

    it('answers an error, not a second create, when the second lookup finds nothing or fails', async () => {
        const none = await boot((call) => (isList(call) ? json(HTTP_OK, []) : json(502, {})));
        expect((await none.publish(TEXT)).statusCode).toBe(HTTP_FAILED_DEPENDENCY);
        expect(none.calls.filter(isCreate)).toHaveLength(1);
        let lookups = 0;
        const broken = await boot((call) => {
            if (!isList(call)) throw new DOMException('timed out', 'TimeoutError');
            lookups += 1;
            return lookups === 1 ? json(HTTP_OK, []) : json(500, {});
        });
        expect((await broken.publish(TEXT)).statusCode).toBe(HTTP_FAILED_DEPENDENCY);
        expect(broken.calls.filter(isCreate)).toHaveLength(1);
    });
});

describe('POST /api/pull-requests: classified GitHub errors', () => {
    const createFails =
        (status: number, payload: unknown, headers: Record<string, string> = {}): Wire =>
        (call) =>
            isList(call) ? json(HTTP_OK, []) : json(status, payload, headers);

    it.each([
        [
            'the branch is not pushed',
            createFails(HTTP_UNPROCESSABLE, { errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }] }),
            HTTP_CONFLICT,
            'PR_BRANCH_NOT_PUSHED',
        ],
        [
            'there is nothing to compare with the base',
            createFails(HTTP_UNPROCESSABLE, { errors: [{ message: 'No commits between release and factory/x' }] }),
            HTTP_CONFLICT,
            'PR_NOTHING_TO_COMPARE',
        ],
        [
            'the App lacks the permission',
            createFails(HTTP_FORBIDDEN, { message: 'Resource not accessible by integration' }),
            HTTP_FORBIDDEN,
            'PR_PERMISSION_MISSING',
        ],
        [
            'the repository is not installed',
            createFails(404, { message: 'Not Found' }),
            HTTP_FORBIDDEN,
            'PR_PERMISSION_MISSING',
        ],
        [
            'GitHub rate limits (secondary)',
            createFails(
                HTTP_FORBIDDEN,
                { message: 'You have exceeded a secondary rate limit' },
                { 'retry-after': '30' }
            ),
            HTTP_TOO_MANY_REQUESTS,
            'PR_RATE_LIMITED',
        ],
        ['GitHub rate limits (429)', createFails(429, {}), HTTP_TOO_MANY_REQUESTS, 'PR_RATE_LIMITED'],
        ['GitHub is unavailable', createFails(503, {}), HTTP_FAILED_DEPENDENCY, 'PR_GITHUB_UNAVAILABLE'],
        [
            'GitHub refuses the payload',
            createFails(HTTP_UNPROCESSABLE, { message: 'nope' }),
            HTTP_UNPROCESSABLE,
            'BAD_PULL_REQUEST',
        ],
        [
            'the credential is refused',
            createFails(401, { message: 'Bad credentials' }),
            HTTP_FAILED_DEPENDENCY,
            'PR_GITHUB_UNAVAILABLE',
        ],
    ] as const)('tells %s apart', async (_name, wire, status, code) => {
        const b = await boot(wire);
        const res = await b.publish(TEXT);
        expect(res.statusCode).toBe(status);
        expect(res.json()).toMatchObject({ code });
        expect(res.body).not.toContain(SECRET_TOKEN);
    });

    it('says when to retry after a rate limit, and never echoes GitHub’s text or the credential', async () => {
        const b = await boot(
            createFails(HTTP_FORBIDDEN, { message: 'rate limit SECRETTEXT' }, { 'retry-after': '30' })
        );
        const res = await b.publish(TEXT);
        expect(res.headers['retry-after']).toBe('30');
        expect(res.body).not.toContain('SECRETTEXT');
        expect(res.body).not.toContain(SECRET_TOKEN);
    });

    it('classifies a failed update too', async () => {
        const b = await boot((call) =>
            isList(call)
                ? json(HTTP_OK, [pull(5)])
                : json(HTTP_FORBIDDEN, { message: 'Resource not accessible by integration' })
        );
        expect((await b.publish(TEXT)).json()).toMatchObject({ code: 'PR_PERMISSION_MISSING' });
    });
});

describe('POST /api/pull-requests: a call that is cancelled writes nothing more', () => {
    /** The bridge is how a task calls the route: cancel the call while GitHub's answer to one request is held. */
    async function cancelledDuring(holding: (call: Call) => boolean, open: unknown[][]) {
        const lists = [...open];
        const held: { call: Call; release: () => void }[] = [];
        const b = await boot((call) => {
            if (holding(call)) {
                return new Promise<Response>((resolve) => {
                    held.push({
                        call,
                        release: () =>
                            resolve(isList(call) ? json(HTTP_OK, lists.shift() ?? []) : json(HTTP_CREATED, pull(20))),
                    });
                });
            }
            if (isList(call)) return json(HTTP_OK, lists.shift() ?? []);
            return isCreate(call) ? json(HTTP_CREATED, pull(20)) : json(HTTP_OK, pull(20));
        });
        const abort = new AbortController();
        const caller = {
            ...b.member,
            scopes: ['factory:read', 'factory:write'],
            task: { jobId: RUN, rootJobId: ROOT, claimSeq: 1, kind: 'task' as const, delegation: true },
        };
        const answer = createBridge(b.app).call(
            caller as never,
            { method: 'POST', url: '/api/pull-requests', body: TEXT },
            { signal: abort.signal, deadlineAt: Date.now() + 60_000 }
        );
        await vi.waitFor(() => expect(held).toHaveLength(1), { timeout: 5000 });
        abort.abort();
        expect(await answer).toMatchObject({ kind: 'inconclusive' });
        // Let the route see the cancellation, then let GitHub answer the held request.
        await new Promise((resolve) => setTimeout(resolve, 20));
        held[0]?.release();
        await new Promise((resolve) => setTimeout(resolve, 50));
        return b;
    }

    it('creates no pull request when the call is cancelled during the open-pull-request lookup', async () => {
        const b = await cancelledDuring(isList, [[]]);
        expect(writes(b.calls)).toEqual([]);
    });

    it('rewrites no pull request when the call is cancelled during the lookup that found one', async () => {
        const b = await cancelledDuring(isList, [[pull(5)]]);
        expect(writes(b.calls)).toEqual([]);
    });

    it('sends no second lookup, and no rewrite, when the call is cancelled during a create', async () => {
        const b = await cancelledDuring(isCreate, [[], [pull(21)]]);
        expect(b.calls.filter(isCreate)).toHaveLength(1);
        expect(b.calls.filter(isList)).toHaveLength(1);
        expect(b.calls.filter((call) => call.method === 'PATCH')).toEqual([]);
    });
});
