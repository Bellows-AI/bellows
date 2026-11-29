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
import { randomGithubId, testOrg, testUser } from './fixtures-accounts.js';
import { expireLease, mustCreate } from './fixtures-jobs.js';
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
        const held = await (await orgs.for(org))!.jobs!.get(queued);
        expect(held?.providerHold).toMatchObject({
            reason: 'deactivated',
            message: expect.stringMatching(/^Waiting: provider Anthropic \w+ is deactivated$/),
        });
        // Its own field: the workflow-wait fields stay untouched.
        expect(held).toMatchObject({ waitReason: null, waitingSince: null, waitTerminalReason: null });

        await reactivate(admin, connectionId);
        const claimed = await claim('w3');
        expect(claimed?.id).toBe(queued);
        expect(claimed?.env?.ANTHROPIC_API_KEY).toBe(KEY);
        expect(await attemptsOf(queued)).toBe(1);
        expect((await (await orgs.for(org))!.jobs!.get(queued))?.providerHold).toBeNull();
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

    it('answers a by-name `{provider:}` read with the unavailable reason, never the key, until it is reactivated', async () => {
        const { connectionId } = await setup();
        const rows = await sql<{ name: string }[]>`select name from provider_connection where id = ${connectionId}`;
        const name = rows[0]!.name;
        const byName = async () =>
            (await orgs.for(org))!.providerConnections!.claimKeysByName(sql, [name], null).then((m) => m.get(name));
        expect(await byName()).toEqual({ key: KEY });

        await deactivate(admin, connectionId);
        expect(await byName()).toEqual({ unavailable: 'deactivated' });

        await reactivate(admin, connectionId);
        expect(await byName()).toEqual({ key: KEY });
    });

    it('resumes a released attempt (node loss) on a deactivated provider: a started task finishes', async () => {
        const { connectionId } = await setup();
        const running = (await launch(member)).json.id as string;
        const first = await claim('w1');
        expect(first?.id).toBe(running);
        await deactivate(admin, connectionId);
        const jobs = (await orgs.for(org))!.jobs!;
        await jobs.interrupt(running, first!.leaseToken, { reason: 'node lost', release: true, nodeLoss: true });
        expect((await jobs.get(running))?.status).toBe('queued');
        expect((await jobs.get(running))?.providerHold).toBeNull();

        const resumed = await claim('w2');
        expect(resumed?.id).toBe(running);
        expect(resumed?.env?.ANTHROPIC_API_KEY).toBe(KEY);
    });

    it('re-checks the hold at acquire: a deactivation landing while the claim prepares starts nothing', async () => {
        const { connectionId } = await setup();
        const queued = (await launch(member)).json.id as string;
        const jobs = (await orgs.for(org))!.jobs!;
        // The reservation saw the provider fine; the deactivation lands while the plan is read, before the acquisition.
        const rt = await orgs.for(org);
        const store = createJobStore({
            sql,
            orgId: org,
            ...(rt!.userExecutors ? { executorConfig: rt!.userExecutors } : {}),
            ...(rt!.providerConnections ? { providerConnections: rt!.providerConnections } : {}),
            plan: {
                readFor: async () => {
                    await deactivate(admin, connectionId);
                    return { config: null, services: [], revision: 'a'.repeat(40), error: null } as never;
                },
            },
        });
        expect(await store.claim('w1', LEASE_SECONDS)).toBeNull();
        const [row] = await sql<
            { status: string; attempts: number }[]
        >`select status, attempts from job where id = ${queued}`;
        expect(row).toEqual({ status: 'queued', attempts: 0 });
        await reactivate(admin, connectionId);
        expect((await jobs.claim('w2', LEASE_SECONDS))?.id).toBe(queued);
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

describe.skipIf(!enabled)('an executor cannot land on, or be made a default on, a provider that cannot run', () => {
    const UNAVAILABLE = { status: CONFLICT, json: { code: 'PROVIDER_UNAVAILABLE', reason: 'deactivated' } };
    const entry = (name: string, connection: string, model = 'claude-sonnet-4-5') => ({
        name,
        type: 'claude-code',
        config: { model },
        providerConnectionId: connection,
    });
    const orgBody = (name: string, connection: string, model = 'claude-sonnet-4-5') => ({
        name,
        type: 'claude-code',
        config: { model },
        providerConnectionId: connection,
    });
    /** A second, live organization connection. */
    const liveConnection = async () =>
        (
            await call(admin, 'POST', CONNECTIONS, {
                scope: 'org',
                name: `Live ${randomUUID().slice(0, 4)}`,
                provider: 'anthropic',
                key: OTHER_KEY,
            })
        ).json.id as string;
    const expectUnavailable = (answer: { status: number; json: { code?: string; reason?: string } }) => {
        expect(answer.status).toBe(UNAVAILABLE.status);
        expect(answer.json).toMatchObject(UNAVAILABLE.json);
    };

    it('refuses a new or moved personal executor, and lets an existing one keep its other edits', async () => {
        const live = await liveConnection();
        const dead = await liveConnection();
        const put = (...entries: object[]) => call(member, 'PUT', '/api/workspace/executors', { executors: entries });
        expect((await put(entry('mine', live))).status).toBe(OK);
        const before = await sql`select id from executor_profile where org_id = ${org} and user_id is not null`;

        await deactivate(admin, dead);
        expectUnavailable(await put(entry('mine', dead)));
        expectUnavailable(await put(entry('mine', live), entry('another', dead)));
        // Nothing changed: the refused save left the list as it was.
        expect(await sql`select id from executor_profile where org_id = ${org} and user_id is not null`).toEqual(
            before
        );

        // An executor already on a provider that cannot run keeps its other fields editable.
        await deactivate(admin, live);
        expect((await put(entry('mine', live, 'claude-opus-4-5'))).status).toBe(OK);
        expect(
            (await sql`select config->>'model' as m from executor_profile where org_id = ${org} and name = 'mine'`)[0]!
                .m
        ).toBe('claude-opus-4-5');
    });

    it('refuses creating or moving an organization executor onto it, and still edits one already there', async () => {
        const { connectionId, executorId } = await setup();
        const dead = await liveConnection();
        await deactivate(admin, dead);

        expectUnavailable(await call(admin, 'POST', '/api/org/executors', orgBody('Second', dead)));
        expectUnavailable(await call(admin, 'PUT', `/api/org/executors/${executorId}`, orgBody('Claude', dead)));
        expect(
            (await sql`select provider_connection_id as c from executor_profile where id = ${executorId}`)[0]!.c
        ).toBe(connectionId);

        await deactivate(admin, connectionId);
        const edited = await call(
            admin,
            'PUT',
            `/api/org/executors/${executorId}`,
            orgBody('Claude', connectionId, 'claude-opus-4-5')
        );
        expect(edited.status).toBe(OK);
    });

    it('refuses making such an executor a default: the personal route, the organization route and the setup', async () => {
        const { connectionId, executorId } = await setup();
        const live = await liveConnection();
        const mine = await call(member, 'PUT', '/api/workspace/executors', {
            executors: [entry('mine', connectionId)],
        });
        expect(mine.status).toBe(OK);
        const mineId = mine.json.executors[0].id as string;
        await call(admin, 'DELETE', '/api/org/executors/default');
        await deactivate(admin, connectionId);

        expectUnavailable(await call(admin, 'PUT', '/api/org/executors/default', { executorId }));
        expectUnavailable(await call(member, 'PUT', '/api/workspace/executors/default', { executorId: mineId }));
        // The setup: reusing the dead connection for a new executor, and make-default over an executor already on it.
        const reuse = { intent: 'reuse', id: connectionId };
        const setupCall = (over: object) =>
            call(admin, 'POST', `${CONNECTIONS}/setup`, {
                scope: 'org',
                requestId: randomUUID(),
                connection: reuse,
                executor: { name: 'Claude', agentType: 'claude-code', model: 'claude-sonnet-4-5' },
                ...over,
            });
        expectUnavailable(
            await setupCall({ executor: { name: 'Fresh', agentType: 'claude-code', model: 'claude-sonnet-4-5' } })
        );
        expectUnavailable(
            await setupCall({
                makeDefault: true,
                executor: { id: executorId, agentType: 'claude-code', model: 'claude-sonnet-4-5' },
            })
        );
        // An edit of the same executor, with no default asked, is still allowed; so is a default on a live connection.
        const kept = await setupCall({
            executor: { id: executorId, agentType: 'claude-code', model: 'claude-opus-4-5' },
        });
        expect(kept.status).toBe(OK);
        const moved = await call(admin, 'PUT', `/api/org/executors/${executorId}`, orgBody('Claude', live));
        expect(moved.status).toBe(OK);
        expect((await call(admin, 'PUT', '/api/org/executors/default', { executorId })).status).toBe(OK);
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

    it('refuses a default on it with the not_allowed reason', async () => {
        const made = await seeded();
        const deps = { sql: own.sql, orgId: ORG, secrets: testSecretStore(own.sql), secretLog: () => {} };
        const executors = createUserExecutorStore({ ...deps, subscriptionAllowed: false });
        const [row] = await executors.list(ALICE_USER.id);
        await expect(executors.selectDefault(ALICE_USER.id, row!.id)).rejects.toMatchObject({
            reason: 'unavailable',
            cantRun: 'not_allowed',
        });
        await expect(
            executors.replace(ALICE_USER.id, [
                { name: 'second', type: 'claude-code', config: {}, providerConnectionId: made.id },
                { name: row!.name, type: 'claude-code', config: {}, providerConnectionId: made.id, id: row!.id },
            ])
        ).rejects.toMatchObject({ cantRun: 'not_allowed' });
        const exempt = createUserExecutorStore({ ...deps, subscriptionAllowed: true });
        expect((await exempt.selectDefault(ALICE_USER.id, row!.id)).name).toBe('sub-exec');
    });

    it('holds a queued task on it, and offers it once the org is exempt', async () => {
        await seeded();
        const { jobs } = cloudStores(new Set());
        const queued = await queue(jobs);
        expect(await jobs.claim('w1', LEASE_SECONDS)).toBeNull();
        expect((await jobs.get(queued.id))?.providerHold).toMatchObject({ reason: 'not_allowed' });
        const exempt = cloudStores(new Set([ORG]));
        expect((await exempt.jobs.claim('w2', LEASE_SECONDS))?.id).toBe(queued.id);
    });
});
