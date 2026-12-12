import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { buildApp } from '../src/app.js';
import { hashToken } from '../src/auth/session.js';
import { type AuthStore, createAuthStore } from '../src/auth/store.js';
import { createProviderKeys } from '../src/provider-keys/verify.js';
import { createOrgRegistry, type OrgRegistry } from '../src/orgs.js';
import { modelList, openRouterKey, serverError, startFakeProvider, type FakeProvider } from '../test/fake-provider.js';
import { githubAuth, testConfig } from '../test/helpers-config.js';
import { testSecretStore } from './env-secrets-harness.js';
import { randomGithubId, testOrg } from './fixtures-accounts.js';
import { useTestDb } from './harness.js';

/**
 * Move and remove (docs/workspace.md): the executors selecting a connection move to a compatible, available target and
 * the connection is deleted, in one transaction. The target's live models are read BEFORE it: a model the list does not
 * hold resets to its first entry, an empty or unsupported list keeps every model, and a failed read is a 503 that
 * moves nothing. The real app, org registry and stores run against PostgreSQL; only the provider's HTTP is faked.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const db = useTestDb({ max: 12 });

const OK = 200;
const CREATED = 201;
const FORBIDDEN = 403;
const CONFLICT = 409;
const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const SERVICE_UNAVAILABLE = 503;
const LEASE_SECONDS = 300;
const REPO = 'move-owner/web';
const KEY = 'sk-ant-move-0123456789abcdef';
const OTHER_KEY = 'sk-ant-move-other-0123456789abcdef';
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
        label: 'move',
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
              values (${org}, 'claude-code', ${`mv-${randomUUID()}`}, ${REPO}, 'main', now(), now())`;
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

const move = (who: Person, id: string, targetId: unknown) =>
    call(who, 'POST', `${CONNECTIONS}/${id}/move-and-remove`, { targetId });
const createConnection = async (who: Person, over: Record<string, unknown> = {}) => {
    const made = await call(who, 'POST', CONNECTIONS, {
        scope: 'org',
        name: `conn-${randomUUID().slice(0, 8)}`,
        provider: 'anthropic',
        key: OTHER_KEY,
        ...over,
    });
    expect(made.status).toBe(CREATED);
    return made.json.id as string;
};
/** An organization connection with a default executor on it: `Claude` on claude-sonnet-4-5. */
const setup = async () => {
    const saved = await call(admin, 'POST', `${CONNECTIONS}/setup`, {
        scope: 'org',
        requestId: randomUUID(),
        connection: { intent: 'create', provider: 'anthropic', key: KEY, name: 'Source' },
        makeDefault: true,
        executor: { name: 'Claude', agentType: 'claude-code', model: 'claude-sonnet-4-5' },
    });
    expect(saved.status).toBe(OK);
    return saved.json as { connectionId: string; executorId: string };
};
/** Another organization executor on the connection, with the model named. */
const addExecutor = async (connectionId: string, name: string, model: string) => {
    const saved = await call(admin, 'POST', `${CONNECTIONS}/setup`, {
        scope: 'org',
        requestId: randomUUID(),
        connection: { intent: 'reuse', id: connectionId },
        executor: { name, agentType: 'claude-code', model },
    });
    expect(saved.status).toBe(OK);
};
const putPersonal = (who: Person, executors: object[]) => call(who, 'PUT', '/api/workspace/executors', { executors });
const executors = async () =>
    (
        await sql<
            { name: string; user_id: string | null; provider_connection_id: string | null; model: string | null }[]
        >`
            select name, user_id, provider_connection_id, config->>'model' as model
            from executor_profile where org_id = ${org} order by name
        `
    ).map((row) => ({
        name: row.name,
        personal: row.user_id !== null,
        connection: row.provider_connection_id,
        model: row.model,
    }));
const connectionIds = async () =>
    (await sql<{ id: string }[]>`select id from provider_connection where org_id = ${org}`).map((row) => row.id).sort();

describe.skipIf(!enabled)('move and remove', () => {
    it('moves every executor and deletes the connection, a model the live list lacks resetting to its first', async () => {
        const { connectionId } = await setup();
        await addExecutor(connectionId, 'Opus', 'claude-opus-4-5');
        // A member's personal executor selects the organization's connection too.
        const personal = await putPersonal(member, [
            {
                name: 'Mine',
                type: 'claude-code',
                config: { model: 'claude-haiku-4-5' },
                providerConnectionId: connectionId,
            },
        ]);
        expect(personal.status).toBe(OK);
        const target = await createConnection(admin);
        fake.reply('/v1/models', modelList('claude-sonnet-4-5', 'claude-haiku-4-5'));

        const moved = await move(admin, connectionId, target);

        expect(moved.status).toBe(OK);
        expect(moved.json).toMatchObject({
            id: connectionId,
            removed: true,
            targetId: target,
            moved: [
                { name: 'Claude', scope: 'org' },
                { name: 'Opus', scope: 'org' },
            ],
            otherMoved: true,
        });
        expect(moved.body).not.toContain(KEY);
        expect(await executors()).toEqual([
            { name: 'Claude', personal: false, connection: target, model: 'claude-sonnet-4-5' },
            { name: 'Mine', personal: true, connection: target, model: 'claude-haiku-4-5' },
            // The list lacks opus: the first listed model replaces it.
            { name: 'Opus', personal: false, connection: target, model: 'claude-sonnet-4-5' },
        ]);
        expect(await connectionIds()).toEqual([target]);
    });

    it('keeps every model when the list is empty, and when the provider lists none', async () => {
        const { connectionId } = await setup();
        await addExecutor(connectionId, 'Opus', 'claude-opus-4-5');
        const target = await createConnection(admin);
        fake.reply('/v1/models', modelList());
        expect((await move(admin, connectionId, target)).status).toBe(OK);
        expect((await executors()).map((e) => [e.name, e.model])).toEqual([
            ['Claude', 'claude-sonnet-4-5'],
            ['Opus', 'claude-opus-4-5'],
        ]);

        const router = await createConnection(admin, { provider: 'openrouter', key: 'sk-or-move-0123456789abcdef' });
        fake.reply('/api/v1/key', openRouterKey(4.5));
        const again = await move(admin, target, router);
        expect(again.status).toBe(OK);
        expect((await executors()).map((e) => [e.name, e.model, e.connection])).toEqual([
            ['Claude', 'claude-sonnet-4-5', router],
            ['Opus', 'claude-opus-4-5', router],
        ]);
    });

    it('answers 503 and moves nothing when the models read fails', async () => {
        const { connectionId } = await setup();
        await addExecutor(connectionId, 'Opus', 'claude-opus-4-5');
        const target = await createConnection(admin);
        const before = await executors();
        fake.reply('/v1/models', serverError);

        const refused = await move(admin, connectionId, target);

        expect(refused.status).toBe(SERVICE_UNAVAILABLE);
        expect(await executors()).toEqual(before);
        expect(await connectionIds()).toEqual([connectionId, target].sort());
    });

    it('refuses an incompatible target (agent) with 409 and changes nothing', async () => {
        const { connectionId } = await setup();
        const openai = await createConnection(admin, { provider: 'openai', key: 'sk-openai-move-0123456789abcdef' });
        const before = await executors();
        fake.reply('/v1/models', modelList('gpt-5'));

        const refused = await move(admin, connectionId, openai);

        expect(refused.status).toBe(CONFLICT);
        expect(refused.json).toMatchObject({
            code: 'PROVIDER_CONNECTION_REFUSED',
            reason: 'incompatible',
            executor: { name: 'Claude', scope: 'org' },
        });
        expect(await executors()).toEqual(before);
        expect(await connectionIds()).toEqual([connectionId, openai].sort());
    });

    it("refuses a target an organization executor may not use (scope), moving none of the source's executors", async () => {
        const { connectionId } = await setup();
        const personal = await putPersonal(admin, [
            { name: 'Mine', type: 'claude-code', config: {}, providerConnectionId: connectionId },
        ]);
        expect(personal.status).toBe(OK);
        const mine = await createConnection(admin, { scope: 'personal' });
        const before = await executors();
        fake.reply('/v1/models', modelList('claude-sonnet-4-5'));

        const refused = await move(admin, connectionId, mine);

        expect(refused.status).toBe(CONFLICT);
        expect(refused.json).toMatchObject({ reason: 'scope' });
        // The personal executor would have moved; the whole move is refused, so it did not.
        expect(await executors()).toEqual(before);
    });

    it('refuses a deactivated target, naming the reason', async () => {
        const { connectionId } = await setup();
        const target = await createConnection(admin);
        await call(admin, 'POST', `${CONNECTIONS}/${target}/deactivation`);
        const refused = await move(admin, connectionId, target);
        expect(refused.status).toBe(CONFLICT);
        expect(refused.json).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', reason: 'deactivated' });
        expect((await executors())[0]!.connection).toBe(connectionId);
    });

    it('accepts a target that is out of budget: the executors move and show Can’t run there', async () => {
        const { connectionId } = await setup();
        const target = await createConnection(admin);
        await sql`update provider_connection set budget_exhausted_at = now(), budget_exhausted_message = 'used up'
            where id = ${target}`;
        fake.reply('/v1/models', modelList('claude-sonnet-4-5'));

        const moved = await move(admin, connectionId, target);

        expect(moved.status).toBe(OK);
        expect((await executors())[0]!.connection).toBe(target);
        expect(await connectionIds()).toEqual([target]);
    });

    it('leaves a plain DELETE refused while the connection is referenced', async () => {
        const { connectionId } = await setup();
        const refused = await call(admin, 'DELETE', `${CONNECTIONS}/${connectionId}`);
        expect(refused.status).toBe(CONFLICT);
        expect(refused.json.code).toBe('PROVIDER_CONNECTION_IN_USE');
        expect(await connectionIds()).toEqual([connectionId]);
    });

    it("is an admin's act for an organization connection, and refuses a missing or identical target", async () => {
        const { connectionId } = await setup();
        const target = await createConnection(admin);
        expect((await move(member, connectionId, target)).status).toBe(FORBIDDEN);
        expect((await move(admin, connectionId, randomUUID())).status).toBe(NOT_FOUND);
        expect((await move(admin, connectionId, connectionId)).status).toBe(BAD_REQUEST);
        expect((await move(admin, connectionId, undefined)).status).toBe(BAD_REQUEST);
        expect((await move(admin, randomUUID(), target)).status).toBe(NOT_FOUND);
        // Another member's personal connection is not a visible target.
        const theirs = await createConnection(member, { scope: 'personal' });
        expect((await move(admin, connectionId, theirs)).status).toBe(NOT_FOUND);
        expect(await executors()).toEqual([
            { name: 'Claude', personal: false, connection: connectionId, model: 'claude-sonnet-4-5' },
        ]);
    });

    it('moves a personal connection onto the organization one and deletes it', async () => {
        const mine = await createConnection(member, { scope: 'personal' });
        const shared = await createConnection(admin);
        const saved = await putPersonal(member, [
            { name: 'Mine', type: 'claude-code', config: {}, providerConnectionId: mine },
        ]);
        expect(saved.status).toBe(OK);
        fake.reply('/v1/models', modelList('claude-sonnet-4-5'));

        const moved = await move(member, mine, shared);

        expect(moved.status).toBe(OK);
        expect((await executors())[0]).toMatchObject({ name: 'Mine', connection: shared });
        expect(await connectionIds()).toEqual([shared]);
    });

    it('starts a queued task on the target after the move', async () => {
        const { connectionId } = await setup();
        const queued = await call(member, 'POST', '/api/jobs', { repo: REPO, command: 'work' });
        await call(admin, 'POST', `${CONNECTIONS}/${connectionId}/deactivation`);
        const target = await createConnection(admin);
        fake.reply('/v1/models', modelList('claude-sonnet-4-5'));
        expect(await (await orgs.for(org))!.jobs!.claim('w1', LEASE_SECONDS)).toBeNull();

        expect((await move(admin, connectionId, target)).status).toBe(OK);

        const claimed = await (await orgs.for(org))!.jobs!.claim('w2', LEASE_SECONDS);
        expect(claimed?.id).toBe(queued.json.id);
        expect(claimed?.env?.ANTHROPIC_API_KEY).toBe(OTHER_KEY);
    });
});
