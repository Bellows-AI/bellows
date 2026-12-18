import { describe, expect, it } from 'vitest';
import { buildEnvApp } from './harness-settings.js';
import { EnvSecretError } from '../src/db/env-secrets.js';
import { staticRepoSource, type RepoSource } from '../src/github/repo-source.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { memoryEnvVarStore, type MemoryEnvVarStore } from './helpers-env-var-store.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry } from './helpers-registry.js';
import { HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_OK, HTTP_SERVICE_UNAVAILABLE, trackApps } from './helpers-http.js';

/**
 * Offline: the routes against the in-memory double, the way routes.workspace.test.ts runs. The SQL
 * behind the store — the keep-a-null-secret rule, the stacking itself — is covered by
 * server/test-db/env-var-store.test.ts, which needs a container.
 */

const REPOS = [
    { owner: 'acme', name: 'web' },
    { owner: 'acme', name: 'api' },
];

const track = trackApps();

async function boot(options: { envVars?: MemoryEnvVarStore } = {}) {
    const auth = memoryAuthStore();
    // The org and repository scopes reach every member's runs, so only an admin writes them; the
    // workspace scope rows are the caller's own — the tests below pin that per route.
    const admin = auth.seedMember('test-org', 'admin-cat', 'admin');
    const member = auth.seedMember('test-org', 'octocat');
    const envVars = options.envVars ?? memoryEnvVarStore();
    const config = testConfig({ auth: githubAuth() });
    const app = await buildEnvApp({
        config,
        orgs: staticRegistry({ config, repos: staticRepoSource(REPOS), envVars }),
        auth,
    });
    track(app);
    return {
        app,
        admin,
        member,
        adminCookie: await signedIn(auth, admin),
        memberCookie: await signedIn(auth, member),
        envVars,
    };
}

describe('GET /api/env', () => {
    it('answers the three scopes, with every secret value nulled', async () => {
        const { app, admin, adminCookie, envVars } = await boot();
        await envVars.replaceOrg('env-admin', [{ name: 'CORE_SECRET', value: 's3cr3t', isSecret: true }]);
        await envVars.replaceWorkspace(admin.user.id, [{ name: 'MINE', value: 'visible', isSecret: false }]);
        await envVars.replaceRepo('env-admin', 'acme', 'web', [{ name: 'REPO_SECRET', value: 'r', isSecret: true }]);

        const response = await app.inject({ method: 'GET', url: '/api/env', headers: { cookie: adminCookie } });
        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toEqual({
            org: [{ name: 'CORE_SECRET', value: null, isSecret: true, updatedAt: expect.any(String) }],
            workspace: [{ name: 'MINE', value: 'visible', isSecret: false, updatedAt: expect.any(String) }],
            repos: [
                {
                    owner: 'acme',
                    name: 'web',
                    vars: [{ name: 'REPO_SECRET', value: null, isSecret: true, updatedAt: expect.any(String) }],
                },
            ],
        });
    });

    it('answers empty scopes, still 200, when nothing is configured', async () => {
        const { app, adminCookie } = await boot();
        const response = await app.inject({ method: 'GET', url: '/api/env', headers: { cookie: adminCookie } });
        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.json()).toEqual({ org: [], workspace: [], repos: [] });
    });
});

describe('PUT /api/env/workspace', () => {
    it('replaces the whole list, so replaying the body changes nothing', async () => {
        const { app, member, memberCookie } = await boot();
        const payload = { vars: [{ name: 'FIRST', value: '1', isSecret: false }] };
        expect(
            (await app.inject({ method: 'PUT', url: '/api/env/workspace', headers: { cookie: memberCookie }, payload }))
                .statusCode
        ).toBe(HTTP_OK);
        await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: { vars: [{ name: 'SECOND', value: '2', isSecret: false }] },
        });

        const rows = await app
            .inject({ method: 'GET', url: '/api/env', headers: { cookie: memberCookie } })
            .then((r) => r.json().workspace);
        expect(rows.map((row: { name: string }) => row.name)).toEqual(['SECOND']);
        expect(member.user.id).toBeTruthy();
    });

    it('keeps a secret whose value comes back null, and deletes an omitted one', async () => {
        const { app, memberCookie } = await boot();
        await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: {
                vars: [
                    { name: 'SECRET_A', value: 'a', isSecret: true },
                    { name: 'SECRET_B', value: 'b', isSecret: true },
                ],
            },
        });
        // SECRET_B omitted — gone. SECRET_A echoed with a null value — kept verbatim.
        await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: { vars: [{ name: 'SECRET_A', value: null, isSecret: true }] },
        });

        const rows = await app
            .inject({ method: 'GET', url: '/api/env', headers: { cookie: memberCookie } })
            .then((r) => r.json().workspace);
        expect(rows.map((row: { name: string }) => row.name)).toEqual(['SECRET_A']);
    });
});

describe('PUT /api/env/org and /api/env/repo', () => {
    it.each([
        ['org', '/api/env/org', {}],
        ['repository', '/api/env/repo', { repo: { owner: 'acme', name: 'web' } }],
    ] as const)(
        'refuses a member for the %s scope and accepts an admin: it reaches every member’s runs',
        async (_s, url, extra) => {
            const { app, memberCookie, adminCookie, envVars } = await boot();
            const payload = { ...extra, vars: [{ name: 'CORE', value: '1', isSecret: false }] };
            const memberPut = await app.inject({ method: 'PUT', url, headers: { cookie: memberCookie }, payload });
            expect(memberPut.statusCode).toBe(HTTP_FORBIDDEN);
            expect(memberPut.json().code).toBe('FORBIDDEN');
            expect([...(await envVars.listOrg()), ...(await envVars.listRepos())]).toEqual([]);
            const adminPut = await app.inject({ method: 'PUT', url, headers: { cookie: adminCookie }, payload });
            expect(adminPut.statusCode).toBe(HTTP_OK);
        }
    );

    it('refuses a repository outside the installation', async () => {
        const { app, adminCookie } = await boot();
        const response = await app.inject({
            method: 'PUT',
            url: '/api/env/repo',
            headers: { cookie: adminCookie },
            payload: { repo: { owner: 'acme', name: 'not-installed' }, vars: [] },
        });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe('UNKNOWN_REPO');
    });

    it('answers 503 when the installation cannot be asked', async () => {
        // The static repo source never fails, so this case boots its own app with a
        // source that reports the empty-list-with-an-error state — the same bargain the repos
        // route makes: refused, never waved through.
        const auth = memoryAuthStore();
        const admin = auth.seedMember('test-org', 'admin-cat', 'admin');
        const unreachable: RepoSource = {
            snapshot: () => [],
            snapshotNames: () => [],
            list: async () => [],
            detail: async () => ({ repos: [], installation: null, error: 'github is down' }),
            lastError: () => 'github is down',
            fetchedAt: () => null,
            invalidate: () => {},
        };
        const config = testConfig({ auth: githubAuth() });
        const instance = await buildEnvApp({
            config,
            orgs: staticRegistry({ config, repos: unreachable, envVars: memoryEnvVarStore() }),
            auth,
        });
        track(instance);

        const response = await instance.inject({
            method: 'PUT',
            url: '/api/env/repo',
            headers: { cookie: await signedIn(auth, admin) },
            payload: { repo: { owner: 'acme', name: 'web' }, vars: [] },
        });
        expect(response.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
        expect(response.json().code).toBe('UNAVAILABLE');
    });
});

describe('env var validation', () => {
    const OVERSIZED_ENV_NAME_LENGTH = 256;

    it.each([
        ['a bad name', { vars: [{ name: 'not a name', value: '1', isSecret: false }] }, 'BAD_ENV_NAME'],
        ['a reserved name', { vars: [{ name: 'WORKDIR', value: '/etc', isSecret: false }] }, 'RESERVED_ENV_NAME'],
        [
            'a model credential name',
            { vars: [{ name: 'ANTHROPIC_API_KEY', value: 'k', isSecret: true }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'a model endpoint name',
            { vars: [{ name: 'ANTHROPIC_BASE_URL', value: 'https://proxy.example', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the gate credential the driver mints per run',
            { vars: [{ name: 'BELLOWS_GATE_TOKEN', value: 'spoof', isSecret: true }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the gate endpoint the driver advertises per run',
            { vars: [{ name: 'BELLOWS_GATE_URL', value: 'http://attacker', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the agent’s run-control token the supervisor relays under',
            { vars: [{ name: 'SUPERVISOR_AGENT_TOKEN', value: 'spoof', isSecret: true }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the transcript exporter’s token the driver mints per run',
            { vars: [{ name: 'SUPERVISOR_EXPORT_TOKEN', value: 'spoof', isSecret: true }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the gateway token the supervisor relays to the agent’s helpers',
            { vars: [{ name: 'SUPERVISOR_GATEWAY_TOKEN', value: 'spoof', isSecret: true }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the gateway address the supervisor relays to the agent’s helpers',
            { vars: [{ name: 'SUPERVISOR_GATEWAY_URL', value: 'http://attacker', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the credential-helper code the driver passes the fetch',
            { vars: [{ name: 'CRED_HELPER', value: '!evil', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the sync restore-mode switch',
            { vars: [{ name: 'RESTORE', value: '1', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the startup sync lock’s wait bound',
            { vars: [{ name: 'SYNC_LOCK_WAIT_MS', value: '1', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the startup sync lock’s stale bound',
            { vars: [{ name: 'SYNC_LOCK_STALE_MS', value: '1', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the stats url the branch reporter posts to',
            { vars: [{ name: 'FACTORY_STATS_URL', value: 'http://attacker', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the attempt pair the branch reporter authenticates with',
            { vars: [{ name: 'RUNNER_JOB_ID', value: 'spoof', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the lease half of that pair',
            { vars: [{ name: 'RUNNER_LEASE_TOKEN', value: 'spoof', isSecret: true }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the session id the branch reporter claims',
            { vars: [{ name: 'BELLOWS_SESSION_ID', value: 'spoof', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the name the board synthesizes from the author’s executor row',
            { vars: [{ name: 'OPENCODE_CONFIG_CONTENT', value: '{"model":"x"}', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the transcript store path the driver composes',
            { vars: [{ name: 'FACTORY_TRANSCRIPT_DIR', value: '/etc', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'the turn context the driver passes to the claude hook',
            { vars: [{ name: 'FACTORY_TURN_CONTEXT', value: 'spoof', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'a loader variable the root-started runner launcher would honour',
            { vars: [{ name: 'LD_PRELOAD', value: '/w/evil.so', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'any LD_ name, not only the ones listed',
            { vars: [{ name: 'LD_AUDIT', value: '/w/evil.so', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        [
            'a glibc tunable',
            { vars: [{ name: 'GLIBC_TUNABLES', value: 'glibc.malloc.check=3', isSecret: false }] },
            'RESERVED_ENV_NAME',
        ],
        ['a null value on a non-secret', { vars: [{ name: 'PLAIN', value: null, isSecret: false }] }, 'BAD_VALUE'],
        [
            'a value with a newline',
            { vars: [{ name: 'MULTI', value: 'line1\nline2', isSecret: false }] },
            'BAD_ENV_VALUE',
        ],
        [
            'an oversized name',
            { vars: [{ name: 'X'.repeat(OVERSIZED_ENV_NAME_LENGTH), value: '1', isSecret: false }] },
            'BAD_ENV_NAME',
        ],
        [
            'a duplicated name',
            {
                vars: [
                    { name: 'DUP', value: '1', isSecret: false },
                    { name: 'DUP', value: '2', isSecret: false },
                ],
            },
            'ENV_NAME_CONFLICT',
        ],
    ])('refuses %s with 400', async (_label, payload, code) => {
        const { app, memberCookie } = await boot();
        const response = await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload,
        });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe(code);
    });

    it.each([
        ['org', '/api/env/org', {}],
        ['workspace', '/api/env/workspace', {}],
        ['repo', '/api/env/repo', { repo: { owner: 'acme', name: 'web' } }],
    ] as const)(
        'refuses GITHUB_TOKEN and GH_TOKEN in the %s scope: GitHub is the App’s alone',
        async (_scope, url, extra) => {
            const { app, adminCookie } = await boot();
            for (const name of ['GITHUB_TOKEN', 'GH_TOKEN']) {
                const response = await app.inject({
                    method: 'PUT',
                    url,
                    headers: { cookie: adminCookie },
                    payload: { ...extra, vars: [{ name, value: 'ghp_member_token', isSecret: true }] },
                });
                expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
                expect(response.json().code).toBe('RESERVED_ENV_NAME');
            }
        }
    );

    it.each([
        ['org', '/api/env/org', {}],
        ['workspace', '/api/env/workspace', {}],
        ['repo', '/api/env/repo', { repo: { owner: 'acme', name: 'web' } }],
    ] as const)(
        'accepts ATLASSIAN_API_TOKEN in the %s scope: Jira is a managed connection, the name is not reserved',
        async (_scope, url, extra) => {
            const { app, adminCookie } = await boot();
            const response = await app.inject({
                method: 'PUT',
                url,
                headers: { cookie: adminCookie },
                payload: { ...extra, vars: [{ name: 'ATLASSIAN_API_TOKEN', value: 'member-value', isSecret: true }] },
            });
            expect(response.statusCode).toBe(HTTP_OK);
        }
    );

    it('refuses a list past the ceiling', async () => {
        const { app, memberCookie } = await boot();
        const vars = Array.from({ length: 101 }, (_, i) => ({ name: `V_${i}`, value: '1', isSecret: false }));
        const response = await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: { vars },
        });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe('TOO_MANY_ENV_VARS');
    });

    it('refuses a body that is not a vars array', async () => {
        const { app, memberCookie } = await boot();
        const response = await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: { vars: 'nope' },
        });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe('BAD_BODY');
    });
});

describe('a broken store', () => {
    it('answers 503 through guard, leaking nothing', async () => {
        const broken = memoryEnvVarStore();
        broken.broken = true;
        const { app, memberCookie } = await boot({ envVars: broken });
        const response = await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: { vars: [{ name: 'X', value: '1', isSecret: false }] },
        });
        expect(response.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
    });
});

describe('a secret larger than the store accepts', () => {
    // 16 385 two-byte characters: under the character limit, over MAX_SECRET_BYTES.
    const wide = 'é'.repeat(16_385);

    it('is refused as BAD_ENV_VALUE, measured in bytes', async () => {
        const { app, memberCookie } = await boot();
        const response = await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: { vars: [{ name: 'WIDE', value: wide, isSecret: true }] },
        });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe('BAD_ENV_VALUE');
        expect(response.body).not.toContain(wide);
    });

    it('is accepted as a non-secret', async () => {
        const { app, memberCookie } = await boot();
        const response = await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: { vars: [{ name: 'WIDE', value: wide, isSecret: false }] },
        });
        expect(response.statusCode).toBe(HTTP_OK);
    });

    it('answers 503 without the value when the secret store fails the write', async () => {
        const failing = memoryEnvVarStore();
        failing.replaceWorkspace = async () => {
            throw new EnvSecretError('TOKEN', 'unavailable', 'provider-unavailable');
        };
        const { app, memberCookie } = await boot({ envVars: failing });
        const response = await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: { vars: [{ name: 'TOKEN', value: 'hunter2-value', isSecret: true }] },
        });
        expect(response.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
        expect(response.body).not.toContain('hunter2-value');
    });
});

describe('a whole-list save beside a legacy model row', () => {
    const REPO = { owner: 'acme', name: 'web' };
    const SCOPES = [
        ['org', '/api/env/org', {}, 'adminCookie'],
        ['workspace', '/api/env/workspace', {}, 'memberCookie'],
        ['repo', '/api/env/repo', { repo: REPO }, 'adminCookie'],
    ] as const;
    const seed = async (
        ctx: Awaited<ReturnType<typeof boot>>,
        scope: string,
        vars: { name: string; value: string; isSecret: boolean }[]
    ) => {
        if (scope === 'org') await ctx.envVars.replaceOrg('seed', vars);
        else if (scope === 'workspace') await ctx.envVars.replaceWorkspace(ctx.member.user.id, vars);
        else await ctx.envVars.replaceRepo('seed', REPO.owner, REPO.name, vars);
    };
    const legacy = { name: 'ANTHROPIC_API_KEY', value: 'old-secret', isSecret: true };
    const edited = { name: 'MY_OWN', value: '2', isSecret: false };

    it.each(SCOPES)(
        'keeps an untouched legacy row and saves an edited sibling at the %s scope',
        async (scope, url, extra, who) => {
            const ctx = await boot();
            await seed(ctx, scope, [legacy, { name: 'MY_OWN', value: '1', isSecret: false }]);
            const response = await ctx.app.inject({
                method: 'PUT',
                url,
                headers: { cookie: ctx[who] },
                payload: { ...extra, vars: [{ ...legacy, value: null }, edited] },
            });
            expect(response.statusCode).toBe(HTTP_OK);
            const rows = ctx.envVars.rows();
            expect(rows.map((r) => [r.name, r.value])).toEqual(
                expect.arrayContaining([
                    ['ANTHROPIC_API_KEY', 'old-secret'],
                    ['MY_OWN', '2'],
                ])
            );
            expect(rows).toHaveLength(2);
        }
    );

    it('keeps an unchanged plain legacy row (a base URL) and refuses a changed one', async () => {
        const ctx = await boot();
        const url = { name: 'ANTHROPIC_BASE_URL', value: 'https://proxy.example', isSecret: false };
        await seed(ctx, 'workspace', [url]);
        const put = (vars: unknown[]) =>
            ctx.app.inject({
                method: 'PUT',
                url: '/api/env/workspace',
                headers: { cookie: ctx.memberCookie },
                payload: { vars },
            });
        expect((await put([url, edited])).statusCode).toBe(HTTP_OK);
        expect(ctx.envVars.rows().map((r) => r.name)).toContain('ANTHROPIC_BASE_URL');
        const changed = await put([{ ...url, value: 'https://other.example' }, edited]);
        expect(changed.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(changed.json().code).toBe('RESERVED_ENV_NAME');
    });

    it.each(SCOPES)('refuses a new value for a model name at the %s scope', async (scope, url, extra, who) => {
        const ctx = await boot();
        await seed(ctx, scope, [legacy]);
        const response = await ctx.app.inject({
            method: 'PUT',
            url,
            headers: { cookie: ctx[who] },
            payload: { ...extra, vars: [{ ...legacy, value: 'new-secret' }, edited] },
        });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe('RESERVED_ENV_NAME');
        expect(response.body).not.toContain('new-secret');
        expect(ctx.envVars.rows().map((r) => r.value)).toEqual(['old-secret']);
    });

    it.each(SCOPES)(
        'refuses a kept model name the scope does not store at the %s scope',
        async (_scope, url, extra, who) => {
            const ctx = await boot();
            const response = await ctx.app.inject({
                method: 'PUT',
                url,
                headers: { cookie: ctx[who] },
                payload: { ...extra, vars: [{ ...legacy, value: null }] },
            });
            expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
            expect(response.json().code).toBe('RESERVED_ENV_NAME');
            expect(ctx.envVars.rows()).toEqual([]);
        }
    );

    it('answers 503 and stores nothing when the stored names cannot be read', async () => {
        const ctx = await boot();
        ctx.envVars.broken = true;
        const response = await ctx.app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: ctx.memberCookie },
            payload: { vars: [edited] },
        });
        expect(response.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
    });
});

describe('PUT and DELETE /api/env/{scope}/vars/:name', () => {
    const putOne = (app: Awaited<ReturnType<typeof boot>>['app'], cookie: string, url: string, payload: unknown) =>
        app.inject({ method: 'PUT', url, headers: { cookie }, payload: payload as Record<string, unknown> });

    it('writes one name and leaves every other secret and variable in the scope as stored', async () => {
        const { app, member, memberCookie, envVars } = await boot();
        await envVars.replaceWorkspace(member.user.id, [
            { name: 'KEEP_SECRET', value: 'kept-secret', isSecret: true },
            { name: 'KEEP_PLAIN', value: 'kept-plain', isSecret: false },
            { name: 'FOO', value: 'old', isSecret: false },
        ]);

        const response = await putOne(app, memberCookie, '/api/env/workspace/vars/FOO', {
            value: 'new-secret',
            secret: true,
        });

        expect(response.statusCode).toBe(HTTP_OK);
        expect(response.body).not.toContain('new-secret');
        expect(response.json().vars.map((v: { name: string }) => v.name)).toEqual(['FOO', 'KEEP_PLAIN', 'KEEP_SECRET']);
        expect(await envVars.resolveFor({ userId: member.user.id, repo: null })).toEqual({
            FOO: 'new-secret',
            KEEP_PLAIN: 'kept-plain',
            KEEP_SECRET: 'kept-secret',
        });
        expect(envVars.rows().find((r) => r.name === 'FOO')?.isSecret).toBe(true);
    });

    it('refuses a model credential written by name', async () => {
        const { app, memberCookie, envVars } = await boot();
        const response = await putOne(app, memberCookie, '/api/env/workspace/vars/OPENAI_API_KEY', {
            value: 'k',
            secret: true,
        });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe('RESERVED_ENV_NAME');
        expect(envVars.rows()).toEqual([]);
    });

    it('drops a legacy model credential row on a whole-list save that omits it', async () => {
        const { app, member, memberCookie, envVars } = await boot();
        await envVars.replaceWorkspace(member.user.id, [{ name: 'ANTHROPIC_API_KEY', value: 'old', isSecret: true }]);
        const kept = await app.inject({
            method: 'PUT',
            url: '/api/env/workspace',
            headers: { cookie: memberCookie },
            payload: { vars: [{ name: 'MY_OWN', value: '1', isSecret: false }] },
        });
        expect(kept.statusCode).toBe(HTTP_OK);
        expect(envVars.rows().map((r) => r.name)).toEqual(['MY_OWN']);
    });

    it('DELETE removes one name and keeps the rest', async () => {
        const { app, member, memberCookie, envVars } = await boot();
        await envVars.replaceWorkspace(member.user.id, [
            { name: 'GONE', value: 'g', isSecret: true },
            { name: 'STAYS', value: 's', isSecret: true },
        ]);

        const response = await app.inject({
            method: 'DELETE',
            url: '/api/env/workspace/vars/GONE',
            headers: { cookie: memberCookie },
        });

        expect(response.statusCode).toBe(HTTP_OK);
        expect(await envVars.resolveFor({ userId: member.user.id, repo: null })).toEqual({ STAYS: 's' });
    });

    it('refuses the 101st name: the cap is on the list the scope would hold', async () => {
        const { app, member, memberCookie, envVars } = await boot();
        const hundred = Array.from({ length: 100 }, (_, i) => ({ name: `V_${i}`, value: '1', isSecret: false }));
        await envVars.replaceWorkspace(member.user.id, hundred);

        const refused = await putOne(app, memberCookie, '/api/env/workspace/vars/ONE_MORE', {
            value: '1',
            secret: false,
        });
        expect(refused.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(refused.json().code).toBe('TOO_MANY_ENV_VARS');
        expect(envVars.rows()).toHaveLength(100);

        const replaced = await putOne(app, memberCookie, '/api/env/workspace/vars/V_0', { value: '2', secret: false });
        expect(replaced.statusCode).toBe(HTTP_OK);
    });

    it.each([
        ['a bad name', 'not-a-name', { value: '1', secret: false }, 'BAD_ENV_NAME'],
        ['a reserved name', 'WORKDIR', { value: '/etc', secret: false }, 'RESERVED_ENV_NAME'],
        ['a newline', 'FOO', { value: 'a\nb', secret: false }, 'BAD_ENV_VALUE'],
        ['an oversized value', 'FOO', { value: 'x'.repeat(65_537), secret: false }, 'BAD_ENV_VALUE'],
        ['a secret past the store limit', 'FOO', { value: 'é'.repeat(16_385), secret: true }, 'BAD_ENV_VALUE'],
        ['a missing value', 'FOO', { secret: false }, 'BAD_BODY'],
        ['a missing secret flag', 'FOO', { value: '1' }, 'BAD_BODY'],
    ])('refuses %s like the list PUT', async (_label, name, payload, code) => {
        const { app, memberCookie, envVars } = await boot();
        const response = await putOne(app, memberCookie, `/api/env/workspace/vars/${name}`, payload);
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(response.json().code).toBe(code);
        expect(envVars.rows()).toEqual([]);
    });

    it('refuses a member on the org scope, single-name, multi-name and delete alike', async () => {
        const { app, memberCookie, adminCookie, envVars } = await boot();
        const single = await putOne(app, memberCookie, '/api/env/org/vars/X', { value: '1', secret: false });
        expect(single.statusCode).toBe(HTTP_FORBIDDEN);
        const multi = await putOne(app, memberCookie, '/api/env/org/vars', {
            entries: [{ name: 'X', value: '1', secret: false }],
        });
        expect(multi.statusCode).toBe(HTTP_FORBIDDEN);
        const removed = await app.inject({
            method: 'DELETE',
            url: '/api/env/org/vars/X',
            headers: { cookie: memberCookie },
        });
        expect(removed.statusCode).toBe(HTTP_FORBIDDEN);
        expect(envVars.rows()).toEqual([]);

        expect((await putOne(app, adminCookie, '/api/env/org/vars/X', { value: '1', secret: false })).statusCode).toBe(
            HTTP_OK
        );
        expect(await envVars.resolveFor({ userId: null, repo: null })).toEqual({ X: '1' });
    });

    it('a multi-name PUT writes several names in one call and keeps the rest', async () => {
        const { app, member, memberCookie, envVars } = await boot();
        await envVars.replaceWorkspace(member.user.id, [{ name: 'KEEP', value: 'k', isSecret: true }]);

        const response = await putOne(app, memberCookie, '/api/env/workspace/vars', {
            entries: [
                { name: 'A', value: 'a', secret: true },
                { name: 'B', value: 'b', secret: false },
            ],
        });

        expect(response.statusCode).toBe(HTTP_OK);
        expect(await envVars.resolveFor({ userId: member.user.id, repo: null })).toEqual({ A: 'a', B: 'b', KEEP: 'k' });
    });

    it('a multi-name PUT refuses a repeated name and a body that is not an entries array', async () => {
        const { app, memberCookie, envVars } = await boot();
        const repeated = await putOne(app, memberCookie, '/api/env/workspace/vars', {
            entries: [
                { name: 'A', value: '1', secret: false },
                { name: 'A', value: '2', secret: false },
            ],
        });
        expect(repeated.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(repeated.json().code).toBe('ENV_NAME_CONFLICT');
        const notArray = await putOne(app, memberCookie, '/api/env/workspace/vars', { entries: 'nope' });
        expect(notArray.statusCode).toBe(HTTP_BAD_REQUEST);
        expect(notArray.json().code).toBe('BAD_BODY');
        expect(envVars.rows()).toEqual([]);
    });

    it('answers 503 through guard when the store is unreachable', async () => {
        const broken = memoryEnvVarStore();
        broken.broken = true;
        const { app, memberCookie } = await boot({ envVars: broken });
        const response = await putOne(app, memberCookie, '/api/env/workspace/vars/X', { value: '1', secret: false });
        expect(response.statusCode).toBe(HTTP_SERVICE_UNAVAILABLE);
    });
});
