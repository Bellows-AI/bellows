import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createAuthStore } from '../src/auth/store.js';
import { type AttemptOfLease, createAttemptOfLease } from '../src/db/attempt-of-lease.js';
import { createConnectionGrants } from '../src/db/connection-grants.js';
import { liveOAuthConnectionsOf } from '../src/db/connection-bindings.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { GrantPayload } from '../src/integrations/grant-credentials.js';
import { createOrgRegistry } from '../src/orgs.js';
import { githubAuth, testConfig } from '../test/helpers-config.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { legacyConnection } from './fixtures-connections.js';
import { expireLease } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { attachJira, bindConnections, lineageHarness, seedGrantSecret } from './integration-store-faults.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, claimMethods, runControlMethods, titleMethods);

/**
 * The runner's connection list (docs/connections.md) on a real database: a real attempt's pair and its bound
 * connections. The route's offline contract is server/test/routes.operation-receipts.test.ts; the gateway's use of a
 * connection is server/test-db/gateway-connections.test.ts.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER_ORG = testOrg();
const ALICE = testUser('broker-alice');
const BOB = testUser('broker-bob');
const OTHER_ALICE = testUser('broker-other-org');
const LEASE_SECONDS = 300;
const REPO = 'acme/widgets';
const SEED_TOKEN = 'access-seed-secret';
const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const _HTTP_CONFLICT = 409;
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
    attempt?: (real: AttemptOfLease) => AttemptOfLease;
}

let apps: FastifyInstance[] = [];
afterEach(async () => {
    for (const app of apps) await app.close();
    apps = [];
});

/** A real running attempt of `user`'s, its thread root bound to one of the user's own connections, and an app over it. */
async function rig(options: RigOptions = {}) {
    const sql = db.sql;
    const org = options.org ?? ORG;
    const user = options.user ?? ALICE;
    const scopes = options.scopes ?? ['fake:read'];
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
    await seedGrantSecret(sql, h.open(), attached.grant, payload(scopes));
    await bindConnections(sql, { orgId: org, rootJobId: created.id, userId: user.id }, [attached.connectionId]);
    const claim = (await jobs.claim('w1', LEASE_SECONDS)) as Claim;
    expect(claim.id).toBe(created.id);

    const real = createAttemptOfLease({ sql });
    const lines: string[] = [];
    const ready = Promise.resolve();
    const config = testConfig({ auth: githubAuth() });
    const app = await buildApp({
        config,
        orgs: createOrgRegistry({ sql, ready, config, withStores: false }),
        auth: createAuthStore({ sql, ready }),
        attemptOfLease: options.attempt ? options.attempt(real) : real,
        connectionListing: {
            connectionsOf: (orgId, rootJobId) => liveOAuthConnectionsOf(sql, orgId, rootJobId),
            apiBaseOf: (provider, resource) =>
                provider === 'jira' ? `https://api.example.test/ex/jira/${resource}` : null,
        },
        ready,
        version: '0.0.0',
        logger: { level: 'trace', stream: { write: (line: string) => lines.push(line) } },
    });
    apps.push(app);

    return {
        sql,
        app,
        lines,
        jobs,
        claim,
        rootId: created.id,
        grant: attached.grant,
        connectionId: attached.connectionId,
        cloudId,
        list: (pair: { id: string; leaseToken: string }) =>
            app.inject({
                method: 'GET',
                url: `/api/jobs/${pair.id}/credentials/connections`,
                headers: { 'x-factory-job-id': pair.id, 'x-factory-job-lease-token': pair.leaseToken },
            }),
    };
}

describe.skipIf(!enabled)('the managed-connection gateway — on a real attempt', () => {
    // a lapsed lease or the pair one claim back, on a task that still runs, is transient.
    it('answers 503 LEASE_PENDING to a lapsed or superseded pair on the list route', async () => {
        const r = await rig();
        const held = { id: r.claim.id, leaseToken: r.claim.leaseToken };
        expect((await r.list(held)).statusCode).toBe(HTTP_OK);
        await expireLease(r.sql, r.claim.id);
        const lapsed = await r.list(held);
        expect(lapsed.statusCode).toBe(HTTP_UNAVAILABLE);
        expect(lapsed.headers['retry-after']).toBe('1');
        expect(lapsed.json()).toMatchObject({ code: 'LEASE_PENDING', retryable: true });
        const second = (await r.jobs.claim('w2', LEASE_SECONDS)) as Claim;
        expect(second.id).toBe(r.claim.id);
        const stale = await r.list(held);
        expect(stale.statusCode).toBe(HTTP_UNAVAILABLE);
        expect(stale.json().code).toBe('LEASE_PENDING');
        expect((await r.list({ id: second.id, leaseToken: second.leaseToken })).statusCode).toBe(HTTP_OK);
    });

    /** The list route answers the held pair LEASE_PENDING. */
    const expectHeldPending = async (r: Awaited<ReturnType<typeof rig>>) => {
        const res = await r.list({ id: r.claim.id, leaseToken: r.claim.leaseToken });
        expect(res.statusCode).toBe(HTTP_UNAVAILABLE);
        expect(res.json()).toMatchObject({ code: 'LEASE_PENDING', retryable: true });
    };

    // RED before the fix: the pair a drained driver handed back was a terminal 403, in the gap and after it.
    it('answers 503 LEASE_PENDING to a handed-back pair before and after the re-claim, and 200 to the new pair', async () => {
        const r = await rig();
        expect(
            await r.jobs.interrupt(r.claim.id, r.claim.leaseToken, {
                reason: 'the driver was drained',
                release: true,
                nodeLoss: true,
            })
        ).toMatchObject({ result: 'ok', status: 'queued' });
        await expectHeldPending(r);
        const next = (await r.jobs.claim('w2', LEASE_SECONDS)) as Claim;
        expect(next.id).toBe(r.claim.id);
        await expectHeldPending(r);
        expect((await r.list({ id: next.id, leaseToken: next.leaseToken })).statusCode).toBe(HTTP_OK);
    });

    // RED before the fix: only one claim back was kept.
    it('answers 503 LEASE_PENDING to the pair two claims back', async () => {
        const r = await rig();
        for (const worker of ['w2', 'w3']) {
            await expireLease(r.sql, r.claim.id);
            expect(((await r.jobs.claim(worker, LEASE_SECONDS)) as Claim).id).toBe(r.claim.id);
        }
        await expectHeldPending(r);
    });

    it.each<{ name: string; settle: (r: Awaited<ReturnType<typeof rig>>) => Promise<unknown> }>([
        {
            name: 'a cancelled task',
            settle: (r) => r.sql`update job set cancel_requested_at = now() where id = ${r.claim.id}`,
        },
        {
            name: 'a finished task',
            settle: (r) => r.sql`update job set status = 'succeeded', finished_at = now() where id = ${r.claim.id}`,
        },
        {
            name: 'a task whose execution user is no longer a member',
            settle: (r) => r.sql`delete from org_membership where org_id = ${ORG} and user_id = ${ALICE.id}`,
        },
        {
            name: 'a reviewer row',
            settle: (r) => r.sql`
                update job set review_of = ${randomUUID()}, review_key = 'k', review_profile = 'security',
                               review_spec = ${r.sql.json({ name: 'security' })}, review_revision = 'abc',
                               review_ref = 'refs/factory/review/x'
                where id = ${r.claim.id}`,
        },
    ])('F1: lists for a running attempt and, with no grace, refuses $name', async ({ settle }) => {
        const r = await rig();
        const pair = { id: r.claim.id, leaseToken: r.claim.leaseToken };
        expect((await r.list(pair)).statusCode).toBe(HTTP_OK);
        await settle(r);
        const after = await r.list(pair);
        expect(after.statusCode).toBe(HTTP_FORBIDDEN);
        expect(after.json().code).toBe('CONNECTION_NOT_AUTHORIZED');
    });

    it("lists the root's live OAuth bindings with apiBase and no token or account id, re-read on every call", async () => {
        const r = await rig();
        const pair = { id: r.claim.id, leaseToken: r.claim.leaseToken };
        const first = await r.list(pair);
        expect(first.statusCode).toBe(HTTP_OK);
        expect(first.headers['cache-control']).toBe('no-store');
        expect(first.json()).toEqual({
            connections: [
                {
                    id: r.connectionId,
                    provider: 'jira',
                    site: 'example.atlassian.net',
                    resource: r.cloudId,
                    access: 'read',
                    apiBase: `https://api.example.test/ex/jira/${r.cloudId}`,
                },
            ],
        });
        expect(first.body).not.toContain(SEED_TOKEN);

        // A binding added after the first read appears on the next one.
        const second = await attachJira(createConnectionGrants({ sql: r.sql, orgId: ORG }), ALICE.id, {
            externalAccountId: `acct-${randomUUID()}`,
            cloudId: `cloud-${randomUUID()}`,
        });
        await bindConnections(r.sql, { orgId: ORG, rootJobId: r.rootId, userId: ALICE.id }, [second.connectionId]);
        const ids = ((await r.list(pair)).json().connections as { id: string }[]).map((c) => c.id);
        expect(ids.sort()).toEqual([r.connectionId, second.connectionId].sort());

        // A disconnected one is absent.
        await r.sql`update connector_connection set status = 'disconnected' where id = ${second.connectionId}`;
        const after = ((await r.list(pair)).json().connections as { id: string }[]).map((c) => c.id);
        expect(after).toEqual([r.connectionId]);
        expect(JSON.stringify(after)).not.toContain('acct-');
    });

    it("does not list a legacy API-token binding, nor another root's", async () => {
        const r = await rig();
        const other = await rig({ user: BOB });
        const legacy = { id: await legacyConnection(r.sql, ORG, ALICE.id) };
        await bindConnections(r.sql, { orgId: ORG, rootJobId: r.rootId, userId: ALICE.id }, [legacy.id]).catch(
            () => {}
        );
        const ids = (
            (await r.list({ id: r.claim.id, leaseToken: r.claim.leaseToken })).json().connections as { id: string }[]
        ).map((c) => c.id);
        expect(ids).toEqual([r.connectionId]);
        expect(ids).not.toContain(other.connectionId);
    });

    it('a lease query that throws on the list is 503, not 403', async () => {
        const down = await rig({
            attempt: () => async () => {
                throw new Error('db down');
            },
        });
        const res = await down.list({ id: down.claim.id, leaseToken: down.claim.leaseToken });
        expect(res.statusCode).toBe(HTTP_UNAVAILABLE);
    });

    // A lapse on a running task is pending (503); a terminal refusal, here a stopped attempt, stays 403.
    it('a lease refusal on the list is 403', async () => {
        const r = await rig();
        await r.sql`update job set cancel_requested_at = now() where id = ${r.claim.id}`;
        await expireLease(r.sql, r.claim.id);
        expect((await r.list({ id: r.claim.id, leaseToken: r.claim.leaseToken })).statusCode).toBe(HTTP_FORBIDDEN);
    });

    it('a lease query that throws is 503, not 403', async () => {
        let thrown = false;
        const r = await rig({
            attempt: (real) => async (jobId, leaseToken) => {
                if (!thrown) {
                    thrown = true;
                    throw new Error('connection terminated');
                }
                return real(jobId, leaseToken);
            },
        });
        const pair = { id: r.claim.id, leaseToken: r.claim.leaseToken };
        const first = await r.list(pair);
        expect(first.statusCode).toBe(HTTP_UNAVAILABLE);
        expect(first.json()).toMatchObject({ code: 'UNAVAILABLE', retryable: true });
        expect((await r.list(pair)).statusCode).toBe(HTTP_OK);
    });
});
