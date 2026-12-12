import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { buildApp } from '../src/app.js';
import { hashToken } from '../src/auth/session.js';
import { type AuthStore, createAuthStore } from '../src/auth/store.js';
import { createProviderKeys } from '../src/provider-keys/verify.js';
import { createOrgRegistry, type OrgRegistry } from '../src/orgs.js';
import { modelList, serverError, startFakeProvider, unauthorized, type FakeProvider } from '../test/fake-provider.js';
import { githubAuth, testConfig } from '../test/helpers-config.js';
import { testSecretStore } from './env-secrets-harness.js';
import { randomGithubId, testOrg, testUser } from './fixtures-accounts.js';
import { INTERRUPTION_BUDGET } from '../src/db/jobs/job-store-interruption-budget.js';
import { expireLease, recordInterruptions } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';

/**
 * A provider connection whose key the provider refused (docs/workspace.md): a run's auth refusal hands the attempt back
 * and marks it, a live check can mark or clear it, a new task naming its executor is refused, a queued task waits with
 * its attempts unchanged, and a key replacement (or a passing check) starts the queue again. The real app, org registry
 * and stores run against PostgreSQL; only the provider's HTTP is faked.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const ALICE_USER = testUser('alice');
const db = useTestDb({ max: 12, orgs: [ORG], users: [ALICE_USER] });

const OK = 200;
const CREATED = 201;
const CONFLICT = 409;
const LEASE_SECONDS = 300;
const REPO = 'rejected-owner/web';
const KEY = 'sk-ant-rejected-0123456789abcdef';
const NEW_KEY = 'sk-ant-rejected-new-0123456789abcdef';
const CONNECTIONS = '/api/provider-connections';
const REFUSAL = 'invalid x-api-key for ana@example.com';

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
        label: 'rejected',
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
              values (${org}, 'claude-code', ${`kr-${randomUUID()}`}, ${REPO}, 'main', now(), now())`;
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
    if (enabled) {
        await app?.close();
        await fake?.close();
    }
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
const launch = (who: Person, extra: object = {}) =>
    call(who, 'POST', '/api/jobs', { repo: REPO, command: 'work', ...extra });
const jobs = async () => (await orgs.for(org))!.jobs!;
const claim = async (worker: string) => (await jobs()).claim(worker, LEASE_SECONDS);
const attemptsOf = async (id: string) =>
    Number((await sql<{ attempts: number }[]>`select attempts from job where id = ${id}`)[0]!.attempts);
const stampOf = async (id: string) =>
    (
        await sql<{ at: Date | null; message: string | null }[]>`
            select key_rejected_at as at, key_rejected_message as message from provider_connection where id = ${id}
        `
    )[0]!;
const connectionOf = async (id: string) =>
    (await call(member, 'GET', CONNECTIONS)).json.connections.find((c: { id: string }) => c.id === id);
/** The run reached the provider and was refused: the hand-back the driver sends. */
const refuse = async (jobId: string, leaseToken: string, message = REFUSAL) =>
    (await jobs()).interrupt(jobId, leaseToken, {
        reason: 'the provider refused the key',
        release: true,
        providerKeyRejected: { message },
    });
/** Starts a run: its claim read the connection's key, so a refusal of it is the connection's. */
const running = async () => {
    const queued = (await launch(member)).json.id as string;
    const claimed = await claim('w1');
    expect(claimed?.id).toBe(queued);
    return { id: queued, leaseToken: claimed!.leaseToken };
};

describe.skipIf(!enabled)('a provider key the provider refused', () => {
    it('marks the connection on the run hand-back, spends no attempt and holds the task queued', async () => {
        const { connectionId } = await setup();
        const run = await running();
        expect(await attemptsOf(run.id)).toBe(1);

        expect(await refuse(run.id, run.leaseToken)).toMatchObject({ result: 'ok', status: 'queued' });

        expect(await attemptsOf(run.id)).toBe(0);
        const stamp = await stampOf(connectionId);
        expect(stamp.at).not.toBeNull();
        expect(stamp.message).not.toContain('ana@example.com');
        expect(stamp.message).toContain('invalid x-api-key');
        const listed = await connectionOf(connectionId);
        expect(listed.cantRun).toMatchObject({ reason: 'key_rejected', message: stamp.message });
        expect(listed.cantRun.rejectedAt).toEqual(expect.any(String));
        expect((await call(member, 'GET', '/api/workspace')).json.orgExecutors[0]).toMatchObject({
            cantRun: { reason: 'key_rejected' },
        });
        expect((await call(member, 'GET', '/api/workspace')).json.defaultExecutor).toEqual({
            scope: 'org',
            name: 'Claude',
            unusable: 'provider_key_rejected',
        });

        // Queued with claim_seq > 0, yet held: the 639 predicate keeps it waiting, with its reason.
        expect(await claim('w2')).toBeNull();
        const held = await (await jobs()).get(run.id);
        expect(held).toMatchObject({ status: 'queued', providerHold: { reason: 'key_rejected' } });
        expect(held?.providerHold?.message).toMatch(/^Waiting: provider Anthropic \w+ refused its key$/);
        expect(await attemptsOf(run.id)).toBe(0);
    });

    it('refuses a new task naming its executor, or taking it as the default, with 409 key_rejected', async () => {
        const { connectionId } = await setup();
        const run = await running();
        await refuse(run.id, run.leaseToken);

        for (const extra of [{ executor: 'Claude', executorScope: 'org' }, {}]) {
            const refused = await launch(member, extra);
            expect(refused.status).toBe(CONFLICT);
            expect(refused.json).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', reason: 'key_rejected' });
        }
        expect(connectionId).toBeTruthy();
    });

    it('starts the waiting task once the key is replaced, and the replacement clears the mark', async () => {
        const { connectionId } = await setup();
        const run = await running();
        await refuse(run.id, run.leaseToken);
        expect(await claim('w2')).toBeNull();

        const replaced = await call(admin, 'PUT', `${CONNECTIONS}/${connectionId}`, { key: NEW_KEY });
        expect(replaced.status).toBe(OK);
        expect(replaced.json.cantRun).toBeNull();
        expect(await stampOf(connectionId)).toEqual({ at: null, message: null });

        const claimed = await claim('w3');
        expect(claimed?.id).toBe(run.id);
        expect(claimed?.env?.ANTHROPIC_API_KEY).toBe(NEW_KEY);
        expect((await launch(member)).status).toBe(CREATED);
    });

    it('hands back free without marking when the key was replaced since the run began', async () => {
        const { connectionId } = await setup();
        const run = await running();
        await call(admin, 'PUT', `${CONNECTIONS}/${connectionId}`, { key: NEW_KEY });

        const answer = await refuse(run.id, run.leaseToken);

        expect(answer).toMatchObject({ result: 'ok', status: 'queued' });
        expect(await attemptsOf(run.id)).toBe(0);
        expect(await stampOf(connectionId)).toEqual({ at: null, message: null });
        // The next claim runs on the new key; a refusal of THAT one would mark.
        expect((await claim('w2'))?.env?.ANTHROPIC_API_KEY).toBe(NEW_KEY);
    });

    it('hands back every concurrent run for free when a revoked key is refused under several at once', async () => {
        const { connectionId } = await setup();
        const first = await running();
        const second = (await launch(member)).json.id as string;
        const claimed = await claim('w2');
        expect(claimed?.id).toBe(second);

        // Both hand-backs race on the one connection: neither deadlocks, both see the same mark.
        const answers = await Promise.all([refuse(first.id, first.leaseToken), refuse(second, claimed!.leaseToken)]);

        expect(answers).toEqual([
            { result: 'ok', status: 'queued' },
            { result: 'ok', status: 'queued' },
        ]);
        for (const id of [first.id, second]) {
            expect(await attemptsOf(id)).toBe(0);
            const [row] = await sql<{ entry: { refunded: boolean; providerKeyRejected: boolean } }[]>`
                select interruptions -> -1 as entry from job where id = ${id}
            `;
            expect(row!.entry).toMatchObject({ refunded: true, providerKeyRejected: true });
        }
        expect((await stampOf(connectionId)).at).not.toBeNull();
        expect(await claim('w3')).toBeNull();
    });

    describe('a key that did not come from the selected connection', () => {
        /** An org executor whose own config brings a key of its own (`env`), on the connection `connectionId`. */
        const ownKeyExecutor = async (connectionId: string, env: Record<string, string>) => {
            const created = await call(admin, 'POST', '/api/org/executors', {
                name: 'Own key',
                type: 'claude-code',
                config: { model: 'claude-sonnet-4-5', env },
                gateFixRounds: 3,
                runnerClass: null,
                providerConnectionId: connectionId,
            });
            expect(created.status).toBe(CREATED);
        };
        const otherConnection = async () =>
            (
                await call(admin, 'POST', CONNECTIONS, {
                    scope: 'org',
                    name: 'Other',
                    provider: 'anthropic',
                    key: NEW_KEY,
                })
            ).json.id as string;

        it.each([
            ['a pasted key', () => ({ ANTHROPIC_AUTH_TOKEN: 'sk-ant-pasted-0123456789abcdef' })],
            ['a {provider:NAME} reference to another connection', () => ({ ANTHROPIC_AUTH_TOKEN: '{provider:Other}' })],
            ['an {env:NAME} reference', () => ({ ANTHROPIC_AUTH_TOKEN: '{env:PASTED_KEY}' })],
        ])('marks no connection and hands back as an ordinary release for %s', async (_name, envOf) => {
            const { connectionId } = await setup();
            await otherConnection();
            const vars = [{ name: 'PASTED_KEY', value: 'sk-ant-env-0123456789abcdef', isSecret: true }];
            expect((await call(admin, 'PUT', '/api/env/org', { vars })).status).toBe(OK);
            await ownKeyExecutor(connectionId, envOf());
            const queued = (await launch(member, { executor: 'Own key', executorScope: 'org' })).json.id as string;
            const claimed = await claim('w1');
            expect(claimed?.id).toBe(queued);
            expect(claimed?.providerKeyFromConnection).toBe(false);

            await refuse(queued, claimed!.leaseToken);

            expect((await stampOf(connectionId)).at).toBeNull();
            const [row] = await sql<{ entry: Record<string, unknown> }[]>`
                select interruptions -> -1 as entry from job where id = ${queued}
            `;
            expect(row!.entry).not.toHaveProperty('providerKeyRejected');
            expect(await connectionOf(connectionId)).toMatchObject({ cantRun: null });
        });

        it('records the selected connection as the key source for a plain executor', async () => {
            await setup();
            const queued = (await launch(member)).json.id as string;
            const claimed = await claim('w1');
            expect(claimed?.id).toBe(queued);
            expect(claimed?.providerKeyFromConnection).toBe(true);
        });
    });

    it('never refuses a running takeover for the rejection, and the next refusal hands back again', async () => {
        await setup();
        const run = await running();
        // Another run's refusal marks the connection (the real path) while this one still runs.
        const other = (await launch(member)).json.id as string;
        const otherClaim = await claim('w-other');
        expect(otherClaim?.id).toBe(other);
        await refuse(other, otherClaim!.leaseToken);
        await expireLease(sql, run.id);

        const takeover = await claim('w2');
        expect(takeover?.id).toBe(run.id);
        expect(takeover?.executorRefusal ?? null).toBeNull();
        expect(takeover?.env?.ANTHROPIC_API_KEY).toBe(KEY);

        expect(await refuse(run.id, takeover!.leaseToken)).toMatchObject({ result: 'ok', status: 'queued' });
        expect(await claim('w3')).toBeNull();
        expect(await attemptsOf(run.id)).toBe(0);
    });

    it('keeps the original key version across a takeover: the old key’s refusal never marks the replaced key', async () => {
        const { connectionId } = await setup();
        const run = await running();
        // The key is revoked and replaced while the run's runner (holding the OLD key) lives on; its driver is lost.
        await call(admin, 'PUT', `${CONNECTIONS}/${connectionId}`, { key: NEW_KEY });
        await expireLease(sql, run.id);

        const takeover = await claim('w2');
        expect(takeover?.id).toBe(run.id);
        expect(takeover?.providerKeyFromConnection).toBe(true);
        const [recorded] = await sql<{ version: string }[]>`
            select provider_key_version as version from job where id = ${run.id}
        `;
        const [current] = await sql<{ version: string }[]>`
            select secret_version as version from provider_connection where id = ${connectionId}
        `;
        expect(recorded!.version).not.toBe(current!.version);

        // The adopted runner's next turn is refused on the old key: free, and the healthy new key is not marked.
        expect(await refuse(run.id, takeover!.leaseToken)).toMatchObject({ result: 'ok', status: 'queued' });
        expect(await attemptsOf(run.id)).toBe(0);
        expect(await stampOf(connectionId)).toEqual({ at: null, message: null });
    });

    it('marks on a refused live check, clears on a passing one, and ignores an inconclusive answer', async () => {
        const { connectionId } = await setup();
        const verify = () => call(admin, 'POST', `${CONNECTIONS}/${connectionId}/verify`);

        fake.reply('/v1/models', unauthorized);
        const refused = await verify();
        expect(refused.status).toBe(OK);
        expect(refused.json).toMatchObject({
            ok: false,
            code: 'INVALID_KEY',
            connection: { cantRun: { reason: 'key_rejected' } },
        });
        expect(refused.body).not.toContain(KEY);
        const first = await stampOf(connectionId);
        expect(first.at).not.toBeNull();

        // A 5xx proves nothing: the mark stays, as does the clear state.
        fake.reply('/v1/models', serverError);
        const inconclusive = await verify();
        expect(inconclusive.json).toMatchObject({ ok: false, connection: { cantRun: { reason: 'key_rejected' } } });
        expect((await stampOf(connectionId)).at).toEqual(first.at);

        fake.reply('/v1/models', modelList('claude-sonnet-4-5'));
        const passed = await verify();
        expect(passed.json).toMatchObject({ ok: true, connection: { cantRun: null } });
        expect(await stampOf(connectionId)).toEqual({ at: null, message: null });

        // A clean connection is not marked by a timeout-like or 5xx answer either.
        fake.reply('/v1/models', serverError);
        expect((await verify()).json).toMatchObject({ ok: false, connection: { cantRun: null } });
        expect(await stampOf(connectionId)).toEqual({ at: null, message: null });
    });

    it('starts waiting tasks when a passing check clears the mark', async () => {
        const { connectionId } = await setup();
        const run = await running();
        await refuse(run.id, run.leaseToken);
        expect(await claim('w2')).toBeNull();

        fake.reply('/v1/models', modelList('claude-sonnet-4-5'));
        expect((await call(admin, 'POST', `${CONNECTIONS}/${connectionId}/verify`)).json.ok).toBe(true);
        expect((await claim('w3'))?.id).toBe(run.id);
    });

    it("lets only an admin check an organization connection's key", async () => {
        const { connectionId } = await setup();
        fake.reply('/v1/models', unauthorized);
        const refused = await call(member, 'POST', `${CONNECTIONS}/${connectionId}/verify`);
        expect(refused.status).toBe(403);
        expect((await stampOf(connectionId)).at).toBeNull();
    });
});

const BUDGET_MESSAGE = `Budget has been exceeded! Key=${'0123456789abcdef'.repeat(4)} Current cost: 12.5, Max budget: 10.0`;
const budgetStampOf = async (id: string) =>
    (
        await sql<{ at: Date | null; message: string | null }[]>`
            select budget_exhausted_at as at, budget_exhausted_message as message from provider_connection where id = ${id}
        `
    )[0]!;
/** Stamps the connection as the hand-back of a spend refusal would. */
const spend = (id: string) =>
    sql`update provider_connection set budget_exhausted_at = now(), budget_exhausted_message = ${BUDGET_MESSAGE}
        where id = ${id}`;

describe.skipIf(!enabled)('a provider connection out of budget', () => {
    /** The run reached the provider and was refused for spend: the hand-back the driver sends. */
    const exhaust = async (jobId: string, leaseToken: string, message = BUDGET_MESSAGE) =>
        (await jobs()).interrupt(jobId, leaseToken, {
            reason: 'the provider reported the budget used up',
            release: true,
            providerBudgetExhausted: { message },
        });

    it('lists an out-of-budget connection and holds its queued task', async () => {
        const { connectionId } = await setup();
        const queued = (await launch(member)).json.id as string;
        await spend(connectionId);

        const listed = await connectionOf(connectionId);
        expect(listed.cantRun).toMatchObject({ reason: 'budget_exhausted', message: expect.any(String) });
        expect(listed.cantRun.rejectedAt).toEqual(expect.any(String));
        expect((await call(member, 'GET', '/api/workspace')).json.defaultExecutor).toEqual({
            scope: 'org',
            name: 'Claude',
            unusable: 'provider_budget_exhausted',
        });
        expect(await claim('w1')).toBeNull();
        const held = await (await jobs()).get(queued);
        expect(held).toMatchObject({ status: 'queued', providerHold: { reason: 'budget_exhausted' } });
        expect(held?.providerHold?.message).toMatch(/^Waiting: provider Anthropic \w+ is out of budget$/);
    });

    it('refuses a new task naming its executor with 409 budget_exhausted', async () => {
        const { connectionId } = await setup();
        await spend(connectionId);

        for (const extra of [{ executor: 'Claude', executorScope: 'org' }, {}]) {
            const refused = await launch(member, extra);
            expect(refused.status).toBe(CONFLICT);
            expect(refused.json).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', reason: 'budget_exhausted' });
        }
    });

    it('starts the waiting task once the key is replaced', async () => {
        const { connectionId } = await setup();
        const queued = (await launch(member)).json.id as string;
        await spend(connectionId);
        expect(await claim('w1')).toBeNull();

        const replaced = await call(admin, 'PUT', `${CONNECTIONS}/${connectionId}`, { key: NEW_KEY });
        expect(replaced.status).toBe(OK);
        expect(replaced.json.cantRun).toBeNull();
        expect(await budgetStampOf(connectionId)).toEqual({ at: null, message: null });
        expect((await claim('w2'))?.id).toBe(queued);
    });

    it('clears on a passing check and keeps the mark on an inconclusive one', async () => {
        const { connectionId } = await setup();
        await spend(connectionId);
        const verify = () => call(admin, 'POST', `${CONNECTIONS}/${connectionId}/verify`);

        fake.reply('/v1/models', serverError);
        expect((await verify()).json).toMatchObject({
            ok: false,
            connection: { cantRun: { reason: 'budget_exhausted' } },
        });
        expect((await budgetStampOf(connectionId)).at).not.toBeNull();

        fake.reply('/v1/models', modelList('claude-sonnet-4-5'));
        expect((await verify()).json).toMatchObject({ ok: true, connection: { cantRun: null } });
        expect(await budgetStampOf(connectionId)).toEqual({ at: null, message: null });
    });

    it('marks the connection on the budget hand-back, spends no attempt and holds the task', async () => {
        const { connectionId } = await setup();
        const run = await running();
        expect(await attemptsOf(run.id)).toBe(1);

        expect(await exhaust(run.id, run.leaseToken)).toMatchObject({ result: 'ok', status: 'queued' });

        expect(await attemptsOf(run.id)).toBe(0);
        const stamp = await budgetStampOf(connectionId);
        expect(stamp.at).not.toBeNull();
        expect(stamp.message).toContain('Budget has been exceeded!');
        expect(stamp.message).not.toContain('0123456789abcdef');
        expect(await stampOf(connectionId)).toEqual({ at: null, message: null });
        expect((await connectionOf(connectionId)).cantRun).toMatchObject({ reason: 'budget_exhausted' });
        expect(await claim('w2')).toBeNull();
        expect(await (await jobs()).get(run.id)).toMatchObject({
            status: 'queued',
            providerHold: { reason: 'budget_exhausted' },
        });
    });

    it('hands back free without marking a budget when the key was replaced since the run began', async () => {
        const { connectionId } = await setup();
        const run = await running();
        await call(admin, 'PUT', `${CONNECTIONS}/${connectionId}`, { key: NEW_KEY });

        expect(await exhaust(run.id, run.leaseToken)).toMatchObject({ result: 'ok', status: 'queued' });

        expect(await attemptsOf(run.id)).toBe(0);
        expect(await budgetStampOf(connectionId)).toEqual({ at: null, message: null });
    });
});

describe.skipIf(!enabled)('a provider refusal hand-back and the interruption budget', () => {
    const handBacks = {
        'a rejected key': (id: string, leaseToken: string) => refuse(id, leaseToken),
        'a used-up budget': (id: string, leaseToken: string) =>
            jobs().then((store) =>
                store.interrupt(id, leaseToken, {
                    reason: 'the provider reported the budget used up',
                    release: true,
                    providerBudgetExhausted: { message: BUDGET_MESSAGE },
                })
            ),
    } as const;

    it.each(Object.keys(handBacks) as (keyof typeof handBacks)[])(
        'does not spend the budget when %s hands a run back, so the task still recovers',
        async (kind) => {
            const { connectionId } = await setup();
            const run = await running();
            await recordInterruptions(sql, run.id, INTERRUPTION_BUDGET - 1);

            expect(await handBacks[kind](run.id, run.leaseToken)).toMatchObject({ result: 'ok', status: 'queued' });

            // The count stays one under the limit: a replaced key lets the task run, and a plain release is still accepted.
            await call(admin, 'PUT', `${CONNECTIONS}/${connectionId}`, { key: NEW_KEY });
            const again = await claim('w2');
            expect(again?.id).toBe(run.id);
            expect(
                await (await jobs()).interrupt(run.id, again!.leaseToken, {
                    reason: 'the node was drained',
                    release: true,
                })
            ).toMatchObject({ result: 'ok', status: 'queued' });
        }
    );
});
