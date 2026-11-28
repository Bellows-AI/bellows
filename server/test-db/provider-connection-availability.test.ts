import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { buildApp } from '../src/app.js';
import { hashToken } from '../src/auth/session.js';
import { type AuthStore, createAuthStore } from '../src/auth/store.js';
import { createProviderConnectionStore } from '../src/db/provider-connection-store.js';
import { createUserExecutorStore } from '../src/db/user-executor-store.js';
import { createJobStore } from '../src/db/jobs/job-store.js';
import { createProviderKeys } from '../src/provider-keys/verify.js';
import { createOrgRegistry, type OrgRegistry } from '../src/orgs.js';
import { modelList, startFakeProvider, type FakeProvider } from '../test/fake-provider.js';
import { githubAuth, testConfig } from '../test/helpers-config.js';
import { testSecretStore } from './env-secrets-harness.js';
import { expireLease, mustCreate, randomGithubId, testOrg, testUser } from './fixtures.js';
import { useTestDb } from './harness.js';

/**
 * A provider connection that cannot run (docs/workspace.md): deactivated by its owner, or refused by the deployment.
 * A new task naming one of its executors is refused with the reason, a QUEUED task waits unreserved with its attempts
 * unchanged and starts once the provider is back or its executor moves, and a RUNNING task is still offered. The real
 * app, org registry and stores run against PostgreSQL; only the provider's HTTP is faked.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const ALICE_USER = testUser('alice');
const db = useTestDb({ max: 12, orgs: [ORG], users: [ALICE_USER] });

const OK = 200;
const CREATED = 201;
const FORBIDDEN = 403;
const CONFLICT = 409;
const LEASE_SECONDS = 300;
const REPO = 'availability-owner/web';
const KEY = 'sk-ant-availability-0123456789abcdef';
const OTHER_KEY = 'sk-ant-availability-other-0123456789abcdef';
const CONNECTIONS = '/api/provider-connections';

interface Person {
    userId: string;
    token: string;
}

let sql: Sql;
let auth: AuthStore;
let app: FastifyInstance;
let orgs: OrgRegistry;
let org: string;
let admin: Person;
let member: Person;
let fake: FakeProvider;

async function personIn(orgId: string): Promise<Person> {
    const login = `u-${randomUUID().slice(0, 8)}`;
    const caller = await auth.signIn(
        { githubUserId: randomGithubId(), login, displayName: login, avatarUrl: null },
        orgId,
        [{ id: orgId, name: `acct-${orgId}` }]
    );
    const token = `fat_${randomUUID()}`;
    await auth.createAccessToken({
        kind: 'personal',
        orgId,
        userId: caller.user.id,
        createdBy: caller.user.id,
        label: 'availability',
        tokenHash: hashToken(token),
    });
    return { userId: caller.user.id, token };
}

beforeEach(async () => {
    if (!enabled) return;
    sql = db.sql;
    fake = await startFakeProvider();
    auth = createAuthStore({ sql });
    org = testOrg();
    admin = await personIn(org);
    member = await personIn(org);
    await sql`insert into session_branch (org_id, agent, session_id, repo, branch, first_seen, last_seen)
              values (${org}, 'claude-code', ${`av-${randomUUID()}`}, ${REPO}, 'main', now(), now())`;
    const ready = Promise.resolve();
    const config = testConfig({ auth: githubAuth() });
    orgs = createOrgRegistry({
        sql,
        ready,
        config,
        withStores: true,
        secrets: testSecretStore(sql),
        secretLog: () => {},
    });
    app = await buildApp({
        config,
        orgs,
        auth,
        ready,
        version: '0.0.0',
        providerKeys: createProviderKeys({
            deploymentMode: 'self-hosted',
            endpoints: { anthropic: fake.origin, openai: fake.origin, openrouter: `${fake.origin}/api` },
        }),
    });
});

afterEach(async () => {
    if (enabled) await app?.close();
});

const call = async (who: Person, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
    const response = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${who.token}` },
        ...(payload === undefined ? {} : { payload }),
    });
    return { status: response.statusCode, json: response.json(), body: response.body };
};

/** An organization setup: a connection, a default executor on it. */
const setup = async (key = KEY) => {
    const saved = await call(admin, 'POST', `${CONNECTIONS}/setup`, {
        scope: 'org',
        requestId: randomUUID(),
        connection: { intent: 'create', provider: 'anthropic', key, name: `Anthropic ${randomUUID().slice(0, 4)}` },
        makeDefault: true,
        executor: { name: 'Claude', agentType: 'claude-code', model: 'claude-sonnet-4-5' },
    });
    expect(saved.status).toBe(OK);
    return saved.json as { connectionId: string; executorId: string };
};
const deactivate = (who: Person, id: string) => call(who, 'POST', `${CONNECTIONS}/${id}/deactivation`);
const reactivate = (who: Person, id: string) => call(who, 'DELETE', `${CONNECTIONS}/${id}/deactivation`);
const launch = (who: Person, extra: object = {}) =>
    call(who, 'POST', '/api/jobs', { repo: REPO, command: 'work', ...extra });
const claim = async (worker: string) => (await orgs.for(org))!.jobs!.claim(worker, LEASE_SECONDS);
const attemptsOf = async (id: string) =>
    Number((await sql<{ attempts: number }[]>`select attempts from job where id = ${id}`)[0]!.attempts);

describe.skipIf(!enabled)('a deactivated provider connection', () => {
    it('answers cantRun on the connection and on the executor rows, and the unusable default names the reason', async () => {
        const { connectionId } = await setup();
        const deactivated = await deactivate(admin, connectionId);
        expect(deactivated.status).toBe(OK);
        expect(deactivated.json).toMatchObject({ id: connectionId, cantRun: { reason: 'deactivated' } });
        expect(deactivated.body).not.toContain(KEY);

        const listed = await call(member, 'GET', CONNECTIONS);
        expect(listed.json.connections[0]).toMatchObject({ id: connectionId, cantRun: { reason: 'deactivated' } });
        const workspace = await call(member, 'GET', '/api/workspace');
        expect(workspace.json.orgExecutors[0]).toMatchObject({ name: 'Claude', cantRun: { reason: 'deactivated' } });
        expect(workspace.json.defaultExecutor).toEqual({
            scope: 'org',
            name: 'Claude',
            unusable: 'provider_deactivated',
        });

        expect((await reactivate(admin, connectionId)).json.cantRun).toBeNull();
        expect((await call(member, 'GET', '/api/workspace')).json.defaultExecutor).toEqual({
            scope: 'org',
            name: 'Claude',
        });
    });

    it('refuses a new task naming its executor, or taking it as the default, with 409 and the reason', async () => {
        const { connectionId } = await setup();
        await deactivate(admin, connectionId);

        for (const extra of [{ executor: 'Claude', executorScope: 'org' }, {}]) {
            const refused = await launch(member, extra);
            expect(refused.status).toBe(CONFLICT);
            expect(refused.json).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', reason: 'deactivated' });
        }
        expect((await sql`select 1 from job where org_id = ${org}`).length).toBe(0);

        await reactivate(admin, connectionId);
        expect((await launch(member)).status).toBe(CREATED);
    });

    it('holds a queued task unreserved with its attempts unchanged, and starts it on reactivation', async () => {
        const { connectionId } = await setup();
        const queued = (await launch(member)).json.id as string;
        await deactivate(admin, connectionId);

        expect(await claim('w1')).toBeNull();
        expect(await claim('w2')).toBeNull();
        const [row] = await sql<{ status: string; attempts: number; claim_deferred_until: Date | null }[]>`
            select status, attempts, claim_deferred_until from job where id = ${queued}
        `;
        expect(row).toMatchObject({ status: 'queued', attempts: 0, claim_deferred_until: null });
        expect((await (await orgs.for(org))!.jobs!.get(queued))?.waitReason).toBe('provider_deactivated');

        await reactivate(admin, connectionId);
        const claimed = await claim('w3');
        expect(claimed?.id).toBe(queued);
        expect(claimed?.env?.ANTHROPIC_API_KEY).toBe(KEY);
        expect(await attemptsOf(queued)).toBe(1);
        expect((await (await orgs.for(org))!.jobs!.get(queued))?.waitReason ?? null).toBeNull();
    });

    it('starts a waiting task once its executor moves to another connection', async () => {
        const { connectionId, executorId } = await setup();
        const queued = (await launch(member)).json.id as string;
        await deactivate(admin, connectionId);
        expect(await claim('w1')).toBeNull();

        const other = await call(admin, 'POST', CONNECTIONS, {
            scope: 'org',
            name: 'Second',
            provider: 'anthropic',
            key: OTHER_KEY,
        });
        expect(other.status).toBe(CREATED);
        const moved = await call(admin, 'PUT', `/api/org/executors/${executorId}`, {
            name: 'Claude',
            type: 'claude-code',
            config: { model: 'claude-sonnet-4-5' },
            providerConnectionId: other.json.id,
        });
        expect(moved.json).toMatchObject({ providerConnectionId: other.json.id });

        const claimed = await claim('w2');
        expect(claimed?.id).toBe(queued);
        expect(claimed?.env?.ANTHROPIC_API_KEY).toBe(OTHER_KEY);
    });

    it('still offers a running task its takeover, and the claim is not refused for the deactivation', async () => {
        const { connectionId } = await setup();
        const running = (await launch(member)).json.id as string;
        expect((await claim('w1'))?.id).toBe(running);
        await deactivate(admin, connectionId);
        await expireLease(sql, running);

        const takeover = await claim('w2');
        expect(takeover?.id).toBe(running);
        expect(takeover?.executorRefusal ?? null).toBeNull();
        expect(takeover?.env?.ANTHROPIC_API_KEY).toBe(KEY);
    });

    it("lets a member deactivate their own connection but not the organization's", async () => {
        const { connectionId } = await setup();
        const refused = await deactivate(member, connectionId);
        expect(refused.status).toBe(FORBIDDEN);
        const own = await call(member, 'POST', CONNECTIONS, {
            scope: 'personal',
            name: 'Mine',
            provider: 'anthropic',
            key: OTHER_KEY,
        });
        expect((await deactivate(member, own.json.id)).json.cantRun).toEqual({ reason: 'deactivated' });
        // Another member's personal connection is not visible at all.
        expect((await deactivate(admin, own.json.id)).status).toBe(404);
        expect((await reactivate(member, own.json.id)).json.cantRun).toBeNull();
    });

    it('keeps the first deactivation stamp and the key through repeats', async () => {
        const { connectionId } = await setup();
        await deactivate(admin, connectionId);
        const stamp = async () =>
            (
                await sql<{ at: Date; by: string }[]>`
                select deactivated_at as at, deactivated_by as by from provider_connection where id = ${connectionId}
            `
            )[0]!;
        const first = await stamp();
        await deactivate(member, connectionId).catch(() => undefined);
        await deactivate(admin, connectionId);
        expect(await stamp()).toEqual(first);
        expect(first.by).toBe(admin.userId);
        expect(
            (await sql`select secret_ref from provider_connection where id = ${connectionId}`)[0]!.secret_ref
        ).not.toBeNull();
        fake.reply('/v1/models', modelList('claude-sonnet-4-5'));
        expect((await call(admin, 'GET', `${CONNECTIONS}/${connectionId}/models`)).json.state).toBe('listed');
    });
});

describe.skipIf(!enabled)('a provider the deployment does not allow', () => {
    const SUBSCRIPTION_KEY = 'sk-ant-oat01-availability-test-0123456789';
    const own = db;

    function cloudStores(allowed: ReadonlySet<string>) {
        const deps = { sql: own.sql, orgId: ORG, secrets: testSecretStore(own.sql), secretLog: () => {} };
        const policy = { deploymentMode: 'cloud', cloudSubscriptionOrgIds: allowed } as const;
        const connections = createProviderConnectionStore({ ...deps, ...policy });
        const executors = createUserExecutorStore(deps);
        const jobs = createJobStore({
            sql: own.sql,
            orgId: ORG,
            executorConfig: executors,
            providerConnections: connections,
            ...policy,
        });
        return { connections, executors, jobs };
    }

    // A subscription row in cloud only exists from before the policy: seeded through a self-hosted store.
    async function seeded() {
        const deps = { sql: own.sql, orgId: ORG, secrets: testSecretStore(own.sql), secretLog: () => {} };
        const made = await createProviderConnectionStore(deps).create({
            scope: 'personal',
            userId: ALICE_USER.id,
            provider: 'subscription',
            name: 'sub',
            baseUrl: null,
            key: SUBSCRIPTION_KEY,
        });
        await createUserExecutorStore(deps).replace(ALICE_USER.id, [
            { name: 'sub-exec', type: 'claude-code', config: {}, providerConnectionId: made.id },
        ]);
        return made;
    }
    const queue = (jobs: ReturnType<typeof cloudStores>['jobs']) =>
        mustCreate(jobs.create('echo hi', ALICE_USER.id, { repo: null, executor: 'sub-exec', executorScope: 'user' }));

    it('computes not_allowed for a subscription in a non-exempt cloud org, writing no column', async () => {
        const made = await seeded();
        const { connections } = cloudStores(new Set());
        expect((await connections.forUser(ALICE_USER.id, made.id))?.cantRun).toEqual({ reason: 'not_allowed' });
        const [row] = await own.sql<{ deactivated_at: Date | null; deactivated_by: string | null }[]>`
            select deactivated_at, deactivated_by from provider_connection where id = ${made.id}
        `;
        expect(row).toEqual({ deactivated_at: null, deactivated_by: null });
        const exempt = cloudStores(new Set([ORG]));
        expect((await exempt.connections.forUser(ALICE_USER.id, made.id))?.cantRun).toBeNull();
    });

    it('holds a queued task on it, and offers it once the org is exempt', async () => {
        await seeded();
        const { jobs } = cloudStores(new Set());
        const queued = await queue(jobs);
        expect(await jobs.claim('w1', LEASE_SECONDS)).toBeNull();
        expect((await jobs.get(queued.id))?.waitReason).toBe('provider_not_allowed');
        const exempt = cloudStores(new Set([ORG]));
        expect((await exempt.jobs.claim('w2', LEASE_SECONDS))?.id).toBe(queued.id);
    });
});
