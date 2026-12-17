import { randomUUID } from 'node:crypto';
import { logs } from '@opentelemetry/api';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createAttemptOfGatewayToken } from '../src/db/attempt-of-gateway-token.js';
import { createConnectionGrants } from '../src/db/connection-grants.js';
import { createConnectionStore } from '../src/db/connection-store.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { buildGatewayApp } from '../src/gateway/gateway-app.js';
import { jiraRoute } from '../src/gateway/routes/jira.js';
import type { GrantPayload } from '../src/integrations/grant-credentials.js';
import { createIntegrationRuntime } from '../src/integrations/integration-recovery.js';
import type { SecretStore } from '../src/secrets/secret-store.js';
import { GATEWAY_TEST_CONFIG, startUpstream } from '../test/helpers-gateway.js';
import { captureLogs } from '../test/helpers-log.js';
import { createFakeOAuth } from '../test/integrations-fake-provider.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { legacyConnection } from './fixtures-connections.js';
import { expireLease } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { attachJira, bindConnections, lineageHarness, seedGrantSecret, spied } from './integration-store-faults.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, claimMethods, runControlMethods, titleMethods);

/**
 * The gateway's Jira route (docs/gateway-connections.md) on a real database: a real claim's gateway token through the
 * real verifier, the real resolver and lineage, the fake OAuth provider's hooks and a local upstream. The offline
 * contract is server/test/gateway.connection-routes.test.ts.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER_ORG = testOrg();
const ALICE = testUser('gateway-alice');
const BOB = testUser('gateway-bob');
const OTHER_ALICE = testUser('gateway-other-org');
const LEASE_SECONDS = 300;
const REPO = 'acme/widgets';
const SEED_TOKEN = 'access-seed-secret';
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;

const db = useTestDb({ orgs: [ORG, OTHER_ORG], users: [ALICE, BOB, OTHER_ALICE], max: 8 });

const payload = (scopes: string[], over: Partial<GrantPayload> = {}): GrantPayload => ({
    accessToken: SEED_TOKEN,
    accessExpiresAt: Date.now() + 3_600_000,
    refreshToken: 'refresh-0',
    authority: { scopes },
    ...over,
});

interface RigOptions {
    org?: string;
    user?: { id: string; login: string };
    scopes?: string[];
    payload?: Partial<GrantPayload>;
    secrets?: (store: SecretStore) => SecretStore;
}

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    logs.disable();
});

/** A real running attempt of `user`'s, its thread root bound to one of the user's own connections, behind the real gateway. */
async function rig(options: RigOptions = {}) {
    const sql = db.sql;
    const org = options.org ?? ORG;
    const user = options.user ?? ALICE;
    const scopes = options.scopes ?? ['read:jira-work'];
    await sql`insert into org_membership (org_id, github_login, user_id) values (${org}, ${user.login}, ${user.id})
        on conflict do nothing`;
    const jobs = jobStoreOf({ sql, orgId: org });
    const created = await jobs.create('work the ticket', user.id, { repo: REPO, executor: null });
    if (typeof created === 'string') throw new Error(`create refused: ${created}`);
    const cloudId = `cloud-${randomUUID()}`;
    const attached = await attachJira(createConnectionGrants({ sql, orgId: org }), user.id, {
        externalAccountId: `acct-${randomUUID()}`,
        cloudId,
        scopes,
    });
    const h = lineageHarness(sql);
    const seed = await seedGrantSecret(sql, h.open(), attached.grant, payload(scopes, options.payload));
    await bindConnections(sql, { orgId: org, rootJobId: created.id, userId: user.id }, [attached.connectionId]);
    const claim = (await jobs.claim('w1', LEASE_SECONDS)) as Claim;
    expect(claim.id).toBe(created.id);

    const fake = createFakeOAuth();
    fake.nextAuthority = { scopes: ['read:jira-work'] };
    const spy = spied(options.secrets ? options.secrets(h.open()) : h.open());
    const runtime = createIntegrationRuntime({
        sql,
        crossOrgSql: sql,
        secrets: spy.store,
        providers: (provider) => (provider === 'jira' ? fake.hooks : undefined),
        clients: () => undefined,
        callbackOrigin: null,
        timing: { retryDelayMs: 0 },
    });
    const upstream = await startUpstream((_request, response) => {
        response.writeHead(HTTP_OK, { 'content-type': 'application/json' });
        response.end('{"key":"ABC-1"}');
    });
    const logCapture = captureLogs();
    const app: FastifyInstance = await buildGatewayApp({
        routes: [jiraRoute],
        attemptOfGatewayToken: createAttemptOfGatewayToken({ sql, ready: Promise.resolve() }),
        routeDeps: {
            sql,
            secrets: spy.store,
            log: logCapture.logger,
            config: GATEWAY_TEST_CONFIG,
            integrations: {
                resolverOf: runtime.resolverOf,
                apiBaseOf: (provider, resource) =>
                    provider === 'jira' ? `${upstream.url}/ex/jira/${resource}/rest/api/3` : null,
            },
        },
        ready: Promise.resolve(),
        relay: { headersTimeoutMs: 2000, idleTimeoutMs: 2000, fetchImpl: fetch },
        loggerInstance: logCapture.logger,
    });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    closers.push(
        () => app.close(),
        () => upstream.close()
    );

    const askWith = (token: string, connectionId: string = attached.connectionId) =>
        fetch(`${address}/jira/${connectionId}/ex/jira/${cloudId}/rest/api/3/issue/ABC-1`, {
            headers: { 'x-factory-gateway-token': token, 'x-factory-operation': 'getIssue' },
        });
    return {
        sql,
        fake,
        runtime,
        jobs,
        claim,
        upstream,
        logs: logCapture,
        rootId: created.id,
        grant: attached.grant,
        connectionId: attached.connectionId,
        cloudId,
        ref: seed.ref,
        askWith,
    };
}

type Rig = Awaited<ReturnType<typeof rig>>;

/** The status and the closed code of an answer, with the body checked for the seeded token. */
const answerOf = async (response: Response) => {
    const text = await response.text();
    expect(text).not.toContain(SEED_TOKEN);
    expect(text).not.toContain('access-1');
    return { status: response.status, code: (JSON.parse(text) as { code?: string }).code, text };
};

describe.skipIf(!enabled)('the gateway Jira route — on a real attempt', () => {
    it('sends the bound token upstream and refreshes an expired one', async () => {
        const fresh = await rig();
        expect((await fresh.askWith(fresh.claim.gatewayToken)).status).toBe(HTTP_OK);
        expect(fresh.upstream.requests[0]?.headers.authorization).toBe(`Bearer ${SEED_TOKEN}`);
        expect(fresh.logs.everything()).not.toContain(SEED_TOKEN);

        const expired = await rig({ payload: { accessExpiresAt: Date.now() - 1000 } });
        expect((await expired.askWith(expired.claim.gatewayToken)).status).toBe(HTTP_OK);
        expect(expired.fake.refreshCalls).toBe(1);
        const refreshed = expired.fake.issued[0]?.accessToken as string;
        expect(expired.upstream.requests[0]?.headers.authorization).toBe(`Bearer ${refreshed}`);
        expect(expired.logs.everything()).not.toContain(SEED_TOKEN);
        expect(expired.logs.everything()).not.toContain(refreshed);
    });

    it('refuses a connection the attempt may not use', async () => {
        const refused: { name: string; r: Rig; answer: Promise<Response>; statuses: number[]; codes: string[] }[] = [];
        const required = { statuses: [HTTP_CONFLICT], codes: ['INTEGRATION_REQUIRED'] };
        const either = {
            statuses: [HTTP_FORBIDDEN, HTTP_CONFLICT],
            codes: ['CONNECTION_NOT_AUTHORIZED', 'INTEGRATION_REQUIRED'],
        };

        const mine = await rig();
        const theirs = await rig({ org: OTHER_ORG, user: OTHER_ALICE });
        refused.push({
            name: "another org's attempt",
            r: mine,
            answer: theirs.askWith(theirs.claim.gatewayToken, mine.connectionId),
            ...either,
        });

        const alice = await rig();
        const bob = await rig({ user: BOB });
        refused.push({
            name: "another user's connection",
            r: alice,
            answer: bob.askWith(bob.claim.gatewayToken, alice.connectionId),
            ...either,
        });

        const disconnected = await rig();
        await createConnectionStore({ sql: disconnected.sql, orgId: ORG }).disconnect(disconnected.connectionId, {
            userId: ALICE.id,
        });
        refused.push({
            name: 'a disconnected connection',
            r: disconnected,
            answer: disconnected.askWith(disconnected.claim.gatewayToken),
            ...required,
        });

        const unbound = await rig();
        await unbound.sql`delete from job_connection_binding where root_job_id = ${unbound.rootId}`;
        refused.push({
            name: 'an unbound connection',
            r: unbound,
            answer: unbound.askWith(unbound.claim.gatewayToken),
            ...required,
        });

        const broadened = await rig();
        const lineage = broadened.runtime.lineageOf(ORG);
        const claim = await lineage.claimLineage(broadened.grant.id, 'reconsent', { rotates: false });
        if (!claim.ok) throw new Error(claim.reason);
        const committed = await lineage.commitLineage(claim.claim, payload(['read:jira-work', 'write:jira-work']));
        expect(committed).toMatchObject({ ok: true });
        refused.push({
            name: 'a broadened grant',
            r: broadened,
            answer: broadened.askWith(broadened.claim.gatewayToken),
            statuses: [HTTP_FORBIDDEN],
            codes: ['CONNECTION_NOT_AUTHORIZED'],
        });

        for (const { name, r, answer, statuses, codes } of refused) {
            const { status, code } = await answerOf(await answer);
            expect(statuses, name).toContain(status);
            expect(codes, name).toContain(code);
            expect(r.upstream.requests, name).toHaveLength(0);
        }
    });

    it('answers an outage as 503 and stops serving a settled, lapsed or superseded attempt', async () => {
        const outage = await rig({
            secrets: (store) => ({
                ...store,
                readActive: async () => {
                    throw new Error('store down');
                },
            }),
        });
        const down = await outage.askWith(outage.claim.gatewayToken);
        expect(down.status).toBe(HTTP_UNAVAILABLE);
        expect(down.headers.get('retry-after')).toBe('1');
        expect((await answerOf(down)).code).toBe('UNAVAILABLE');

        const cancelled = await rig();
        await cancelled.sql`update job set cancel_requested_at = now() where id = ${cancelled.claim.id}`;
        expect(await answerOf(await cancelled.askWith(cancelled.claim.gatewayToken))).toMatchObject({
            status: HTTP_UNAUTHORIZED,
            code: 'UNAUTHENTICATED',
        });
        expect(cancelled.upstream.requests).toHaveLength(0);

        const lapsed = await rig();
        await expireLease(lapsed.sql, lapsed.claim.id);
        const pending = await lapsed.askWith(lapsed.claim.gatewayToken);
        expect(pending.status).toBe(HTTP_UNAVAILABLE);
        expect(pending.headers.get('retry-after')).toBe('1');
        expect((await answerOf(pending)).code).toBe('LEASE_PENDING');

        const second = (await lapsed.jobs.claim('w2', LEASE_SECONDS)) as Claim;
        expect(second.id).toBe(lapsed.claim.id);
        expect((await lapsed.askWith(lapsed.claim.gatewayToken)).status).toBe(HTTP_UNAUTHORIZED);
        expect((await lapsed.askWith(second.gatewayToken)).status).toBe(HTTP_OK);
        expect(lapsed.upstream.requests).toHaveLength(1);
    });

    it('refuses an org-owned (legacy) connection in a worker', async () => {
        const r = await rig();
        const orgWide = { id: await legacyConnection(r.sql, ORG, null) };
        // The bind itself refuses a legacy row; the gateway must refuse it too, bound or not.
        await bindConnections(r.sql, { orgId: ORG, rootJobId: r.rootId, userId: ALICE.id }, [orgWide.id]).catch(
            () => {}
        );
        const res = await r.askWith(r.claim.gatewayToken, orgWide.id);
        const text = await res.text();
        expect([HTTP_FORBIDDEN, HTTP_CONFLICT]).toContain(res.status);
        expect(JSON.parse(text).code).toBeDefined();
        expect(r.upstream.requests).toHaveLength(0);
        expect(text).not.toContain('legacy-secret-token');
    });
});
