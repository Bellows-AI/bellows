import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createAppInstallationLister } from '../src/github/app-installations.js';
import { HTTP_FORBIDDEN } from './helpers-http.js';

// Generated per run, never committed, as in github.app-token.test.ts.
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const PAGE_SIZE = 100;

/** A lister over a fake GitHub that answers page N with `pages[N - 1]`, the last page repeating. */
function rig(pages: unknown[], status = 200) {
    const calls: { url: string; authorization: string }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') ?? '' });
        return new Response(JSON.stringify(pages[Math.min(calls.length, pages.length) - 1]), { status });
    }) as typeof fetch;
    const list = createAppInstallationLister({
        github: { mode: 'app', appId: '12345', privateKeyPem: PEM, apiUrl: 'https://api.github.test' },
        fetchFn,
    });
    return { calls, list };
}

const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) => ({ id: i + 1, account: { login: `org-${i}` } }));

describe("the App's installation list", () => {
    it('lists every installation with the App JWT and maps the accounts', async () => {
        const { calls, list } = rig([
            [
                { id: 999999, account: { login: 'acme', type: 'Organization', id: 1 } },
                { id: 888888, account: null },
            ],
        ]);
        expect(await list()).toEqual([
            { id: '999999', account: 'acme', accountType: 'Organization', accountId: 1 },
            { id: '888888', account: null },
        ]);
        expect(calls.map((call) => call.url)).toEqual([
            'https://api.github.test/app/installations?per_page=100&page=1',
        ]);
        // Three dot-separated parts: the App JWT, not a person's or an installation's token.
        expect(calls[0]!.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    });

    it('walks pages until a short one', async () => {
        const { calls, list } = rig([fullPage, [{ id: 999, account: null }]]);
        expect(await list()).toHaveLength(PAGE_SIZE + 1);
        expect(calls).toHaveLength(2);
    });

    it('rejects past the page cap instead of returning a prefix', async () => {
        await expect(rig([fullPage]).list()).rejects.toThrow('refusing a truncated list');
    });

    it('rejects an answer that is not a confirmed list', async () => {
        await expect(rig([{ message: 'no' }], HTTP_FORBIDDEN).list()).rejects.toThrow(
            'installation list failed with 403'
        );
        await expect(rig([null]).list()).rejects.toThrow('installation list is not an array');
        await expect(rig([[{ account: { login: 'ghost' } }]]).list()).rejects.toThrow('row without a numeric id');
    });
});
