import { describe, expect, it } from 'vitest';
import { FALLBACK_GIT_IDENTITY, createGitIdentityProvider } from '../src/github/git-identity.js';

const API = 'https://api.github.test';

/** A GitHub whose `GET /users/<login>` answers from `users`, counting every call. */
function users(table: Record<string, unknown>) {
    const urls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
        urls.push(String(input));
        const login = decodeURIComponent(String(input).split('/users/')[1] ?? '');
        return login in table
            ? new Response(JSON.stringify(table[login]), { status: 200 })
            : new Response('nope', { status: 404 });
    }) as typeof fetch;
    return { urls, fetchFn };
}

describe('the commit identity of a task', () => {
    it('is the App bot: <slug>[bot] with the bot user id, cached after the first answer', async () => {
        const { urls, fetchFn } = users({ 'acme-board[bot]': { id: 4242 } });
        const identity = createGitIdentityProvider({ slug: async () => 'acme-board', apiUrl: API, fetchFn });

        const expected = { name: 'acme-board[bot]', email: '4242+acme-board[bot]@users.noreply.github.com' };
        await expect(identity()).resolves.toEqual(expected);
        await expect(identity()).resolves.toEqual(expected);
        expect(urls).toEqual([`${API}/users/acme-board%5Bbot%5D`]);
    });

    it('falls back to an address no GitHub account owns when there is no App', async () => {
        const identity = createGitIdentityProvider({ slug: undefined, apiUrl: API, fetchFn: users({}).fetchFn });
        await expect(identity()).resolves.toEqual(FALLBACK_GIT_IDENTITY);
        expect(FALLBACK_GIT_IDENTITY.email).toMatch(/@users\.noreply\.invalid$/);
    });

    it.each([
        ['the slug lookup fails', async () => Promise.reject(new Error('app lookup failed')), { 'x[bot]': { id: 1 } }],
        ['the bot user is unknown', async () => 'x', {}],
        ['the bot user carries no id', async () => 'x', { 'x[bot]': {} }],
    ])('falls back, uncached, when %s', async (_name, slug, table) => {
        const identity = createGitIdentityProvider({ slug, apiUrl: API, fetchFn: users(table).fetchFn });
        await expect(identity()).resolves.toEqual(FALLBACK_GIT_IDENTITY);
    });

    it('does not remember a failure: the next claim resolves the bot once GitHub answers', async () => {
        let up = false;
        const fetchFn = (async () =>
            up
                ? new Response(JSON.stringify({ id: 7 }), { status: 200 })
                : new Response('x', { status: 502 })) as typeof fetch;
        const identity = createGitIdentityProvider({ slug: async () => 'x', apiUrl: API, fetchFn });

        await expect(identity()).resolves.toEqual(FALLBACK_GIT_IDENTITY);
        up = true;
        await expect(identity()).resolves.toEqual({ name: 'x[bot]', email: '7+x[bot]@users.noreply.github.com' });
    });
});
