import { describe, expect, it } from 'vitest';
import { offlineInstallations } from '../src/auth/offline-installations.js';
import { githubAuth } from './helpers-config.js';

const WHO = { githubUserId: 4242, login: 'octocat', displayName: null, avatarUrl: null };
const auth = githubAuth() as Extract<ReturnType<typeof githubAuth>, { mode: 'github' }>;

describe("the offline entry's installations", () => {
    it('reads the stub identity provider and sends no credential', async () => {
        const calls: { url: string; headers: Headers }[] = [];
        const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
            calls.push({ url: String(input), headers: new Headers(init?.headers) });
            return Response.json({ installations: [{ id: 999999, account: { login: 'acme' } }] });
        }) as typeof fetch;
        expect(await offlineInstallations(auth, fetchFn)(WHO, [])).toEqual([{ id: '999999', account: 'acme' }]);
        expect(calls[0]!.url).toBe('https://api.github.test/user/installations');
        expect(calls[0]!.headers.has('authorization')).toBe(false);
    });

    it('rejects when the stub refuses', async () => {
        const fetchFn = (async () => new Response('{}', { status: 401 })) as typeof fetch;
        await expect(offlineInstallations(auth, fetchFn)(WHO, [])).rejects.toThrow(
            'stub installation lookup failed with 401'
        );
    });
});
