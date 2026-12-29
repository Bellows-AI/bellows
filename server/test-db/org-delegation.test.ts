import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Sql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashToken } from '../src/auth/session.js';
import { type AuthStore, createAuthStore } from '../src/auth/store.js';
import { createOrgDelegation } from '../src/db/org-delegation.js';
import { createOrgRegistry } from '../src/orgs.js';
import { githubAuth, testConfig } from '../test/helpers-config.js';
import { testSecretStore } from './env-secrets-harness.js';
import { randomGithubId, testOrg } from './fixtures-accounts.js';
import { craftJob } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';

/**
 * `GET`/`PUT /api/org/delegation` (`routes/org-delegation.ts`): a member reads, an administrator writes, and a change
 * commits with its `org.delegation` audit row or not at all. A repeat of the value writes neither.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const db = useTestDb({ max: 8 });

const OK = 200;
const FORBIDDEN = 403;

interface Person {
    userId: string;
    token: string;
}

let sql: Sql;
let auth: AuthStore;
let app: FastifyInstance;
let org: string;
let admin: Person;
let member: Person;

async function personIn(orgId: string, role: 'admin' | 'member'): Promise<Person> {
    const login = `u-${randomUUID().slice(0, 8)}`;
    const caller = await auth.signIn(
        { githubUserId: randomGithubId(), login, displayName: login, avatarUrl: null },
        orgId,
        [{ id: orgId, name: orgId }]
    );
    if (role === 'admin') {
        await sql`update org_membership set role = 'admin' where org_id = ${orgId} and user_id = ${caller.user.id}`;
    } else {
        await sql`update org_membership set role = 'member' where org_id = ${orgId} and user_id = ${caller.user.id}`;
    }
    const token = `fat_${randomUUID()}`;
    await auth.createAccessToken({
        kind: 'personal',
        orgId,
        userId: caller.user.id,
        createdBy: caller.user.id,
        label: 'delegation',
        tokenHash: hashToken(token),
    });
    return { userId: caller.user.id, token };
}

beforeEach(async () => {
    if (!enabled) return;
    sql = db.sql;
    org = testOrg();
    await sql`insert into organization (id, name) values (${org}, ${org})`;
    auth = createAuthStore({ sql });
    admin = await personIn(org, 'admin');
    member = await personIn(org, 'member');
    const config = testConfig({ auth: githubAuth() });
    const orgs = createOrgRegistry({
        sql,
        ready: Promise.resolve(),
        config,
        withStores: true,
        secrets: testSecretStore(sql),
        secretLog: () => {},
    });
    app = await buildApp({ config, orgs, auth, ready: Promise.resolve(), version: '0.0.0' });
});

afterEach(async () => {
    if (enabled) await app?.close();
});

const call = (who: Person, method: 'GET' | 'PUT', payload?: unknown) =>
    app.inject({
        method,
        url: '/api/org/delegation',
        headers: { authorization: `Bearer ${who.token}` },
        ...(payload === undefined ? {} : { payload: payload as object }),
    });
const auditRows = () =>
    sql<{ actor_id: string; target: string; detail: unknown }[]>`
        select actor_id, target, detail from audit_event where org_id = ${org} and action = 'org.delegation'
    `;
const settingOf = async () =>
    (await sql<{ delegation_enabled: boolean }[]>`select delegation_enabled from organization where id = ${org}`)[0]!
        .delegation_enabled;

describe.skipIf(!enabled)('/api/org/delegation', () => {
    it('is on for an organization that never set it, and a member reads it', async () => {
        const read = await call(member, 'GET');
        expect([read.statusCode, read.json()]).toEqual([OK, { enabled: true }]);
    });

    it('a member is refused', async () => {
        expect((await call(member, 'PUT', { enabled: false })).statusCode).toBe(FORBIDDEN);
        expect(await settingOf()).toBe(true);
        expect(await auditRows()).toHaveLength(0);
    });

    it('an administrator turns it off and on, each change with its audit row', async () => {
        expect((await call(admin, 'PUT', { enabled: false })).json()).toEqual({ enabled: false });
        expect((await call(member, 'GET')).json()).toEqual({ enabled: false });
        expect((await call(admin, 'PUT', { enabled: true })).json()).toEqual({ enabled: true });
        expect(await settingOf()).toBe(true);
        const rows = await auditRows();
        expect(rows.map((row) => [row.actor_id, row.target, row.detail])).toEqual([
            [admin.userId, org, { enabled: false }],
            [admin.userId, org, { enabled: true }],
        ]);
    });

    it('a repeat of the current value writes neither the setting nor an audit row', async () => {
        await call(admin, 'PUT', { enabled: true });
        expect(await auditRows()).toHaveLength(0);
        await call(admin, 'PUT', { enabled: false });
        await call(admin, 'PUT', { enabled: false });
        expect(await auditRows()).toHaveLength(1);
    });

    it('refuses a body that is not true or false', async () => {
        for (const payload of [{}, { enabled: 'off' }, { enabled: null }]) {
            expect((await call(admin, 'PUT', payload)).statusCode).toBe(400);
        }
        expect(await settingOf()).toBe(true);
    });

    it('the change and its audit row commit together', async () => {
        // An audit write that fails rolls the setting back with it.
        await sql`create or replace function fail_delegation_audit() returns trigger language plpgsql as
            $$ begin raise exception 'audit refused'; end $$`;
        await sql.unsafe(
            `create trigger fail_delegation_audit before insert on audit_event for each row
             when (new.action = 'org.delegation' and new.org_id = '${org}') execute function fail_delegation_audit()`
        );
        try {
            await expect(createOrgDelegation({ sql, orgId: org }).set(admin.userId, false)).rejects.toThrow();
            expect(await settingOf()).toBe(true);
        } finally {
            await sql`drop trigger fail_delegation_audit on audit_event`;
            await sql`drop function fail_delegation_audit()`;
        }
    });

    it('a failed read rejects, never answers a value', async () => {
        const failing = createOrgDelegation({
            sql: (() => Promise.reject(new Error('down'))) as unknown as Sql,
            orgId: org,
        });
        await expect(failing.enabled()).rejects.toThrow('down');
        const gone = testOrg();
        const missing = createOrgDelegation({ sql, orgId: gone });
        await expect(missing.enabled()).rejects.toThrow(/could not be read/);
    });

    it('children already running go on', async () => {
        const id = await craftJob(
            { sql, org, author: admin.userId },
            { status: 'running', lease: 'live', repo: 'acme/web' }
        );
        await call(admin, 'PUT', { enabled: false });
        const [job] = await sql<{ status: string; cancel_requested_at: Date | null }[]>`
            select status, cancel_requested_at from job where org_id = ${org} and id = ${id}
        `;
        expect(job).toEqual({ status: 'running', cancel_requested_at: null });
    });
});
