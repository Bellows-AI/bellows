import { describe, expect, it } from 'vitest';
import { noExecutorMessage, PROVIDER_CANT_RUN_MESSAGE } from '@factory-ai/core/contract';
import type { ProviderConnectionMeta } from '@factory-ai/core/contract';
import { bridgedRequestClass } from '../src/bridge-binding.js';
import { buildJobFamilyApp } from './harness-job-family.js';
import type { OrgRuntime } from '../src/orgs.js';
import type { ConnectionStore, ConnectionView } from '../src/db/connection-store.js';
import type { EnvVarStore } from '../src/db/env-var-store.js';
import type { SkillStore } from '../src/db/skill-store.js';
import type { Resolution, ResolveRefusal } from '../src/db/connection-bindings.js';
import { staticRepoSource } from '../src/github/repo-source.js';
import { memoryAuthStore } from './helpers-auth-store-credentials.js';
import { githubAuth, testConfig } from './helpers-config.js';
import { memoryEnvVarStore } from './helpers-env-var-store.js';
import { signedIn } from './helpers-identity.js';
import { staticRegistry } from './helpers-registry.js';
import { memoryUserExecutorStore } from './helpers-user-executor-store.js';
import { HTTP_BAD_REQUEST, HTTP_OK, HTTP_UNAUTHORIZED, trackApps } from './helpers-http.js';
import { bundleFromSkillMd } from '../src/skills/skill-bundle.js';
import { memorySkillStore } from './helpers-skill-store.js';

/**
 * Offline: `POST /api/jobs/preflight` answers the advisory checks the CLI used to make from four GETs.
 * Connections are judged by the store's `preview`, the create's own resolver; its SQL is covered in
 * server/test-db/connection-store.test.ts.
 */

const track = trackApps();
const CONN_A = '22222222-2222-4222-8222-222222222222';
const CONN_B = '33333333-3333-4333-8333-333333333333';

const view = (id: string, extra: Partial<ConnectionView> = {}): ConnectionView => ({
    id,
    provider: 'jira',
    credential: 'oauth_grant',
    ownership: 'personal',
    principal: 'self',
    site: 'acme.example',
    account: 'me@example.com',
    access: 'write',
    status: 'active',
    needsReconnect: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
});

const binding = (connectionId: string, source: 'explicit' | 'default'): Resolution['bindings'][number] => ({
    connectionId,
    provider: 'jira',
    credential: 'oauth_grant',
    externalAccountId: null,
    resource: 'cloud',
    grantId: null,
    authority: {},
    access: 'write',
    source,
});

interface Scenario {
    listed?: ConnectionView[] | Error;
    /** The connections this caller may bind. */
    allowed?: string[];
    /** What the resolver answers once every explicit id is bindable. */
    resolution?: Resolution | Error;
    repos?: { owner: string; name: string }[];
    repoError?: string | Error;
    /** Keep the repos listed beside `repoError`: a refresh that failed and left the stale list. */
    staleRepos?: boolean;
    /** Connection ids whose single-id preview read throws. */
    unreadable?: string[];
    /** The board's repo skills reader; absent means the board cannot read them. */
    repoSkills?: NonNullable<Parameters<typeof staticRegistry>[0]>['repoSkills'];
    /** The org's skill store; absent means the org holds none. */
    skills?: SkillStore;
    /** The executor profile reads throw: the caller's executor type cannot be confirmed. */
    brokenExecutors?: boolean;
    /** Bellows Cloud: the task's model credential is judged on this env store. */
    cloudEnv?: EnvVarStore;
    /** The org's provider connections; `main` is rewritten to select `connection` when one is given. */
    providerConnections?: OrgRuntime['providerConnections'];
    connection?: { id: string };
    /** The `main` profile's config; absent is empty. */
    config?: Record<string, unknown>;
    /** What the board's `subtaskDefaultsOf` answers for a calling task; absent is no job store. */
    callerRepo?: string | null | Error;
}

async function boot(scenario: Scenario = {}) {
    const auth = memoryAuthStore();
    const member = auth.seedMember('test-org', 'octocat');
    const other = auth.seedMember('test-org', 'hubot');
    const executors = memoryUserExecutorStore();
    await executors.replace(member.user.id, [
        {
            name: 'main',
            type: 'claude-code',
            config: scenario.config ?? {},
            providerConnectionId: scenario.connection?.id ?? CONNECTION_ID,
        },
    ]);
    // A task naming no executor needs a configured default: the member's `main` is theirs.
    await executors.selectDefault(member.user.id, (await executors.list(member.user.id))[0]!.id);
    const asked: { userId: string; explicit: string[] }[] = [];
    const allowed = new Set(scenario.allowed ?? []);
    const connections = {
        async list() {
            if (scenario.listed instanceof Error) throw scenario.listed;
            return scenario.listed ?? [];
        },
        async preview(input: { executionUser: string; explicit: string[] }): Promise<Resolution | ResolveRefusal> {
            asked.push({ userId: input.executionUser, explicit: input.explicit });
            if (input.explicit.some((id) => scenario.unreadable?.includes(id))) throw new Error('read failed');
            if (input.explicit.some((id) => !allowed.has(id))) return { ok: false, reason: 'not-authorized' };
            const resolution = scenario.resolution ?? { ok: true, bindings: [], requirements: [] };
            if (resolution instanceof Error) throw resolution;
            return resolution;
        },
    } as unknown as ConnectionStore;
    const base = staticRepoSource(scenario.repos ?? [{ owner: 'acme', name: 'web' }]);
    const repos =
        scenario.repoError === undefined
            ? base
            : {
                  ...base,
                  detail: async () => {
                      if (scenario.repoError instanceof Error) throw scenario.repoError;
                      const { repos } = scenario.staleRepos ? await base.detail() : { repos: [] };
                      return { repos, installation: null, error: scenario.repoError ?? null };
                  },
              };
    const config = testConfig({
        auth: githubAuth(),
        ...(scenario.cloudEnv ? { deploymentMode: 'cloud' as const } : {}),
    });
    const app = await buildJobFamilyApp({
        config,
        orgs: staticRegistry({
            config,
            repos,
            connections,
            ...(scenario.cloudEnv ? { envVars: scenario.cloudEnv } : {}),
            userExecutors: scenario.brokenExecutors
                ? {
                      ...executors,
                      configFor: async () => {
                          throw new Error('profiles unreadable');
                      },
                      resolvedDefault: async () => {
                          throw new Error('profiles unreadable');
                      },
                  }
                : executors,
            repoSkills: scenario.repoSkills,
            skills: scenario.skills,
            providerConnections: scenario.providerConnections,
            ...(scenario.callerRepo === undefined
                ? {}
                : {
                      jobs: {
                          async subtaskDefaultsOf() {
                              if (scenario.callerRepo instanceof Error) throw scenario.callerRepo;
                              if (scenario.callerRepo === 'missing') return null;
                              return {
                                  repo: scenario.callerRepo,
                                  executor: null,
                                  executorScope: null,
                                  agentModel: null,
                                  baseBranch: null,
                              };
                          },
                      } as unknown as NonNullable<OrgRuntime['jobs']>,
                  }),
        }),
        auth,
    });
    track(app);
    return {
        app,
        executors,
        asked,
        member,
        cookie: await signedIn(auth, member),
        otherCookie: await signedIn(auth, other),
    };
}

type Booted = Awaited<ReturnType<typeof boot>>;
const preflight = (booted: Booted, payload: unknown, cookie = booted.cookie) =>
    booted.app.inject({ method: 'POST', url: '/api/jobs/preflight', headers: { cookie }, payload: payload as object });
const verdict = async (booted: Booted, payload: unknown, subject: string, name?: string) => {
    const response = await preflight(booted, payload);
    expect(response.statusCode).toBe(HTTP_OK);
    const body = response.json() as {
        ready: boolean;
        checks: { subject: string; name: string | null; status: string; detail: string }[];
    };
    return { body, check: body.checks.find((c) => c.subject === subject && (name === undefined || c.name === name)) };
};

const CONNECTION_ID = '44444444-4444-4444-8444-444444444444';

describe('POST /api/jobs/preflight model', () => {
    it('is ok in cloud when the profile clears the key its connection gives: the key is generated over it', async () => {
        const booted = await boot({
            cloudEnv: memoryEnvVarStore(),
            providerConnections: connectionsAnswering(async () => metaOf('anthropic')),
            config: { env: { ANTHROPIC_API_KEY: '' } },
        });
        const { check, body } = await verdict(booted, { repo: 'acme/web', executor: 'main' }, 'model');
        expect(check).toMatchObject({ status: 'ok' });
        expect(body.ready).toBe(true);
    });

    it('is unverified, never blocked, when the env cannot be read', async () => {
        const env = memoryEnvVarStore();
        env.broken = true;
        const { check, body } = await verdict(await boot({ cloudEnv: env }), { repo: 'acme/web' }, 'model');
        expect(check).toMatchObject({ status: 'unverified' });
        expect(body.ready).toBe(true);
    });

    it('judges only the selected connection on a self-hosted board, never an env key', async () => {
        const { check } = await verdict(await boot(), { repo: 'acme/web', executor: 'main' }, 'model');
        expect(check).toMatchObject({ status: 'ok', detail: 'the selected provider connection can run this executor' });
    });
});

/** A provider connection store answering metadata only: what preflight is allowed to read. */
const connectionsAnswering = (
    answer: (userId: string, id: string) => Promise<ProviderConnectionMeta | null>
): OrgRuntime['providerConnections'] => ({ forUser: answer }) as unknown as OrgRuntime['providerConnections'];
const metaOf = (provider: ProviderConnectionMeta['provider'], scope: 'org' | 'personal' = 'personal') =>
    ({
        id: CONNECTION_ID,
        name: 'main',
        provider,
        scope,
        baseUrl: null,
        hasKey: true,
        cantRun: null,
    }) as ProviderConnectionMeta;

describe('POST /api/jobs/preflight provider connection', () => {
    const task = { repo: 'acme/web', executor: 'main' };

    it('a referenced connection alone satisfies the model check in cloud, with no env key', async () => {
        const booted = await boot({
            cloudEnv: memoryEnvVarStore(),
            connection: { id: CONNECTION_ID },
            providerConnections: connectionsAnswering(async () => metaOf('anthropic')),
        });
        const { check, body } = await verdict(booted, task, 'model');
        expect(check).toMatchObject({ status: 'ok' });
        expect(body.ready).toBe(true);
        expect(JSON.stringify(body)).not.toContain('sk-');
    });

    it('is unverified, never NO_MODEL, when the connection cannot be read', async () => {
        const booted = await boot({
            cloudEnv: memoryEnvVarStore(),
            connection: { id: CONNECTION_ID },
            providerConnections: connectionsAnswering(async () => {
                throw new Error('connections unreadable');
            }),
        });
        const { check, body } = await verdict(booted, task, 'model');
        expect(check).toMatchObject({ status: 'unverified' });
        expect(check).not.toHaveProperty('code');
        expect(body.ready).toBe(true);
    });

    it('is unverified when the board has no connection store to judge on', async () => {
        const booted = await boot({ cloudEnv: memoryEnvVarStore(), connection: { id: CONNECTION_ID } });
        expect((await verdict(booted, task, 'model')).check).toMatchObject({ status: 'unverified' });
    });

    it.each([
        ['an unsupported provider and executor pair', metaOf('openai')],
        ['a connection that no longer exists', null],
    ])('blocks %s, on a self-hosted board too', async (_name, meta) => {
        const booted = await boot({
            connection: { id: CONNECTION_ID },
            providerConnections: connectionsAnswering(async () => meta),
        });
        const { check, body } = await verdict(booted, task, 'model');
        expect(check).toMatchObject({ status: 'blocked', code: 'PROVIDER_CONNECTION_REFUSED' });
        expect(body.ready).toBe(false);
    });

    it.each(['deactivated', 'not_allowed'] as const)(
        'blocks a %s provider with PROVIDER_UNAVAILABLE and the reason sentence, on a self-hosted board too',
        async (reason) => {
            const booted = await boot({
                connection: { id: CONNECTION_ID },
                providerConnections: connectionsAnswering(async () => ({
                    ...metaOf('anthropic'),
                    cantRun: { reason },
                })),
            });
            const { check, body } = await verdict(booted, task, 'model');
            expect(check).toMatchObject({
                status: 'blocked',
                code: 'PROVIDER_UNAVAILABLE',
                detail: PROVIDER_CANT_RUN_MESSAGE[reason],
            });
            expect(body.ready).toBe(false);
        }
    );

    it('is ok on a self-hosted board when the selected connection can run the executor', async () => {
        const booted = await boot({
            connection: { id: CONNECTION_ID },
            providerConnections: connectionsAnswering(async () => metaOf('litellm')),
        });
        expect((await verdict(booted, task, 'model')).check).toMatchObject({ status: 'ok' });
    });
});

describe('POST /api/jobs/preflight repo', () => {
    it('is ok for a tracked repo', async () => {
        const { check } = await verdict(await boot(), { repo: 'acme/web', executor: 'main' }, 'repo');
        expect(check).toMatchObject({ name: 'acme/web', status: 'ok' });
    });

    it('is blocked for a repo the board does not track', async () => {
        const { check, body } = await verdict(await boot(), { repo: 'acme/other', executor: 'main' }, 'repo');
        expect(check).toMatchObject({ status: 'blocked' });
        expect(body.ready).toBe(false);
    });

    it('is ok when no repo is named: a repository-free task', async () => {
        const { check } = await verdict(await boot(), { executor: 'main' }, 'repo');
        expect(check).toEqual({
            subject: 'repo',
            name: null,
            status: 'ok',
            detail: 'no repository: the task runs in an empty workspace with no gates and no pull request',
        });
    });

    it('is unverified when the tracked list carries an error', async () => {
        const { check, body } = await verdict(
            await boot({ repos: [], repoError: 'rate limited' }),
            { repo: 'acme/web', executor: 'main' },
            'repo'
        );
        expect(check).toMatchObject({ status: 'unverified' });
        expect(check?.detail).toContain('rate limited');
        expect(body.ready).toBe(true);
    });

    it('is unverified, not ok, when the refresh failed and the stale list still names the repo', async () => {
        const { check } = await verdict(
            await boot({ staleRepos: true, repoError: 'rate limited' }),
            { repo: 'acme/web', executor: 'main' },
            'repo'
        );
        expect(check).toMatchObject({ status: 'unverified' });
        expect(check?.detail).toContain('rate limited');
    });

    it('is unverified when the tracked list cannot be read', async () => {
        const { check } = await verdict(
            await boot({ repoError: new Error('boom') }),
            { repo: 'acme/web', executor: 'main' },
            'repo'
        );
        expect(check).toMatchObject({ status: 'unverified' });
    });
});

describe('POST /api/jobs/preflight as a task with a repository', () => {
    const asTask = async (scenario: Scenario, payload: object) => {
        const booted = await boot(scenario);
        const caller = {
            ...booted.member,
            scopes: ['factory:read', 'factory:write'],
            task: { jobId: ID, rootJobId: ID, claimSeq: 1, kind: 'task' as const, delegation: true },
        };
        const response = await booted.app.inject({
            Request: bridgedRequestClass(caller as never),
            method: 'POST',
            url: '/api/jobs/preflight',
            payload,
        });
        expect(response.statusCode).toBe(HTTP_OK);
        return (
            response.json() as {
                ready: boolean;
                checks: { subject: string; status: string; code?: string; detail: string }[];
            }
        ).checks.find((c) => c.subject === 'repo')!;
    };
    const ID = '11111111-1111-4111-8111-111111111111';

    it('passes its own repository, in any case, and blocks another one or none with the way out', async () => {
        expect(await asTask({ callerRepo: 'acme/web' }, { repo: 'Acme/Web', executor: 'main' })).toMatchObject({
            status: 'ok',
        });
        const other = await asTask({ callerRepo: 'acme/web' }, { repo: 'acme/other', executor: 'main' });
        expect(other).toMatchObject({ status: 'blocked', code: 'FORBIDDEN' });
        expect(other.detail).toContain('pass repo "acme/web"');
        expect(await asTask({ callerRepo: 'acme/web' }, { executor: 'main' })).toMatchObject({
            status: 'blocked',
            code: 'FORBIDDEN',
        });
    });

    it('is unverified, never blocked, when its repository cannot be read', async () => {
        for (const callerRepo of [new Error('down'), null, 'missing']) {
            expect(await asTask({ callerRepo }, { repo: 'acme/other', executor: 'main' })).toMatchObject({
                status: 'unverified',
            });
        }
    });
});

describe('POST /api/jobs/preflight executor', () => {
    it("is ok for the caller's own profile", async () => {
        const { check } = await verdict(await boot(), { repo: 'acme/web', executor: 'main' }, 'executor');
        expect(check).toMatchObject({ name: 'main', status: 'ok' });
    });

    it('is blocked when the profile is missing', async () => {
        const { check } = await verdict(await boot(), { repo: 'acme/web', executor: 'nope' }, 'executor');
        expect(check).toMatchObject({ name: 'nope', status: 'blocked' });
    });

    it('is ok when nothing is selected and the caller has a default, naming the profile create will stamp', async () => {
        const { check } = await verdict(await boot(), { repo: 'acme/web' }, 'executor');
        expect(check).toMatchObject({ name: 'main', status: 'ok' });
        expect(check?.detail).toContain('your default');
    });

    it('names the configured default create will stamp, and blocks on a suspended one instead of falling through', async () => {
        const booted = await boot();
        const org = await booted.executors.createOrg({
            name: 'shared',
            type: 'claude-code',
            config: {},
            providerConnectionId: CONNECTION_ID,
            createdBy: booted.member.user.id,
        });
        await booted.executors.clearDefault(booted.member.user.id);
        await booted.executors.selectDefault(null, org.id);
        const ok = (await verdict(booted, { repo: 'acme/web' }, 'executor')).check;
        expect(ok).toMatchObject({ name: 'shared', status: 'ok' });

        await booted.executors.setOrgSuspended(org.id, true);
        const { check } = await verdict(booted, { repo: 'acme/web' }, 'executor');
        expect(check).toMatchObject({ name: 'shared', status: 'blocked' });
        expect(check?.detail).toContain('suspended');
    });

    it('is blocked when nothing is selected and no default is configured, saying where to configure one', async () => {
        const booted = await boot();
        await booted.executors.clearDefault(booted.member.user.id);
        const { check } = await verdict(booted, { repo: 'acme/web' }, 'executor');
        expect(check).toMatchObject({ name: null, status: 'blocked' });
        expect(check?.detail).toBe(noExecutorMessage);
    });

    it('is blocked when the profile is suspended', async () => {
        const booted = await boot();
        const [row] = booted.executors.rows();
        await booted.executors.setPersonalSuspended(booted.member.user.id, row!.id, true);
        const { check } = await verdict(booted, { repo: 'acme/web', executor: 'main' }, 'executor');
        expect(check).toMatchObject({ status: 'blocked' });
        expect(check?.detail).toContain('suspended');
    });

    it('is blocked for an org executor the org does not hold, even when the caller has that name', async () => {
        const { check } = await verdict(
            await boot(),
            { repo: 'acme/web', executor: 'main', executorScope: 'org' },
            'executor'
        );
        expect(check).toMatchObject({ status: 'blocked' });
        expect(check?.detail).toContain('org');
    });

    it('is ok for an org executor the org holds', async () => {
        const booted = await boot();
        await booted.executors.createOrg({
            name: 'shared',
            type: 'claude-code',
            config: {},
            providerConnectionId: CONNECTION_ID,
            createdBy: booted.member.user.id,
        });
        const { check } = await verdict(
            booted,
            { repo: 'acme/web', executor: 'shared', executorScope: 'org' },
            'executor'
        );
        expect(check).toMatchObject({ status: 'ok' });
    });

    it("does not show one member another member's profile", async () => {
        const booted = await boot();
        const response = await preflight(booted, { repo: 'acme/web', executor: 'main' }, booted.otherCookie);
        const check = response.json().checks.find((c: { subject: string }) => c.subject === 'executor');
        expect(check).toMatchObject({ status: 'blocked' });
    });
});

describe('POST /api/jobs/preflight skills', () => {
    const base = { repo: 'acme/web', executor: 'main' };

    const reads =
        (...names: string[]) =>
        async () => ({
            revision: 'sha',
            skills: names.map((name) => ({ name, description: 'd' })),
            unreadable: [] as string[],
            complete: true,
        });

    it('is blocked for a switched-off built-in, with the not-installed wording', async () => {
        const skills = memorySkillStore();
        await skills.setBuiltinEnabled('factory-jira', false, null);
        const { check } = await verdict(
            await boot({ skills }),
            { executor: 'main', skills: ['factory-jira'] },
            'skill'
        );
        expect(check).toMatchObject({ name: 'factory-jira', status: 'blocked' });
        expect(JSON.stringify(check)).toContain('not installed');
    });

    it('is unverified, not absent, when the switched-off read fails', async () => {
        const skills: SkillStore = {
            ...memorySkillStore(),
            switchedOff: async () => {
                throw new Error('read failed');
            },
        };
        const { check } = await verdict(
            await boot({ skills }),
            { executor: 'main', skills: ['factory-jira'] },
            'skill'
        );
        expect(check).toMatchObject({ name: 'factory-jira', status: 'unverified' });
    });

    it('is blocked for a name a successful repository read lacks', async () => {
        const booted = await boot({ repoSkills: reads('another') });
        const { check } = await verdict(booted, { ...base, skills: ['no-such-skill'] }, 'skill');
        expect(check).toMatchObject({ name: 'no-such-skill', status: 'blocked' });
    });

    it('is blocked for a name no source holds when the task has no repository', async () => {
        const { check } = await verdict(await boot(), { executor: 'main', skills: ['no-such-skill'] }, 'skill');
        expect(check).toMatchObject({ name: 'no-such-skill', status: 'blocked' });
    });

    it('is ok for a name the repository ships, read at the base branch', async () => {
        const seen: unknown[] = [];
        const booted = await boot({
            repoSkills: async (repo, branch) => {
                seen.push([repo, branch]);
                return reads('repo-only')();
            },
        });
        const { check } = await verdict(booted, { ...base, baseBranch: 'dev', skills: ['repo-only'] }, 'skill');
        expect(check).toMatchObject({ name: 'repo-only', status: 'ok' });
        expect(seen).toEqual([['acme/web', 'dev']]);
    });

    it('is unverified, never blocked, when the repository read fails', async () => {
        const booted = await boot({
            repoSkills: async () => {
                throw new Error('github is down');
            },
        });
        const { check, body } = await verdict(booted, { ...base, skills: ['repo-only'] }, 'skill');
        expect(check).toMatchObject({ name: 'repo-only', status: 'unverified' });
        expect(body.ready).toBe(true);
    });

    it('is unverified when the board cannot read repository skills at all', async () => {
        const { check } = await verdict(await boot(), { ...base, skills: ['repo-only'] }, 'skill');
        expect(check).toMatchObject({ status: 'unverified' });
    });

    it('is unverified, not blocked, for a name missing from a cut listing', async () => {
        const booted = await boot({
            repoSkills: async () => ({
                revision: 'sha',
                skills: [{ name: 'another', description: 'd' }],
                unreadable: [],
                complete: false,
            }),
        });
        const { check } = await verdict(booted, { ...base, skills: ['repo-only'] }, 'skill');
        expect(check).toMatchObject({ name: 'repo-only', status: 'unverified' });
    });

    it('is unverified for a name whose directory could not be parsed', async () => {
        const booted = await boot({
            repoSkills: async () => ({ revision: 'sha', skills: [], unreadable: ['repo-only'], complete: true }),
        });
        const { check } = await verdict(booted, { ...base, skills: ['repo-only'] }, 'skill');
        expect(check).toMatchObject({ status: 'unverified' });
    });

    it('is ok for an installed skill that needs no connection', async () => {
        const { check } = await verdict(await boot(), { ...base, skills: ['factory-review'] }, 'skill');
        expect(check?.status).toBe('ok');
    });

    it('is unverified for a requirement the task never selects', async () => {
        const { check } = await verdict(
            await boot(),
            { ...base, skills: ['factory-github'] },
            'skill',
            'factory-github'
        );
        expect(check).toMatchObject({ status: 'unverified' });
    });

    it('selects the one personal connection as the default', async () => {
        const resolution: Resolution = { ok: true, bindings: [binding(CONN_A, 'default')], requirements: [] };
        const booted = await boot({ resolution, listed: [view(CONN_A)] });
        const { check } = await verdict(booted, { ...base, skills: ['factory-jira'] }, 'skill', 'factory-jira');
        expect(check).toMatchObject({ status: 'ok' });
        expect(check?.detail).toContain('jira');
        expect(booted.asked.at(-1)?.userId).toBe(booted.member.user.id);
    });

    it('is blocked as ambiguous when several personal connections could serve', async () => {
        const resolution: Resolution = {
            ok: true,
            bindings: [],
            requirements: [{ provider: 'jira', reason: 'ambiguous' }],
        };
        const { check } = await verdict(
            await boot({ resolution, listed: [view(CONN_A), view(CONN_B)] }),
            { ...base, skills: ['factory-jira'] },
            'skill',
            'factory-jira'
        );
        expect(check).toMatchObject({ status: 'blocked' });
        expect(check?.detail).toMatch(/several/);
    });

    it('is blocked as missing when the caller has no connection, distinct from ambiguous', async () => {
        const resolution: Resolution = {
            ok: true,
            bindings: [],
            requirements: [{ provider: 'jira', reason: 'missing' }],
        };
        const { check } = await verdict(
            await boot({ resolution }),
            { ...base, skills: ['factory-jira'] },
            'skill',
            'factory-jira'
        );
        expect(check).toMatchObject({ status: 'blocked' });
        expect(check?.detail).toMatch(/no jira connection/);
    });

    it('selecting an org skill that needs Jira without a Jira connection is blocked with the same wording', async () => {
        const skills = memorySkillStore();
        const bundle = bundleFromSkillMd(
            'org-jira',
            '---\nname: org-jira\ndescription: d\nmetadata:\n  requires-connections: jira\n---\nBody\n'
        );
        await skills.create(null, { name: 'org-jira', bundle, createdBy: null });
        const resolution: Resolution = {
            ok: true,
            bindings: [],
            requirements: [{ provider: 'jira', reason: 'missing' }],
        };
        const { check } = await verdict(
            await boot({ resolution, skills }),
            { ...base, skills: ['org-jira'] },
            'skill',
            'org-jira'
        );
        expect(check).toMatchObject({ status: 'blocked' });
        expect(check?.detail).toMatch(/no jira connection/);
    });

    it('reports a connection whose grant lapsed as needing reconnect, not as absent', async () => {
        const resolution: Resolution = {
            ok: true,
            bindings: [],
            requirements: [{ provider: 'jira', reason: 'missing' }],
        };
        const { check } = await verdict(
            await boot({ resolution, listed: [view(CONN_A, { needsReconnect: true })] }),
            { ...base, skills: ['factory-jira'] },
            'skill',
            'factory-jira'
        );
        expect(check).toMatchObject({ status: 'blocked' });
        expect(check?.detail).toMatch(/reconnect/);
    });

    it('is ok when an explicit connection serves the skill, with no "a selection is present" shortcut', async () => {
        const resolution: Resolution = { ok: true, bindings: [binding(CONN_A, 'explicit')], requirements: [] };
        const { check } = await verdict(
            await boot({ resolution, allowed: [CONN_A], listed: [view(CONN_A)] }),
            { ...base, skills: ['factory-jira'], connections: [CONN_A] },
            'skill',
            'factory-jira'
        );
        expect(check).toMatchObject({ status: 'ok' });
    });

    it('stays blocked when the explicit connection does not serve the skill and none is the default', async () => {
        const resolution: Resolution = {
            ok: true,
            bindings: [],
            requirements: [{ provider: 'jira', reason: 'missing' }],
        };
        const { check } = await verdict(
            await boot({ resolution, allowed: [CONN_A], listed: [view(CONN_A, { provider: 'other' })] }),
            { ...base, skills: ['factory-jira'], connections: [CONN_A] },
            'skill',
            'factory-jira'
        );
        expect(check).toMatchObject({ status: 'blocked' });
    });

    it('is unverified, never blocked, when the resolver cannot be read', async () => {
        const { check, body } = await verdict(
            await boot({ resolution: new Error('db down') }),
            { ...base, skills: ['factory-jira'] },
            'skill',
            'factory-jira'
        );
        expect(check).toMatchObject({ status: 'unverified' });
        expect(body.ready).toBe(true);
    });
});

describe('POST /api/jobs/preflight connections', () => {
    const base = { repo: 'acme/web', executor: 'main' };

    it('is ok for a connection the caller may bind', async () => {
        const { check } = await verdict(
            await boot({ allowed: [CONN_A], listed: [view(CONN_A)] }),
            { ...base, connections: [CONN_A] },
            'connection'
        );
        expect(check).toMatchObject({ name: CONN_A, status: 'ok' });
        expect(check?.detail).toContain('acme.example');
    });

    it('is blocked for a connection that is not available to the caller, saying no more', async () => {
        const booted = await boot({ allowed: [], listed: [] });
        const { check, body } = await verdict(booted, { ...base, connections: [CONN_A] }, 'connection');
        expect(check).toMatchObject({ name: CONN_A, status: 'blocked', detail: 'no such connection available to you' });
        expect(body.ready).toBe(false);
    });

    it("is blocked as needing reconnect when the caller's own grant lapsed", async () => {
        const { check } = await verdict(
            await boot({ allowed: [], listed: [view(CONN_A, { needsReconnect: true })] }),
            { ...base, connections: [CONN_A] },
            'connection'
        );
        expect(check).toMatchObject({ status: 'blocked' });
        expect(check?.detail).toMatch(/reconnect/);
    });

    it('is unverified when the resolver cannot be read, never blocked', async () => {
        const { check } = await verdict(
            await boot({ allowed: [CONN_A], resolution: new Error('db down') }),
            { ...base, connections: [CONN_A] },
            'connection'
        );
        expect(check).toMatchObject({ status: 'unverified' });
    });

    it('keeps an explicit selection whose read failed: the skill is unverified, not blocked as ambiguous', async () => {
        const resolution: Resolution = {
            ok: true,
            bindings: [],
            requirements: [{ provider: 'jira', reason: 'ambiguous' }],
        };
        const { body } = await verdict(
            await boot({
                allowed: [CONN_A],
                unreadable: [CONN_A],
                resolution,
                listed: [view(CONN_A), view(CONN_B)],
            }),
            { ...base, skills: ['factory-jira'], connections: [CONN_A] },
            'skill',
            'factory-jira'
        );
        expect(body.checks.find((c) => c.subject === 'skill')).toMatchObject({ status: 'unverified' });
        expect(body.checks.find((c) => c.subject === 'connection')).toMatchObject({ status: 'unverified' });
        expect(body.ready).toBe(true);
    });

    it('is ready when the only non-ok checks are unverified', async () => {
        const { body } = await verdict(await boot(), { ...base, skills: ['factory-github'] }, 'skill');
        expect(body.checks.some((c) => c.status === 'unverified')).toBe(true);
        expect(body.ready).toBe(true);
    });

    it('stays ok when only the display list cannot be read', async () => {
        const { check } = await verdict(
            await boot({ allowed: [CONN_A], listed: new Error('db down') }),
            { ...base, connections: [CONN_A] },
            'connection'
        );
        expect(check).toMatchObject({ status: 'ok' });
    });
});

describe('POST /api/jobs/preflight body', () => {
    it('refuses an unknown field', async () => {
        const response = await preflight(await boot(), { repo: 'acme/web', command: 'do it' });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
    });

    it('refuses a repeated connection id', async () => {
        const response = await preflight(await boot(), { connections: [CONN_A, CONN_A] });
        expect(response.statusCode).toBe(HTTP_BAD_REQUEST);
    });

    it('needs a signed-in caller', async () => {
        const booted = await boot();
        const response = await booted.app.inject({ method: 'POST', url: '/api/jobs/preflight', payload: {} });
        expect(response.statusCode).toBe(HTTP_UNAUTHORIZED);
    });
});

describe('POST /api/jobs/preflight typed integration requirements', () => {
    const base = { repo: 'acme/web', executor: 'main', skills: ['factory-jira'] };
    const open = (reason: 'missing' | 'ambiguous'): Resolution => ({
        ok: true,
        bindings: [],
        requirements: [{ provider: 'jira', reason }],
    });
    const integrationOf = async (booted: Booted, payload: unknown, subject: string, name?: string) => {
        const { check } = await verdict(booted, payload, subject, name);
        return (check as { status: string; integration?: unknown } | undefined) ?? null;
    };

    it.each([
        ['missing', 'missing'],
        ['ambiguous', 'ambiguous'],
    ] as const)('types a %s requirement on the blocked skill check', async (reason, expected) => {
        const check = await integrationOf(await boot({ resolution: open(reason) }), base, 'skill', 'factory-jira');
        expect(check).toMatchObject({ status: 'blocked', integration: { provider: 'jira', reason: expected } });
    });

    it('types a lapsed grant as reconnect, on the skill check and on a named connection', async () => {
        const listed = [view(CONN_A, { needsReconnect: true })];
        const skill = await integrationOf(
            await boot({ resolution: open('missing'), listed }),
            base,
            'skill',
            'factory-jira'
        );
        expect(skill).toMatchObject({ integration: { provider: 'jira', reason: 'reconnect' } });
        const named = await integrationOf(
            await boot({ allowed: [], listed }),
            { repo: 'acme/web', executor: 'main', connections: [CONN_A] },
            'connection'
        );
        expect(named).toMatchObject({ status: 'blocked', integration: { provider: 'jira', reason: 'reconnect' } });
    });

    it('types nothing on an ok, unverified or plainly blocked check', async () => {
        const unreadable = await integrationOf(
            await boot({ resolution: new Error('db down') }),
            base,
            'skill',
            'factory-jira'
        );
        expect(unreadable).toMatchObject({ status: 'unverified' });
        expect(unreadable).not.toHaveProperty('integration');
        const absent = await integrationOf(
            await boot({ allowed: [], listed: [] }),
            { repo: 'acme/web', executor: 'main', connections: [CONN_A] },
            'connection'
        );
        expect(absent).toMatchObject({ status: 'blocked' });
        expect(absent).not.toHaveProperty('integration');
    });
});

describe('POST /api/jobs/preflight repo skills follow the executor', () => {
    const base = { repo: 'acme/web', skills: ['oc-only'] };
    const OPENCODE_DIRS = ['.claude/skills', '.opencode/skills', '.opencode/skill', '.agents/skills'];
    /** A reader that holds `oc-only` only when asked for the opencode directories. */
    const dirAware =
        (seen: (readonly string[])[] = []) =>
        async (_repo: string, _branch: string | null, dirs: readonly string[]) => {
            seen.push(dirs);
            const holds = dirs.includes('.opencode/skills');
            return {
                revision: 'sha',
                skills: holds ? [{ name: 'oc-only', description: 'd' }] : [],
                unreadable: [] as string[],
                complete: true,
            };
        };

    /** The boot's `main` claude profile plus an opencode `oc` one. */
    const bootWithOpencode = async (scenario: Scenario) => {
        const booted = await boot(scenario);
        await booted.executors.replace(booted.member.user.id, [
            { name: 'main', type: 'claude-code', config: {}, providerConnectionId: CONNECTION_ID },
            { name: 'oc', type: 'opencode', config: {}, providerConnectionId: CONNECTION_ID },
        ]);
        return booted;
    };

    it('is ok for a skill only under .opencode/skills on an opencode executor', async () => {
        const { check } = await verdict(
            await bootWithOpencode({ repoSkills: dirAware() }),
            { ...base, executor: 'oc' },
            'skill'
        );
        expect(check).toMatchObject({ name: 'oc-only', status: 'ok' });
    });

    it('is blocked for that skill on a claude executor', async () => {
        const { check } = await verdict(
            await bootWithOpencode({ repoSkills: dirAware() }),
            { ...base, executor: 'main' },
            'skill'
        );
        expect(check).toMatchObject({ name: 'oc-only', status: 'blocked' });
    });

    it('is unverified, never blocked, when the executor profile cannot be read', async () => {
        const seen: (readonly string[])[] = [];
        const booted = await bootWithOpencode({ repoSkills: dirAware(seen), brokenExecutors: true });
        const { check, body } = await verdict(booted, { ...base, executor: 'oc' }, 'skill');
        expect(check).toMatchObject({ name: 'oc-only', status: 'unverified' });
        expect(body.checks.find((c) => c.subject === 'executor')).toMatchObject({ status: 'unverified' });
        expect(seen).toEqual([]);
    });

    it("the repo read receives the default profile's dirs when no executor is named", async () => {
        const seen: (readonly string[])[] = [];
        const booted = await bootWithOpencode({ repoSkills: dirAware(seen) });
        const oc = (await booted.executors.list(booted.member.user.id)).find((p) => p.name === 'oc')!;
        await booted.executors.selectDefault(booted.member.user.id, oc.id);
        const { check } = await verdict(booted, base, 'skill');
        expect(seen).toEqual([OPENCODE_DIRS]);
        expect(check).toMatchObject({ name: 'oc-only', status: 'ok' });
    });
});
