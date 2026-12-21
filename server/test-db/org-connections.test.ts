import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { insertBot } from '../src/db/agents/agent-bot.js';
import {
    applyResolutionInTx,
    bindingsOf,
    liveOAuthConnectionsOf,
    resolveBindingsInTx,
} from '../src/db/connection-bindings.js';
import { createConnectionStore } from '../src/db/connection-store.js';
import { createCredentialResolver } from '../src/integrations/credential-resolver.js';
import { contextOfExecution } from '../src/integrations/trusted-context.js';
import { jiraScopesFor } from '@factory-ai/core/integrations';
import { createOrgConnectionStore, type OrgConnectionStore } from '../src/db/org-connections.js';
import { jiraSiteHost } from '../src/integrations/providers/jira.js';
import { createJiraServiceAccountProbe } from '../src/integrations/jira-service-account.js';
import { testSecretStore } from './env-secrets-harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { oauthConnection } from './fixtures-connections.js';
import { useTestDb } from './harness.js';

/** The organization Jira connection (196): store, SecretStore, bind rules and the runner listing, against Postgres. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const ADMIN = testUser('orgconn-admin');
const MEMBER = testUser('orgconn-member');
const OWNER = testUser('orgconn-owner');
const db = useTestDb({ orgs: [ORG], users: [ADMIN, MEMBER, OWNER] });
const EMAIL = `robot@${'example.com'}`;
const TOKEN = 'scoped-token-never-in-output';

/** A fake Atlassian: tenant info per site, `/myself` per Basic credential. `answers` is mutated per test. */
const answers = { tenant: 200, myself: 200 };
let fake: Server;
let origin = '';
let sql: Sql;

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    fake = createServer((request, response) => {
        const path = request.url ?? '';
        response.setHeader('content-type', 'application/json');
        if (path.startsWith('/_edge/tenant_info')) {
            response.writeHead(answers.tenant);
            response.end(JSON.stringify({ cloudId: 'cloud-org' }));
        } else if (path === '/ex/jira/cloud-org/rest/api/3/myself') {
            response.writeHead(answers.myself);
            response.end(JSON.stringify({ accountId: 'acc-1' }));
        } else {
            response.writeHead(404);
            response.end('{}');
        }
    });
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});

afterAll(async () => {
    if (fake) await new Promise((resolve) => fake.close(resolve));
});

const newStore = (): OrgConnectionStore =>
    createOrgConnectionStore({
        sql,
        orgId: ORG,
        ready: Promise.resolve(),
        secrets: testSecretStore(sql),
        secretLog: () => {},
        siteHostOf: jiraSiteHost,
        probe: createJiraServiceAccountProbe({ apiOrigin: origin, tenantInfoUrl: () => `${origin}/_edge/tenant_info` }),
    });

const freshSite = () => `${randomUUID().slice(0, 8)}.atlassian.net`;

/** A root thread row authored by `userId`, who is its execution user. */
async function root(userId: string): Promise<string> {
    const id = randomUUID();
    await sql`
        insert into job (org_id, id, command, root_job_id, created_by, execution_user_id)
        values (${ORG}, ${id}, 'work', ${id}, ${userId}, ${userId})
    `;
    return id;
}

const resolve = (userId: string, explicit: string[] = []) =>
    sql.begin((tx) => resolveBindingsInTx(tx, { orgId: ORG, executionUser: userId, explicit, providers: ['jira'] }));

async function createOrg(site = freshSite()) {
    // One active organization connection at a time keeps each test's default binding unambiguous.
    await sql`
        update connector_connection set status = 'disconnected', secret_ref = null, secret_version = null
        where org_id = ${ORG} and credential = 'service_account' and status = 'active'
    `;
    answers.tenant = 200;
    answers.myself = 200;
    const answer = await newStore().create({ site, email: EMAIL, token: TOKEN, actorUserId: ADMIN.id });
    if (!answer.ok) throw new Error(`create refused: ${answer.reason}`);
    return { id: answer.view.id, site };
}

const secretCount = async (): Promise<number> => {
    const [row] = await sql<{ n: number }[]>`select count(*)::int as n from secret_active`;
    return row!.n;
};

describe.skipIf(!enabled)('the organization Jira connection', () => {
    it('creates the organization connection and lists it to every member', async () => {
        const { id, site } = await createOrg();
        const [row] = await sql<Record<string, unknown>[]>`select * from connector_connection where id = ${id}`;
        expect(row).toMatchObject({
            credential: 'service_account',
            principal_user_id: null,
            grant_id: null,
            api_token: null,
            cloud_id: 'cloud-org',
            access: 'write',
            site,
        });
        expect(row!.secret_ref).toEqual(expect.any(String));
        expect(JSON.stringify(row)).not.toContain(TOKEN);
        const listed = (await createConnectionStore({ sql, orgId: ORG }).list(MEMBER.id)).find((v) => v.id === id);
        expect(listed).toMatchObject({
            ownership: 'organization',
            credential: 'service_account',
            needsReconnect: false,
            createdBy: { login: ADMIN.login },
        });
        expect(JSON.stringify(listed)).not.toContain(TOKEN);
    });

    it('refuses a rejected token or an unknown site and stores nothing', async () => {
        const site = freshSite();
        answers.tenant = 200;
        answers.myself = 401;
        expect(await newStore().create({ site, email: EMAIL, token: TOKEN, actorUserId: ADMIN.id })).toEqual({
            ok: false,
            reason: 'token-rejected',
        });
        answers.myself = 200;
        answers.tenant = 404;
        expect(await newStore().create({ site, email: EMAIL, token: TOKEN, actorUserId: ADMIN.id })).toEqual({
            ok: false,
            reason: 'site-unknown',
        });
        const rows = await sql`select id from connector_connection where org_id = ${ORG} and lower(site) = ${site}`;
        expect(rows).toHaveLength(0);
    });

    it('refuses a second organization connection for the same site', async () => {
        const { site } = await createOrg();
        const before = await secretCount();
        const second = await newStore().create({
            site: site.toUpperCase(),
            email: EMAIL,
            token: TOKEN,
            actorUserId: ADMIN.id,
        });
        expect(second).toEqual({ ok: false, reason: 'exists' });
        expect(await secretCount()).toBe(before);
    });

    it('rotates the token, clears needs-attention and retires the old secret', async () => {
        const { id } = await createOrg();
        const [old] = await sql<{ secret_ref: string }[]>`select secret_ref from connector_connection where id = ${id}`;
        await sql`update connector_connection set rejected_at = now() where id = ${id}`;
        const answer = await newStore().rotate(id, {
            email: 'rotated@example.com',
            token: 'new-token',
            actorUserId: ADMIN.id,
        });
        expect(answer.ok).toBe(true);
        const [row] = await sql<{ secret_ref: string; rejected_at: Date | null; email: string }[]>`
            select secret_ref, rejected_at, email from connector_connection where id = ${id}
        `;
        expect(row!.secret_ref).not.toBe(old!.secret_ref);
        expect(row!.rejected_at).toBeNull();
        expect(row!.email).toBe('rotated@example.com');
        const gone = await sql`select 1 from secret_active where ref = ${old!.secret_ref}`;
        expect(gone).toHaveLength(0);
        const listed = (await createConnectionStore({ sql, orgId: ORG }).list(MEMBER.id)).find((v) => v.id === id);
        expect(listed?.needsReconnect).toBe(false);
    });

    it('removes the organization connection and keeps the binding history', async () => {
        const { id } = await createOrg();
        const [old] = await sql<{ secret_ref: string }[]>`select secret_ref from connector_connection where id = ${id}`;
        const rootId = await root(MEMBER.id);
        const resolution = await resolve(MEMBER.id, [id]);
        if (!resolution.ok) throw new Error('resolve refused');
        await sql.begin((tx) =>
            applyResolutionInTx(tx, { orgId: ORG, rootJobId: rootId, addedBy: MEMBER.id, resolution })
        );
        const store = newStore();
        expect(await store.remove(id, { actorUserId: ADMIN.id })).toBe(true);
        const [row] = await sql<{ status: string; secret_ref: string | null }[]>`
            select status, secret_ref from connector_connection where id = ${id}
        `;
        expect(row).toEqual({ status: 'disconnected', secret_ref: null });
        expect(await sql`select 1 from secret_active where ref = ${old!.secret_ref}`).toHaveLength(0);
        const history = await bindingsOf(sql, ORG, rootId);
        expect(history.map((b) => [b.connectionId, b.live])).toEqual([[id, false]]);
        expect(await store.remove(id, { actorUserId: ADMIN.id })).toBe(false);
    });

    it('binds the organization connection as the fallback default and on an explicit pick', async () => {
        const { id } = await createOrg();
        const alone = await resolve(MEMBER.id);
        expect(alone.ok && alone.bindings.map((b) => [b.connectionId, b.source])).toEqual([[id, 'default']]);
        const personal = await oauthConnection(sql, ORG, OWNER.id, { site: freshSite() });
        const own = await resolve(OWNER.id);
        expect(own.ok && own.bindings.map((b) => [b.connectionId, b.source])).toEqual([[personal.id, 'default']]);
        const picked = await resolve(OWNER.id, [id]);
        expect(picked.ok && picked.bindings.map((b) => [b.connectionId, b.source])).toEqual([[id, 'explicit']]);
    });

    it('lets an agent bot bind and use the organization connection without a delegation', async () => {
        const { id } = await createOrg();
        const bot = await insertBot(sql, ORG, 'Bot');
        const rootId = randomUUID();
        await sql`
            insert into job (org_id, id, command, root_job_id, created_by, execution_user_id)
            values (${ORG}, ${rootId}, 'work', ${rootId}, ${ADMIN.id}, ${bot})
        `;
        const resolution = await resolve(bot);
        expect(resolution.ok && resolution.bindings.map((b) => b.connectionId)).toEqual([id]);
        if (!resolution.ok) throw new Error('resolve refused');
        await sql.begin((tx) =>
            applyResolutionInTx(tx, { orgId: ORG, rootJobId: rootId, addedBy: ADMIN.id, resolution })
        );
        const live = await liveOAuthConnectionsOf(sql, ORG, rootId);
        expect(live).toMatchObject([{ id, resource: 'cloud-org' }]);
    });

    it('stops offering a rejected organization connection until it is rotated', async () => {
        const { id } = await createOrg();
        await sql`update connector_connection set rejected_at = now() where id = ${id}`;
        const answer = await resolve(MEMBER.id);
        expect(answer.ok && answer.bindings).toEqual([]);
        expect(answer.ok && answer.requirements).toEqual([{ provider: 'jira', reason: 'missing' }]);
    });

    it('serves a PAT demo board: no OAuth config, default binding, listed for the runner', async () => {
        const { id } = await createOrg();
        const rootId = await root(MEMBER.id);
        const resolution = await resolve(MEMBER.id);
        if (!resolution.ok) throw new Error('resolve refused');
        expect(resolution.bindings.map((b) => [b.connectionId, b.source])).toEqual([[id, 'default']]);
        await sql.begin((tx) =>
            applyResolutionInTx(tx, { orgId: ORG, rootJobId: rootId, addedBy: MEMBER.id, resolution })
        );
        expect((await liveOAuthConnectionsOf(sql, ORG, rootId)).map((c) => c.id)).toEqual([id]);
    });

    it('resolves a Basic credential and marks only the reference it used', async () => {
        const { id } = await createOrg();
        const rootId = await root(MEMBER.id);
        const resolution = await resolve(MEMBER.id, [id]);
        if (!resolution.ok) throw new Error('resolve refused');
        await sql.begin((tx) =>
            applyResolutionInTx(tx, { orgId: ORG, rootJobId: rootId, addedBy: MEMBER.id, resolution })
        );
        const resolver = createCredentialResolver({
            sql,
            orgId: ORG,
            secrets: testSecretStore(sql),
            lineage: {
                refreshGrant: async () => ({
                    ok: false,
                    outcome: { outcome: 'unavailable', reason: 'refresh-in-progress', retryable: true },
                }),
            } as never,
        });
        const ctx = contextOfExecution({ orgId: ORG, executionUserId: MEMBER.id, jobId: rootId, attempt: 1 });
        const first = await resolver.resolveCredential(ctx, { rootJobId: rootId, connectionId: id });
        if (!first.ok) throw new Error('resolve refused');
        expect(first).toMatchObject({
            scheme: 'Basic',
            credential: {
                accessToken: Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64'),
                expiresAt: null,
                authority: { scopes: jiraScopesFor('write') },
            },
            lifecycle: { refreshable: false, revocable: false },
        });
        const rejectedAt = async () =>
            (
                await sql<{ rejected_at: Date | null }[]>`select rejected_at from connector_connection where id = ${id}`
            )[0]!.rejected_at;
        await first.markRejected!();
        expect(await rejectedAt()).not.toBeNull();
        const rotated = await newStore().rotate(id, { email: EMAIL, token: 'second-token', actorUserId: ADMIN.id });
        expect(rotated.ok).toBe(true);
        const second = await resolver.resolveCredential(ctx, { rootJobId: rootId, connectionId: id });
        expect(second.ok).toBe(true);
        await first.markRejected!();
        expect(await rejectedAt()).toBeNull();
    });
});
