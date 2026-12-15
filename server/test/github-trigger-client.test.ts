import { describe, expect, it, vi } from 'vitest';
import { createCommentTriggerClient } from '../src/github/trigger-client.js';

/** The comment trigger's GitHub reads: only a 404 is a confirmed answer, every unfinished read is `unconfirmed`. */
const API = 'https://api.example.test';
const TOKEN = 'test-token';
const HTTP_SERVER_ERROR = 500;
const RETRY_AFTER_SECONDS = 7;
const MS_PER_SECOND = 1000;

const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

const clientOf = (fetchFn: typeof fetch, over: { signal?: AbortSignal; tokens?: { get(): Promise<string> } } = {}) =>
    createCommentTriggerClient({ apiUrl: API, tokens: over.tokens ?? { get: async () => TOKEN }, fetchFn });

const fetching = (...responses: (Response | Error)[]) =>
    vi.fn(async () => {
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next ?? answer(HTTP_SERVER_ERROR, {});
    }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

describe('the comment trigger GitHub client', () => {
    it('reads the collaborator permission from role_name, else permission', async () => {
        const fetchFn = fetching(
            answer(200, { permission: 'write', role_name: 'maintain' }),
            answer(200, { permission: 'write', role_name: 'triage' }),
            answer(200, { permission: 'read', role_name: 'my-custom-role' }),
            answer(200, { permission: 'none' })
        );
        const client = clientOf(fetchFn);
        const reads: unknown[] = [];
        for (let i = 0; i < 4; i += 1) reads.push(await client.permissionOf('acme/web', 'octocat'));
        expect(reads).toEqual(
            ['maintain', 'triage', 'read', 'none'].map((permission) => ({ kind: 'known', permission }))
        );
        const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(`${API}/repos/acme/web/collaborators/octocat/permission`);
        expect(init.method).toBe('GET');
        expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    });

    it('treats a 404 as absent and every unfinished read as unconfirmed', async () => {
        const aborted = AbortSignal.abort();
        const cases: { name: string; client: ReturnType<typeof clientOf>; signal?: AbortSignal }[] = [
            { name: '404', client: clientOf(fetching(answer(404, {}))) },
            ...[500, 502, 401, 403].map((status) => ({
                name: String(status),
                client: clientOf(fetching(answer(status, {}))),
            })),
            {
                name: '429',
                client: clientOf(fetching(answer(429, {}, { 'retry-after': String(RETRY_AFTER_SECONDS) }))),
            },
            { name: 'not json', client: clientOf(fetching(answer(200, 'not json'))) },
            { name: 'bad permission', client: clientOf(fetching(answer(200, { permission: 5 }))) },
            { name: 'throws', client: clientOf(fetching(new Error('socket hang up'))) },
            {
                name: 'aborted',
                client: clientOf(
                    vi.fn(async (_url: unknown, options?: RequestInit) => {
                        if (options?.signal?.aborted) throw options.signal.reason;
                        return answer(200, { permission: 'write' });
                    }) as unknown as typeof fetch
                ),
                signal: aborted,
            },
            {
                name: 'token',
                client: clientOf(fetching(answer(200, { permission: 'write' })), {
                    tokens: {
                        get: async () => {
                            throw new Error('mint failed');
                        },
                    },
                }),
            },
        ];
        for (const c of cases) {
            const read = await c.client.permissionOf('acme/web', 'octocat', c.signal);
            if (c.name === '404') {
                expect(read).toEqual({ kind: 'absent' });
                continue;
            }
            expect(read, c.name).toMatchObject({ kind: 'unconfirmed' });
            expect((read as { reason: string }).reason, c.name).not.toBe('');
            if (c.name === '429') {
                expect(read).toMatchObject({ retryAfterMs: RETRY_AFTER_SECONDS * MS_PER_SECOND });
            }
        }
    });

    it('reads a pull request head and base and never guesses from a bad answer', async () => {
        const fetchFn = fetching(
            answer(200, { head: { ref: 'feature' }, base: { ref: 'main' } }),
            answer(404, {}),
            answer(500, {}),
            answer(200, { head: {} })
        );
        const client = clientOf(fetchFn);
        expect(await client.pullOf('acme/web', 7)).toEqual({ kind: 'known', head: 'feature', base: 'main' });
        expect(await client.pullOf('acme/web', 7)).toEqual({ kind: 'absent' });
        expect(await client.pullOf('acme/web', 7)).toMatchObject({ kind: 'unconfirmed' });
        expect(await client.pullOf('acme/web', 7)).toMatchObject({ kind: 'unconfirmed' });
        expect((fetchFn.mock.calls[0] as [string])[0]).toBe(`${API}/repos/acme/web/pulls/7`);
    });

    it('acknowledges with an eyes reaction and reports failure as false', async () => {
        const fetchFn = fetching(answer(201, {}), answer(500, {}), new Error('socket hang up'));
        const client = clientOf(fetchFn);
        expect(await client.acknowledge('acme/web', 9001)).toBe(true);
        expect(await client.acknowledge('acme/web', 9001)).toBe(false);
        expect(await client.acknowledge('acme/web', 9001)).toBe(false);
        const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(`${API}/repos/acme/web/issues/comments/9001/reactions`);
        expect(init.method).toBe('POST');
        expect(init.body).toBe('{"content":"eyes"}');
    });
});
