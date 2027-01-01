import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import postgres from 'postgres';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { startGateway } from '../src/gateway/gateway-main.js';
import { awaitSchema } from '../src/gateway/gateway-ready.js';
import { startUpstream, testRoute } from '../test/helpers-gateway.js';
import { account, randomGithubId, testOrg } from './fixtures-accounts.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

/**
 * The real gateway process: booted from `startGateway` against the test database, a job claimed through the real
 * store, and a stubbed upstream as the outermost boundary.
 */
const enabled = Boolean(process.env.DATABASE_URL);

const ORG = testOrg();
const LEASE_SECONDS = 300;
const HEALTH_OK = 200;
const REFUSED = 401;

const db = useTestDb({ max: 8, orgs: [ORG] });

let store: ReturnType<typeof jobSlices<[typeof claimMethods, typeof workerMethods]>>;

beforeAll(() => {
    if (!enabled) return;
    store = jobSlices({ sql: db.sql, orgId: ORG }, claimMethods, workerMethods);
});

const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
        const probe = createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as { port: number };
            probe.close(() => resolve(port));
        });
    });

const key = () => randomBytes(32).toString('base64');

/** Writes a job row in the state the case needs, straight SQL, run by a member of the org. */
const craft = async (shape: { status?: 'queued' | 'running' } = {}): Promise<string> => {
    const id = randomUUID();
    const login = `gw-${randomUUID()}`;
    const userId = await account(db.sql, randomGithubId(), login);
    await db.sql`insert into org_membership (org_id, github_login, user_id) values (${ORG}, ${login}, ${userId})`;
    await db.sql`
        insert into job (org_id, id, command, status, parent_job_id, root_job_id, created_by, execution_user_id, lease_expires_at)
        values (${ORG}, ${id}, 'crafted', ${shape.status ?? 'queued'}, ${null}, ${id}, ${userId}, ${userId}, ${db.sql`now() - interval '1 second'`})
    `;
    return id;
};

describe.skipIf(!enabled)('gateway process', () => {
    it('relays a request for a live claim and refuses the token once the attempt settles', async () => {
        const upstream = await startUpstream((_request, response) => response.end('upstream says hi'));
        await craft({ status: 'queued' });
        const claim = await store.claim('w1', LEASE_SECONDS);
        if (!claim) throw new Error('no claim');
        const port = await freePort();
        const env = {
            DATABASE_URL: db.url as string,
            HOST: '127.0.0.1',
            PORT: String(port),
            SECRETS_BACKEND: 'database',
            SECRETS_DATA_KEYS: `k1:${key()}`,
            SECRETS_ACTIVE_KEY_ID: 'k1',
            SECRETS_OPERATION_KEY: key(),
            SECRETS_FINGERPRINT_KEY: key(),
        };
        const { close } = await startGateway({ env, routes: [testRoute('anthropic', upstream.url)] });
        const base = `http://127.0.0.1:${port}`;
        const ask = () =>
            fetch(`${base}/anthropic/v1/ping`, { headers: { 'x-factory-gateway-token': claim.gatewayToken } });
        try {
            const live = await ask();
            expect(live.status).toBe(HEALTH_OK);
            expect(await live.text()).toBe('upstream says hi');
            expect(upstream.requests[0]?.headers['x-test-credential']).toBeDefined();
            expect((await fetch(`${base}/healthz`)).status).toBe(HEALTH_OK);
            expect((await fetch(`${base}/readyz`)).status).toBe(HEALTH_OK);

            await store.complete(claim.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
            expect((await ask()).status).toBe(REFUSED);
            expect((await fetch(`${base}/healthz`)).status).toBe(HEALTH_OK);
            expect((await fetch(`${base}/readyz`)).status).toBe(HEALTH_OK);
        } finally {
            await close();
            await upstream.close();
        }
    });
});

describe.skipIf(!enabled)('gateway readiness', () => {
    it('stays unready until job.access and organization.delegation_enabled exist', async () => {
        const schema = `gw_ready_${randomUUID().replaceAll('-', '')}`;
        await db.sql.unsafe(`create schema ${schema}`);
        const old = postgres(db.url as string, { max: 1, connection: { search_path: schema }, onnotice: () => {} });
        const retries: unknown[] = [];
        try {
            await old.unsafe(
                'create table gateway_token (token_hash text); create table job (id uuid); create table organization (id text)'
            );
            let ready = false;
            const waiting = awaitSchema(old, { retryMs: 5, onRetry: (error) => retries.push(error) });
            const landed = waiting.ready.then(() => (ready = true));
            await vi.waitFor(() => expect(retries.length).toBeGreaterThan(1));
            expect(ready).toBe(false);
            expect(String(retries[0])).toContain('access');
            const retries0 = retries.length;
            await old.unsafe("alter table job add column access text not null default 'write'");
            await vi.waitFor(() => expect(retries.length).toBeGreaterThan(retries0 + 1));
            expect(ready).toBe(false);
            expect(String(retries.at(-1))).toContain('delegation_enabled');
            await old.unsafe('alter table organization add column delegation_enabled boolean not null default true');
            await landed;
        } finally {
            await old.end();
            await db.sql.unsafe(`drop schema ${schema} cascade`);
        }
    });
});
