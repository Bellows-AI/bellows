import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { InjectOptions } from 'fastify';
import type { AuthConfig } from '../src/config.js';
import type { JobActionStore } from '../src/db/jobs/job-store-action-types.js';
import type { JobReadStore } from '../src/db/jobs/job-store-reads.js';
import type { JobStore } from '../src/db/jobs/job-store-types.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import type { MemoryAuthStore } from './helpers-auth-store.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth } from './helpers-config.js';
import { signedIn } from './helpers-identity.js';
import { jobStoreSlice } from './helpers-registry.js';
import {
    HTTP_ACCEPTED,
    HTTP_BAD_REQUEST,
    HTTP_CREATED,
    HTTP_FORBIDDEN,
    HTTP_NOT_FOUND,
    HTTP_OK,
    HTTP_UNAUTHORIZED,
    HTTP_UNAVAILABLE,
    trackApps,
} from './helpers-http.js';
import { storeOutage } from './helpers-outage.js';
import { registerAuthArea } from '../src/areas/auth.js';
import { registerJobsArea } from '../src/areas/jobs.js';
import { registerStatsArea } from '../src/areas/stats.js';
import { registerOperatorArea } from '../src/areas/operator.js';
import { forAreas } from './helpers-harness-area.js';

const AREAS = [registerAuthArea, registerJobsArea, registerStatsArea, registerOperatorArea];
const { buildWithAuth } = forAreas(AREAS);

const ORG = 'test-org';
const JOB_ID = '11111111-1111-4111-8111-111111111111';

// The prefixes are the wire contract — greppable when leaked — so they are asserted as literals
// here rather than re-imported from the implementation.
const FAT = 'fat_';
const OAT = 'oat_';

const track = trackApps();

/** Records the author every created job carries — the audit property this whole feature guards.
 *  `waits`, when given, records the settle long-poll's holds the same way. */
const jobStub = (authors: string[], waits: { id: string; timeoutMs: number }[] = []): JobStore => {
    const stub: Partial<JobActionStore & JobReadStore> = {
        async create(_command, createdBy) {
            authors.push(String(createdBy));
            return { id: JOB_ID };
        },
        async get() {
            return null as Awaited<ReturnType<JobReadStore['get']>>;
        },
        async waitForSettle(id: string, timeoutMs: number) {
            waits.push({ id, timeoutMs });
            return { result: 'terminal' } as Awaited<ReturnType<JobReadStore['waitForSettle']>>;
        },
        async thread() {
            return [] as Awaited<ReturnType<JobReadStore['thread']>>;
        },
        async list() {
            return [] as Awaited<ReturnType<JobReadStore['list']>>;
        },
    };
    return jobStoreSlice<JobActionStore & JobReadStore>(stub);
};

async function build(
    auth: AuthConfig,
    store: MemoryAuthStore,
    authors: string[] = [],
    waits: { id: string; timeoutMs: number }[] = []
) {
    const repos = staticRepoSource([{ owner: 'Bellows-AI', name: 'bellows.ai' }]);
    return track(await buildWithAuth(auth, store, { repos, jobs: jobStub(authors, waits) }));
}

type InjectMethod = NonNullable<InjectOptions['method']>;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('personal access tokens: authentication', () => {
    it('acts as its user on the board reads', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const server = await build(githubAuth(), store);

        const response = await server.inject({ method: 'GET', url: '/api/jobs', headers: bearer(token) });

        expect(response.statusCode).toBe(HTTP_OK);
    });

    // The settle long-poll is the CLI client's read — the credential table applies
    // unchanged. A fat_ bearer walks the whole path: past the wall, through the hold (asserted on
    // the store, so a skipped hold cannot pass for a 404 the plain read would also answer), into
    // the read — the 404 is the stub's answer for an id it does not hold, never a 401.
    it('holds the settle long-poll under its user\u2019s credential', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const waits: { id: string; timeoutMs: number }[] = [];
        const server = await build(githubAuth(), store, [], waits);

        const response = await server.inject({
            method: 'GET',
            url: `/api/jobs/${JOB_ID}?waitFor=terminal&timeout=1`,
            headers: bearer(token),
        });

        expect(response.statusCode).toBe(HTTP_NOT_FOUND);
        expect(waits).toEqual([{ id: JOB_ID, timeoutMs: 1_000 }]);
    });

    // The browser's credential, same hold — the third cell of the long-poll's credential table.
    it('holds the settle long-poll under a session cookie', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const waits: { id: string; timeoutMs: number }[] = [];
        const server = await build(githubAuth(), store, [], waits);
        const cookie = await signedIn(store, caller);

        const response = await server.inject({
            method: 'GET',
            url: `/api/jobs/${JOB_ID}?waitFor=terminal&timeout=1`,
            headers: { cookie },
        });

        expect(response.statusCode).toBe(HTTP_NOT_FOUND);
        expect(waits).toEqual([{ id: JOB_ID, timeoutMs: 1_000 }]);
    });

    it('queues a job with its user as the author', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const authors: string[] = [];
        const server = await build(githubAuth(), store, authors);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs',
            payload: { repo: 'Bellows-AI/bellows.ai', command: 'echo hi' },
            headers: bearer(token),
        });

        expect(response.statusCode).toBe(HTTP_CREATED);
        expect(authors).toEqual([caller.user.id]);
    });

    it('is refused once revoked', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const server = await build(githubAuth(), store);
        const [row] = store.accessTokens();
        await store.revokePersonalToken(ORG, caller.user.id, row!.id);

        const response = await server.inject({ method: 'GET', url: '/api/jobs', headers: bearer(token) });

        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('is refused when minted for another organization', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken('some-other-org', 'personal', { userId: caller.user.id });
        const server = await build(githubAuth(), store);

        const response = await server.inject({ method: 'GET', url: '/api/jobs', headers: bearer(token) });

        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('dies with the membership', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const server = await build(githubAuth(), store);
        expect((await server.inject({ method: 'GET', url: '/api/jobs', headers: bearer(token) })).statusCode).toBe(
            HTTP_OK
        );

        // Nothing in production deletes a membership except the sign-in propagation — this
        // stands in for GitHub no longer reporting the installation.
        store.removeMembership(ORG, caller.user.id);

        const response = await server.inject({ method: 'GET', url: '/api/jobs', headers: bearer(token) });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });
});

describe('personal access tokens: credential precedence and lifecycle', () => {
    it('wins over a cookie when both arrive', async () => {
        const store = memoryAuthStore();
        const alice = store.seedMember(ORG, 'alice');
        const bob = store.seedMember(ORG, 'bob');
        const cookie = await signedIn(store, alice);
        const token = store.seedAccessToken(ORG, 'personal', { userId: bob.user.id });
        const authors: string[] = [];
        const server = await build(githubAuth(), store, authors);

        // A CLI never sends a cookie and a browser never sends a bearer, so both at once means a
        // proxy is rewriting — the credential that names itself wins.
        const both = await server.inject({
            method: 'POST',
            url: '/api/jobs',
            payload: { repo: 'Bellows-AI/bellows.ai', command: 'echo hi' },
            headers: { cookie, ...bearer(token) },
        });
        const forgedCookie = await server.inject({
            method: 'GET',
            url: '/api/jobs',
            headers: { cookie: 'factory_session=made-up.signature', ...bearer(token) },
        });

        expect(both.statusCode).toBe(HTTP_CREATED);
        expect(authors).toEqual([bob.user.id]);
        expect(forgedCookie.statusCode).toBe(HTTP_OK);
        expect(alice.user.id).not.toBe(bob.user.id);
    });

    it('is shown once, stored only as a hash, and never listed', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const server = await build(githubAuth(), store);

        const created = await server.inject({
            method: 'POST',
            url: '/api/tokens',
            payload: { label: 'my laptop' },
            headers: { cookie: await signedIn(store, caller) },
        });
        expect(created.statusCode).toBe(HTTP_CREATED);
        const { id, token } = created.json() as { id: string; token: string };
        expect(token.startsWith(FAT)).toBe(true);

        // At rest the row holds the sha-256, never the token — it is a bearer credential.
        const [row] = store.accessTokens();
        expect(row!.hashHex).toBe(createHash('sha256').update(token).digest('hex'));
        expect(row!.hashHex).not.toContain(token);
        expect(row!.kind).toBe('personal');
        expect(id).toBe(row!.id);

        const listed = await server.inject({
            method: 'GET',
            url: '/api/tokens',
            headers: { cookie: await signedIn(store, caller) },
        });
        expect(listed.statusCode).toBe(HTTP_OK);
        const body = JSON.stringify(listed.json());
        expect(body).not.toContain(token);
        expect(body).not.toContain('tokenHash');
        expect(body).toContain('my laptop');

        const revoked = await server.inject({
            method: 'POST',
            url: `/api/tokens/${id}/revoke`,
            headers: { cookie: await signedIn(store, caller) },
        });
        expect(revoked.statusCode).toBe(HTTP_OK);
        expect((await server.inject({ method: 'GET', url: '/api/jobs', headers: bearer(token) })).statusCode).toBe(
            HTTP_UNAUTHORIZED
        );
    });
});

describe('personal access tokens: label and ownership validation', () => {
    it('refuses a label that is empty or over the ceiling', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const cookie = await signedIn(store, caller);
        const server = await build(githubAuth(), store);

        const OVER_LABEL_LIMIT = 129;
        for (const label of ['', '   ', 'x'.repeat(OVER_LABEL_LIMIT)]) {
            const response = await server.inject({
                method: 'POST',
                url: '/api/tokens',
                payload: { label },
                headers: { cookie },
            });
            expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
            expect(response.json().code).toBe('BAD_LABEL');
        }
    });

    it('lets a member revoke only their own tokens', async () => {
        const store = memoryAuthStore();
        const alice = store.seedMember(ORG, 'alice');
        const bob = store.seedMember(ORG, 'bob');
        store.seedAccessToken(ORG, 'personal', { userId: alice.user.id });
        const [row] = store.accessTokens();
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'POST',
            url: `/api/tokens/${row!.id}/revoke`,
            headers: { cookie: await signedIn(store, bob) },
        });

        expect(response.statusCode).toBe(HTTP_NOT_FOUND);
    });
});

describe('organization access tokens: allowlist and reads', () => {
    it('reaches exactly the allowlisted routes', async () => {
        const store = memoryAuthStore();
        const token = store.seedAccessToken(ORG, 'org');
        const server = await build(githubAuth(), store);

        // One case per ORG_TOKEN_ROUTES entry — the allowlist is the org token's entire authority,
        // and an entry that stops matching (a renamed route, a typo) must fail here, not silently
        // start refusing a legitimate read or admitting one that was never meant.
        const allowed: [InjectMethod, string, number][] = [
            // The cold cache answers 202 — a fetch-pending poll, not an auth refusal.
            ['GET', '/api/stats?range=all', HTTP_ACCEPTED],
            ['GET', '/api/repos', HTTP_OK],
            ['GET', '/api/jobs', HTTP_OK],
            // The stub board holds no such job, so the read itself 404s — the point is the wall.
            ['GET', `/api/jobs/${JOB_ID}`, HTTP_NOT_FOUND],
            ['GET', `/api/jobs/${JOB_ID}/thread`, HTTP_OK],
            // The run-activity read rides the same boundary as the thread's.
            ['GET', `/api/jobs/${JOB_ID}/activity`, HTTP_NOT_FOUND],
        ];
        for (const [method, url, expected] of allowed) {
            const response = await server.inject({ method, url, headers: bearer(token) });
            expect(response.statusCode, `${method} ${url}`).toBe(expected);
        }

        // Off the list — a person route, a management route, the member roster (person data the
        // role routes gate on a human's role, issue 410), and the retired cache poke — is 403,
        // before the route runs (or, for /api/refresh, before there is a route to run at all).
        const refused: [InjectMethod, string][] = [
            ['POST', '/api/jobs'],
            ['GET', '/api/tokens'],
            ['GET', '/api/org/members'],
            ['POST', '/api/refresh'],
        ];
        for (const [method, url] of refused) {
            const response = await server.inject({ method, url, headers: bearer(token) });
            expect(response.statusCode, `${method} ${url}`).toBe(HTTP_FORBIDDEN);
        }
    });

    it('reads the board', async () => {
        const store = memoryAuthStore();
        const token = store.seedAccessToken(ORG, 'org');
        const server = await build(githubAuth(), store);

        // /api/stats answers 202 while the first telemetry fetch is still in flight — that is the
        // cache's cold start, not an auth refusal, so both answers mean "past the wall".
        const stats = await server.inject({ method: 'GET', url: '/api/stats?range=all', headers: bearer(token) });
        expect([HTTP_OK, HTTP_ACCEPTED]).toContain(stats.statusCode);
        const jobs = await server.inject({ method: 'GET', url: '/api/jobs', headers: bearer(token) });
        expect(jobs.statusCode).toBe(HTTP_OK);
    });

    it('cannot queue a job — the author of a job is a person, always', async () => {
        const store = memoryAuthStore();
        const token = store.seedAccessToken(ORG, 'org');
        const authors: string[] = [];
        const server = await build(githubAuth(), store, authors);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs',
            payload: { repo: 'Bellows-AI/bellows.ai', command: 'echo hi' },
            headers: bearer(token),
        });

        // 403, not 401: the token did authenticate — the org is known — but this route needs a person.
        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
        expect(response.json().code).toBe('FORBIDDEN');
        expect(authors).toEqual([]);
    });

    it('cannot reach the token management routes', async () => {
        const store = memoryAuthStore();
        const token = store.seedAccessToken(ORG, 'org');
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'POST',
            url: '/api/tokens',
            payload: { label: 'from an org token' },
            headers: bearer(token),
        });

        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
    });
});

describe('organization access tokens: lifecycle and validation', () => {
    it('is refused once revoked', async () => {
        const store = memoryAuthStore();
        const token = store.seedAccessToken(ORG, 'org');
        const server = await build(githubAuth(), store);
        const [row] = store.accessTokens();
        await store.revokeOrgToken(ORG, row!.id, 'test-admin');

        const response = await server.inject({ method: 'GET', url: '/api/jobs', headers: bearer(token) });

        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('is minted, listed and revoked by an admin; a member is refused all three', async () => {
        // An org token reads the whole organization's board, so it is the org's to hand out: only an admin.
        const store = memoryAuthStore();
        const member = store.seedMember(ORG, 'member');
        const admin = store.seedMember(ORG, 'admin-cat', 'admin');
        const memberCookie = await signedIn(store, member);
        const adminCookie = await signedIn(store, admin);
        const server = await build(githubAuth(), store);

        const refused = await server.inject({
            method: 'POST',
            url: '/api/tokens/org',
            payload: { label: 'ci' },
            headers: { cookie: memberCookie },
        });
        expect(refused.statusCode).toBe(HTTP_FORBIDDEN);
        const mint = await server.inject({
            method: 'POST',
            url: '/api/tokens/org',
            payload: { label: 'ci' },
            headers: { cookie: adminCookie },
        });
        expect(mint.statusCode).toBe(HTTP_CREATED);
        expect((mint.json() as { token: string }).token.startsWith(OAT)).toBe(true);

        expect(
            (await server.inject({ method: 'GET', url: '/api/tokens/org', headers: { cookie: memberCookie } }))
                .statusCode
        ).toBe(HTTP_FORBIDDEN);
        const list = await server.inject({
            method: 'GET',
            url: '/api/tokens/org',
            headers: { cookie: adminCookie },
        });
        expect(list.statusCode).toBe(HTTP_OK);
        expect(list.json()).toMatchObject({ tokens: [{ label: 'ci' }] });

        // Still a real revoke: an admin-revoked org token dies like any other; a member's attempt changes nothing.
        const mintedId = (list.json() as { tokens: { id: string }[] }).tokens[0]!.id;
        const memberRevoke = await server.inject({
            method: 'POST',
            url: `/api/tokens/org/${mintedId}/revoke`,
            headers: { cookie: memberCookie },
        });
        expect(memberRevoke.statusCode).toBe(HTTP_FORBIDDEN);
        const revoke = await server.inject({
            method: 'POST',
            url: `/api/tokens/org/${mintedId}/revoke`,
            headers: { cookie: adminCookie },
        });
        expect(revoke.statusCode).toBe(HTTP_OK);
        expect(revoke.json()).toMatchObject({ revoked: true });
    });

    it('validates the revoke id as a uuid', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const cookie = await signedIn(store, caller);
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'POST',
            url: '/api/tokens/not-a-uuid/revoke',
            headers: { cookie },
        });

        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe('BAD_ID');
    });

    it('rejects an unknown or wrong-prefix bearer without falling through to a session', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const cookie = await signedIn(store, caller);
        const server = await build(githubAuth(), store);

        const unknown = await server.inject({
            method: 'GET',
            url: '/api/jobs',
            headers: bearer(`${FAT}not-a-real-token`),
        });
        expect(unknown.statusCode).toBe(HTTP_UNAUTHORIZED);

        // An fwt_ bearer names a worker credential; on a person route it must not silently become
        // the cookie-holder's session.
        const workerPrefix = await server.inject({
            method: 'GET',
            url: '/api/jobs',
            headers: { cookie, ...bearer('fwt_something-else') },
        });
        expect(workerPrefix.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    // A database that cannot be reached is the board being unavailable, not a server bug: the CLI
    // retries a 503 and refuses a 500, so a DNS blip mid-`batch wait` must not end the wait.
    it('answers 503 UNAVAILABLE when the credential lookup cannot reach the database', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const personal = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const org = store.seedAccessToken(ORG, 'org');
        const outage = async (): Promise<never> => {
            throw storeOutage('getaddrinfo EAI_AGAIN factory-state-postgres');
        };
        store.findPersonalToken = outage;
        store.findOrgToken = outage;
        const server = await build(githubAuth(), store);

        for (const token of [personal, org]) {
            const response = await server.inject({ method: 'GET', url: '/api/jobs', headers: bearer(token) });
            expect(response.statusCode).toBe(HTTP_UNAVAILABLE);
            expect(response.json().code).toBe('UNAVAILABLE');
        }
    });
});

describe('GET /api/auth/me under a bearer (the CLI identity read)', () => {
    it('answers who a personal token acts as, never echoing the token', async () => {
        const store = memoryAuthStore();
        const caller = store.seedMember(ORG, 'octocat');
        const token = store.seedAccessToken(ORG, 'personal', { userId: caller.user.id });
        const server = await build(githubAuth(), store);

        const response = await server.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) });

        expect(response.statusCode).toBe(HTTP_OK);
        const body = response.json() as {
            authenticated: boolean;
            user: { login: string };
            organization: { id: string };
        };
        expect(body.authenticated).toBe(true);
        expect(body.user.login).toBe('octocat');
        expect(body.organization.id).toBe(ORG);
        expect(response.body).not.toContain(token);
    });

    it('refuses an unknown or malformed personal token with 401, never authenticated:false', async () => {
        const store = memoryAuthStore();
        store.seedMember(ORG, 'octocat');
        const server = await build(githubAuth(), store);

        for (const token of [`${FAT}never-minted`, 'not-a-token']) {
            const response = await server.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) });
            expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
        }
    });

    it('refuses an org token with 403, since it names no person', async () => {
        const store = memoryAuthStore();
        const token = store.seedAccessToken(ORG, 'org');
        const server = await build(githubAuth(), store);

        const response = await server.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) });

        expect(response.statusCode).toBe(HTTP_FORBIDDEN);
    });

    it('lets the bearer win over a cookie', async () => {
        const store = memoryAuthStore();
        const alice = store.seedMember(ORG, 'alice');
        const bob = store.seedMember(ORG, 'bob');
        const token = store.seedAccessToken(ORG, 'personal', { userId: bob.user.id });
        const server = await build(githubAuth(), store);

        const response = await server.inject({
            method: 'GET',
            url: '/api/auth/me',
            headers: { cookie: await signedIn(store, alice), ...bearer(token) },
        });

        expect((response.json() as { user: { login: string } }).user.login).toBe('bob');
    });
});

describe('AUTH_MODE=none', () => {
    it('ignores access-token bearers, like every credential in that mode', async () => {
        const store = memoryAuthStore();
        store.seedLocalUser('default');
        const server = await build({ mode: 'none' }, store);

        const response = await server.inject({
            method: 'POST',
            url: '/api/jobs',
            payload: { repo: 'Bellows-AI/bellows.ai', command: 'echo hi' },
            headers: bearer(`${FAT}meaningless-here`),
        });

        expect(response.statusCode).toBe(HTTP_CREATED);
    });

    it('ignores a bearer on /me and answers the stand-in caller', async () => {
        const store = memoryAuthStore();
        store.seedLocalUser('default');
        const server = await build({ mode: 'none' }, store);

        const response = await server.inject({
            method: 'GET',
            url: '/api/auth/me',
            headers: bearer(`${FAT}meaningless-here`),
        });

        expect(response.statusCode).toBe(HTTP_OK);
        expect((response.json() as { authenticated: boolean }).authenticated).toBe(true);
    });
});
