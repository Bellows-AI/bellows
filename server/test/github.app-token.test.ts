import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { GitHubConfig } from '../src/config.js';
import { createAppInstallationLister } from '../src/github/app-installations.js';
import { createAppSlugProvider, installationTokenProvider, RUNNER_TOKEN_PERMISSIONS } from '../src/github/app-token.js';
import { HTTP_FORBIDDEN } from './helpers-http.js';

/*
 * The key is generated HERE, per run, and never committed. A fixture private key in a repository is
 * indistinguishable from a leaked one to anybody scanning, and this suite needs a real RSA key
 * because the whole point of the case below is that the JWT verifies against its public half.
 *
 * 2048 bits rather than 4096: GitHub accepts it, and generating one is fast enough to sit in an
 * offline unit suite.
 */
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

const API = 'https://api.github.test';
const HOUR_MS = 3600_000;
const MINUTE_MS = 60_000;
const MS_PER_SECOND = 1000;

function appConfig(overrides: Partial<Extract<GitHubConfig, { mode: 'app' }>> = {}) {
    return {
        mode: 'app' as const,
        appId: 'Iv23liEXAMPLE',
        privateKeyPem: PEM,
        apiUrl: API,
        ...overrides,
    };
}

/** The provider under test: every mint names an explicit installation since #99. */
const provider = (overrides: {
    installationId?: string;
    fetchFn: typeof fetch;
    now?: () => number;
    mintTimeoutMs?: number;
}) =>
    installationTokenProvider({
        github: appConfig(),
        installationId: overrides.installationId ?? '4242',
        fetchFn: overrides.fetchFn,
        ...(overrides.now ? { now: overrides.now } : {}),
        ...(overrides.mintTimeoutMs ? { mintTimeoutMs: overrides.mintTimeoutMs } : {}),
    });

interface Call {
    url: string;
    method: string;
    authorization: string;
    body: unknown;
}

/** Records every request and answers the token endpoint. No network, no timers. */
function stubFetch(
    options: {
        expiresAt?: () => string;
        token?: () => string;
        installations?: unknown;
        app?: unknown;
        /** What GitHub answers beside the token, given the requested body; the default echoes the request. */
        grant?: (requested: Record<string, unknown> | undefined) => Record<string, unknown>;
        /** The answer to DELETE /installation/token; a throw is a network failure. */
        revoke?: () => Response | Promise<Response>;
    } = {}
) {
    const calls: Call[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({
            url,
            method: init?.method ?? 'GET',
            authorization: String((init?.headers as Record<string, string>)?.authorization ?? ''),
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        });
        if (url.endsWith('/installation/token') && init?.method === 'DELETE') {
            return (await options.revoke?.()) ?? new Response(null, { status: 204 });
        }
        if (url.includes('/access_tokens')) {
            const requested =
                typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
            const echoed = requested
                ? {
                      permissions: requested.permissions,
                      ...(requested.repositories
                          ? { repositories: (requested.repositories as string[]).map((name) => ({ name })) }
                          : {}),
                  }
                : {};
            return new Response(
                JSON.stringify({
                    token: options.token?.() ?? 'ghs_installation_token',
                    expires_at: options.expiresAt?.() ?? new Date(Date.now() + HOUR_MS).toISOString(),
                    ...(options.grant ? options.grant(requested) : echoed),
                }),
                { status: 201 }
            );
        }
        if (url.includes('/app/installations')) {
            return new Response(JSON.stringify(options.installations ?? [{ id: 99, account: { login: 'acme' } }]), {
                status: 200,
            });
        }
        if (url.endsWith('/app')) {
            return new Response(JSON.stringify(options.app ?? { slug: 'stub-app' }), { status: 200 });
        }
        return new Response('unexpected', { status: 500 });
    }) as typeof fetch;
    return { calls, fetchFn };
}

/** Splits the JWT the provider signed off the Authorization header of the mint request. */
function jwtFrom(calls: Call[]): { header: Record<string, unknown>; payload: Record<string, unknown>; raw: string } {
    const mint = calls.find((call) => call.url.includes('/access_tokens'));
    if (!mint) throw new Error('nothing minted a token');
    const raw = mint.authorization.replace(/^Bearer /, '');
    const [header, payload] = raw.split('.');
    return {
        header: JSON.parse(Buffer.from(header as string, 'base64url').toString()),
        payload: JSON.parse(Buffer.from(payload as string, 'base64url').toString()),
        raw,
    };
}

describe('the App JWT', () => {
    it('is RS256 and verifies against the public half of the key', async () => {
        const { calls, fetchFn } = stubFetch();
        await provider({ fetchFn }).get();

        const { header, raw } = jwtFrom(calls);
        expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });

        const [h, p, signature] = raw.split('.');
        const verified = createVerify('RSA-SHA256')
            .update(`${h}.${p}`)
            .end()
            .verify(
                createPublicKey(publicKey.export({ type: 'spki', format: 'pem' }) as string),
                Buffer.from(signature as string, 'base64url')
            );
        expect(verified).toBe(true);
    });

    it('backdates iat, because GitHub rejects one in its own future', async () => {
        // The two clocks are not the same clock, and a machine running a few seconds fast would
        // otherwise fail every mint with a 401 that reads exactly like a bad key.
        const now = Date.parse('2026-08-21T12:00:00.000Z');
        const { calls, fetchFn } = stubFetch();
        await provider({ fetchFn, now: () => now }).get();

        const IAT_BACKDATE_SECONDS = 60;
        const JWT_LIFETIME_SECONDS = 540;
        const { payload } = jwtFrom(calls);
        expect(payload.iat).toBe(Math.floor(now / MS_PER_SECOND) - IAT_BACKDATE_SECONDS);
        // Under GitHub's 10 minute ceiling, with room for a slow clock at the other end too.
        expect((payload.exp as number) - (payload.iat as number)).toBe(JWT_LIFETIME_SECONDS);
    });

    it('sends the app id as a string, so a client id of the Iv23li… form still works', async () => {
        const { calls, fetchFn } = stubFetch();
        await provider({ fetchFn }).get();
        expect(jwtFrom(calls).payload.iss).toBe('Iv23liEXAMPLE');
    });

    it('refuses a key that is not a usable private key, at construction', async () => {
        // Boot-fatal, where loadConfig's shape check left off: a well-formed PEM header around
        // nothing would otherwise fail at the first fetch, minutes later.
        expect(() =>
            installationTokenProvider({
                github: appConfig({
                    privateKeyPem: '-----BEGIN RSA PRIVATE KEY-----\nnope\n-----END RSA PRIVATE KEY-----',
                }),
                installationId: '4242',
                fetchFn: stubFetch().fetchFn,
            })
        ).toThrow(/not a usable private key/);
    });
});

describe('the installation token', () => {
    it('is cached until the refresh margin, then re-minted', async () => {
        let now = Date.parse('2026-08-21T12:00:00.000Z');
        const { calls, fetchFn } = stubFetch({ expiresAt: () => new Date(now + HOUR_MS).toISOString() });
        const tokens = provider({ fetchFn, now: () => now });

        await tokens.get();
        const mints = () => calls.filter((call) => call.url.includes('/access_tokens')).length;
        const SINGLE_MINT = 1;
        expect(mints()).toBe(SINGLE_MINT);

        // Inside the hour but outside the five-minute margin: still the cached token.
        const WITHIN_MARGIN_MINUTES = 50;
        now += WITHIN_MARGIN_MINUTES * MINUTE_MS;
        await tokens.get();
        expect(mints()).toBe(SINGLE_MINT);

        // Inside the margin. A full repo walk is minutes of paging, so a token that expires
        // mid-walk fails halfway with a 401 that reads as a rejected credential.
        const INSIDE_MARGIN_MINUTES = 7;
        const DOUBLE_MINT = 2;
        now += INSIDE_MARGIN_MINUTES * MINUTE_MS;
        await tokens.get();
        expect(mints()).toBe(DOUBLE_MINT);
    });

    it('mints once when two callers race a cold cache', async () => {
        // GitHub does not invalidate the loser, so a double mint leaves a live token nothing holds.
        const { calls, fetchFn } = stubFetch();
        const tokens = provider({ fetchFn });

        const [a, b] = await Promise.all([tokens.get(), tokens.get()]);
        expect(a).toBe(b);
        expect(calls.filter((call) => call.url.includes('/access_tokens'))).toHaveLength(1);
    });

    it('abandons a mint that hangs rather than holding the caller forever', async () => {
        /*
         * A runner's credential request waits on this mint, so a GitHub that never answers would
         * hold that request open. The mint has to abort, and the caller answers the failure. This
         * stub only settles when its signal does.
         */
        const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init?.signal?.reason));
            })) as typeof fetch;
        const tokens = installationTokenProvider({
            github: appConfig(),
            installationId: '4242',
            fetchFn,
            mintTimeoutMs: 10,
        });

        await expect(tokens.fresh()).rejects.toMatchObject({ name: 'TimeoutError' });
    });

    it('gives two attempts asking at once two distinct tokens', async () => {
        /*
         * A scoped mint is one attempt's credential (docs/connections.md): joining another
         * caller's in-flight mint would hand two attempts the same token, so neither shares.
         */
        let serial = 0;
        const { calls, fetchFn } = stubFetch({ token: () => `ghs_${++serial}` });
        const tokens = provider({ fetchFn });

        const [a, b] = await Promise.all([tokens.fresh('acme/widgets'), tokens.fresh('acme/widgets')]);
        expect(a.token).not.toBe(b.token);
        expect(calls.filter((call) => call.url.includes('/access_tokens'))).toHaveLength(2);
    });

    it("reports GitHub's own expires_at on a fresh mint", async () => {
        const expiry = '2026-08-21T12:10:00.000Z';
        const { fetchFn } = stubFetch({ expiresAt: () => expiry });
        await expect(provider({ fetchFn }).fresh('acme/widgets')).resolves.toEqual({
            token: 'ghs_installation_token',
            expiresAt: expiry,
            permissions: RUNNER_TOKEN_PERMISSIONS,
            repositories: ['widgets'],
        });
    });

    it("trusts GitHub's expires_at rather than assuming an hour", async () => {
        let now = Date.parse('2026-08-21T12:00:00.000Z');
        // A ten-minute token: entirely inside what an assumed hour would consider fresh.
        const TOKEN_LIFETIME_MINUTES = 10;
        const { calls, fetchFn } = stubFetch({
            expiresAt: () => new Date(now + TOKEN_LIFETIME_MINUTES * MINUTE_MS).toISOString(),
        });
        const tokens = provider({ fetchFn, now: () => now });

        const SECOND_MINT_ADVANCE_MINUTES = 6;
        const EXPECTED_MINTS = 2;
        await tokens.get();
        now += SECOND_MINT_ADVANCE_MINUTES * MINUTE_MS;
        await tokens.get();
        expect(calls.filter((call) => call.url.includes('/access_tokens'))).toHaveLength(EXPECTED_MINTS);
    });

    it('mints fresh on demand, never serving the cache', async () => {
        /*
         * A runner's credential has to start from full life: served from the cache it can carry
         * the five-minute refresh margin, which is the runner helper's own renewal skew.
         */
        let now = Date.parse('2026-08-21T12:00:00.000Z');
        let serial = 0;
        const { calls, fetchFn } = stubFetch({
            token: () => `ghs_${++serial}`,
            expiresAt: () => new Date(now + HOUR_MS).toISOString(),
        });
        const tokens = provider({ fetchFn, now: () => now });
        const mints = () => calls.filter((call) => call.url.includes('/access_tokens')).length;

        const SINGLE_MINT = 1;
        const DOUBLE_MINT = 2;
        const cached = await tokens.get();
        expect(cached).toBe('ghs_1');
        expect(mints()).toBe(SINGLE_MINT);

        // Minutes into the cached token's hour, a runner's ask still mints, and gets a different token.
        const WITHIN_HOUR_ADVANCE_MINUTES = 50;
        now += WITHIN_HOUR_ADVANCE_MINUTES * MINUTE_MS;
        const fresh = await tokens.fresh();
        expect(fresh.token).toBe('ghs_2');
        expect(mints()).toBe(DOUBLE_MINT);

        // The fresh mint is repo-scoped, so it is not what the cache holds: ordinary reads need
        // every repository and keep riding the unscoped token.
        await expect(tokens.get()).resolves.toBe('ghs_1');
        expect(mints()).toBe(DOUBLE_MINT);
    });

    it("narrows a fresh mint to the task's repo and the runner's permissions", async () => {
        const { calls, fetchFn } = stubFetch();
        const tokens = provider({ fetchFn });

        await tokens.fresh('acme/widgets');
        await tokens.get();

        const [scoped, unscoped] = calls.filter((call) => call.url.includes('/access_tokens'));
        expect(scoped?.body).toEqual({ repositories: ['widgets'], permissions: RUNNER_TOKEN_PERMISSIONS });
        // The repo-read path still needs the whole installation.
        expect(unscoped?.body).toBeUndefined();
    });

    it('narrows the permissions alone when the task names no repo', async () => {
        const { calls, fetchFn } = stubFetch();
        await provider({ fetchFn }).fresh(null);
        expect(calls.find((call) => call.url.includes('/access_tokens'))?.body).toEqual({
            permissions: RUNNER_TOKEN_PERMISSIONS,
        });
    });

    it('requests actions:read, which gh pr checks needs to read a check suite workflow run', () => {
        expect(RUNNER_TOKEN_PERMISSIONS).toEqual({
            contents: 'write',
            pull_requests: 'write',
            issues: 'write',
            checks: 'read',
            actions: 'read',
        });
    });

    it('names the permissions and how to grant them when GitHub refuses a narrowed mint with a 422', async () => {
        const fetchFn = (async () =>
            new Response(
                JSON.stringify({ message: 'The permissions requested are not granted to this installation.' }),
                {
                    status: 422,
                }
            )) as typeof fetch;

        const failure = await provider({ fetchFn })
            .fresh('acme/widgets')
            .then(
                () => null,
                (error: unknown) => error as Error
            );

        expect(failure?.message).toMatch(/failed with 422/);
        expect(failure?.message).toMatch(/Actions: read/);
        expect(failure?.message).toMatch(/GitHub App.*permissions/s);
    });

    it('leaves a 422 on the unscoped mint as GitHub reported it', async () => {
        const fetchFn = (async () => new Response('nope', { status: 422 })) as typeof fetch;
        await expect(provider({ fetchFn }).get()).rejects.not.toThrow(/Actions: read/);
    });

    it('refuses a repo label that is not owner/name rather than minting wide', async () => {
        const { calls, fetchFn } = stubFetch();
        await expect(provider({ fetchFn }).fresh('widgets')).rejects.toThrow(/owner\/name/);
        expect(calls).toHaveLength(0);
    });

    it("never hands one attempt's in-flight mint to another", async () => {
        let serial = 0;
        const { calls, fetchFn } = stubFetch({ token: () => `ghs_${++serial}` });
        const tokens = provider({ fetchFn });

        const [a, b, a2] = await Promise.all([tokens.fresh('acme/a'), tokens.fresh('acme/b'), tokens.fresh('acme/a')]);
        expect(new Set([a.token, b.token, a2.token]).size).toBe(3);
        const bodies = calls.filter((call) => call.url.includes('/access_tokens')).map((call) => call.body);
        expect(bodies).toEqual([
            { repositories: ['a'], permissions: RUNNER_TOKEN_PERMISSIONS },
            { repositories: ['b'], permissions: RUNNER_TOKEN_PERMISSIONS },
            { repositories: ['a'], permissions: RUNNER_TOKEN_PERMISSIONS },
        ]);
    });
});

describe('the ceiling of a narrowed mint, and its revocation', () => {
    const revokes = (calls: Call[]) => calls.filter((call) => call.method === 'DELETE');
    const refusal = (run: Promise<unknown>) =>
        run.then(
            () => null,
            (error: unknown) => error as Error
        );

    it('refuses a token broader than RUNNER_TOKEN_PERMISSIONS and revokes it at the configured host', async () => {
        const { calls, fetchFn } = stubFetch({
            token: () => 'ghs_too_broad',
            grant: () => ({
                permissions: { ...RUNNER_TOKEN_PERMISSIONS, administration: 'write' },
                repositories: [{ name: 'widgets' }],
            }),
        });
        const failure = await refusal(provider({ fetchFn }).fresh('acme/widgets'));
        expect(failure?.message).toMatch(/broader than requested/);
        expect(failure?.message).not.toContain('ghs_too_broad');
        expect(revokes(calls)).toEqual([
            expect.objectContaining({ url: `${API}/installation/token`, authorization: 'Bearer ghs_too_broad' }),
        ]);
    });

    it('refuses a permission answered at a higher access than asked', async () => {
        const { calls, fetchFn } = stubFetch({
            grant: () => ({
                permissions: { ...RUNNER_TOKEN_PERMISSIONS, checks: 'write' },
                repositories: [{ name: 'widgets' }],
            }),
        });
        await expect(provider({ fetchFn }).fresh('acme/widgets')).rejects.toThrow(/broader than requested/);
        expect(revokes(calls)).toHaveLength(1);
    });

    it('accepts the read-only metadata permission GitHub adds to every installation token', async () => {
        const { calls, fetchFn } = stubFetch({
            grant: () => ({
                permissions: { ...RUNNER_TOKEN_PERMISSIONS, metadata: 'read' },
                repositories: [{ name: 'widgets' }],
            }),
        });
        await expect(provider({ fetchFn }).fresh('acme/widgets')).resolves.toMatchObject({ repositories: ['widgets'] });
        expect(revokes(calls)).toHaveLength(0);
    });

    it('refuses a token for more repositories than the one asked, and revokes it', async () => {
        const { calls, fetchFn } = stubFetch({
            grant: () => ({
                permissions: RUNNER_TOKEN_PERMISSIONS,
                repositories: [{ name: 'widgets' }, { name: 'gadgets' }],
            }),
        });
        await expect(provider({ fetchFn }).fresh('acme/widgets')).rejects.toThrow(/broader than requested/);
        expect(revokes(calls)).toHaveLength(1);
    });

    it('refuses a token for a different repository than the one asked', async () => {
        const { calls, fetchFn } = stubFetch({
            grant: () => ({ permissions: RUNNER_TOKEN_PERMISSIONS, repositories: [{ name: 'gadgets' }] }),
        });
        await expect(provider({ fetchFn }).fresh('acme/widgets')).rejects.toThrow(/broader than requested/);
        expect(revokes(calls)).toHaveLength(1);
    });

    it.each([
        ['no permissions field', () => ({ repositories: [{ name: 'widgets' }] })],
        ['a malformed permissions field', () => ({ permissions: 'all', repositories: [{ name: 'widgets' }] })],
        ['no repositories field for a repository ask', () => ({ permissions: RUNNER_TOKEN_PERMISSIONS })],
    ])('refuses an answer with %s: unverified is refused', async (_name, grant) => {
        const { calls, fetchFn } = stubFetch({ grant });
        await expect(provider({ fetchFn }).fresh('acme/widgets')).rejects.toThrow(/broader than requested/);
        expect(revokes(calls)).toHaveLength(1);
    });

    it('still refuses when the revoke of a rejected token fails', async () => {
        const { fetchFn } = stubFetch({
            grant: () => ({ permissions: { administration: 'write' } }),
            revoke: () => {
                throw new Error('network down');
            },
        });
        await expect(provider({ fetchFn }).fresh('acme/widgets')).rejects.toThrow(/broader than requested/);
    });

    it.each([
        [204, 'revoked'],
        [401, 'revoked'],
        [403, 'failed'],
        [500, 'failed'],
    ] as const)('maps a revoke answered %s to %s, once, at the configured host', async (status, outcome) => {
        const { calls, fetchFn } = stubFetch({ revoke: () => new Response(null, { status }) });
        await expect(provider({ fetchFn }).revoke('ghs_to_revoke')).resolves.toBe(outcome);
        expect(revokes(calls)).toEqual([
            expect.objectContaining({ url: `${API}/installation/token`, authorization: 'Bearer ghs_to_revoke' }),
        ]);
    });

    it('maps a revoke that throws or times out to failed, never retried', async () => {
        const thrown = stubFetch({
            revoke: () => {
                throw new Error('reset');
            },
        });
        await expect(provider({ fetchFn: thrown.fetchFn }).revoke('ghs_x')).resolves.toBe('failed');
        expect(revokes(thrown.calls)).toHaveLength(1);

        const hung = (async (_url: string | URL | Request, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            })) as typeof fetch;
        await expect(provider({ fetchFn: hung, mintTimeoutMs: 10 }).revoke('ghs_x')).resolves.toBe('failed');
    });
});

describe('an explicit installation id (#99)', () => {
    it('mints against it and never discovers', async () => {
        /*
         * The per-org mint path: the org registry passes each organization's installation_id, so
         * the provider is told the installation rather than guessing one. Discovery would be
         * fatal here by design — an App with several installations cannot answer "which one".
         */
        const { calls, fetchFn } = stubFetch({ installations: [] });
        const tokens = provider({ installationId: '777', fetchFn });

        await tokens.get();
        expect(calls.some((call) => call.url.includes('/app/installations?'))).toBe(false);
        expect(calls.find((call) => call.url.includes('/access_tokens'))?.url).toBe(
            `${API}/app/installations/777/access_tokens`
        );
    });

    it('answers installationId() without a mint when it was given one', async () => {
        const { calls, fetchFn } = stubFetch();
        const tokens = provider({ installationId: '777', fetchFn });

        await expect(tokens.installationId()).resolves.toBe('777');
        expect(calls).toHaveLength(0);
    });
});

describe('the app slug', () => {
    it('asks GET /app with a JWT and caches the answer', async () => {
        const { calls, fetchFn } = stubFetch({ app: { slug: 'acme-factory' } });
        const slug = createAppSlugProvider({ github: appConfig(), fetchFn });

        await expect(slug.slug()).resolves.toBe('acme-factory');
        await expect(slug.slug()).resolves.toBe('acme-factory');
        expect(calls.filter((call) => call.url.endsWith('/app'))).toHaveLength(1);
        // The App JWT, not an installation token: GET /app has no installation to act on.
        const [header, payload] = calls
            .find((call) => call.url.endsWith('/app'))!
            .authorization.replace(/^Bearer /, '')
            .split('.');
        expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
        expect(JSON.parse(Buffer.from(payload!, 'base64url').toString()).iss).toBe('Iv23liEXAMPLE');
    });

    it('does not cache a failure', async () => {
        // Called from the sign-in path (0 installations → install page); a transient miss must
        // not be remembered, or every sign-in for the next process lifetime would fail.
        const { fetchFn } = stubFetch({ app: { slug: 'acme-factory' } });
        let appCalls = 0;
        const failing = (async (input: string | URL | Request, init?: RequestInit) => {
            if (String(input).endsWith('/app') && appCalls++ === 0) return new Response('nope', { status: 502 });
            return fetchFn(input, init);
        }) as typeof fetch;
        const slug = createAppSlugProvider({ github: appConfig(), fetchFn: failing });

        await expect(slug.slug()).rejects.toThrow(/failed with 502/);
        // The retry succeeds — and the retry having been MADE at all is the no-caching proof.
        await expect(slug.slug()).resolves.toBe('acme-factory');
    });

    it('refuses an answer that carries no slug', async () => {
        const { fetchFn } = stubFetch({ app: {} });
        await expect(createAppSlugProvider({ github: appConfig(), fetchFn }).slug()).rejects.toThrow(/carried no slug/);
    });
});

const LIST_PAGE_SIZE = 100;

/** A lister over a fake GitHub that answers page N with `pages[N - 1]`, the last page repeating. */
function listerRig(pages: unknown[], status = 200) {
    const calls: { url: string; authorization: string }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') ?? '' });
        return new Response(JSON.stringify(pages[Math.min(calls.length, pages.length) - 1]), { status });
    }) as typeof fetch;
    const list = createAppInstallationLister({
        github: { mode: 'app', appId: '12345', privateKeyPem: PEM, apiUrl: API },
        fetchFn,
    });
    return { calls, list };
}

const fullPage = Array.from({ length: LIST_PAGE_SIZE }, (_, i) => ({ id: i + 1, account: { login: `org-${i}` } }));

describe("the App's installation list", () => {
    it('lists every installation with the App JWT and maps the accounts', async () => {
        const { calls, list } = listerRig([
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
        const { calls, list } = listerRig([fullPage, [{ id: 999, account: null }]]);
        expect(await list()).toHaveLength(LIST_PAGE_SIZE + 1);
        expect(calls).toHaveLength(2);
    });

    it('rejects past the page cap instead of returning a prefix', async () => {
        await expect(listerRig([fullPage]).list()).rejects.toThrow('refusing a truncated list');
    });

    it('rejects an answer that is not a confirmed list', async () => {
        await expect(listerRig([{ message: 'no' }], HTTP_FORBIDDEN).list()).rejects.toThrow(
            'installation list failed with 403'
        );
        await expect(listerRig([null]).list()).rejects.toThrow('installation list is not an array');
        await expect(listerRig([[{ account: { login: 'ghost' } }]]).list()).rejects.toThrow('row without a numeric id');
    });
});
