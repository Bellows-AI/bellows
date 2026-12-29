import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { beforeEach, describe, expect, it } from 'vitest';
import { createOrgDelegation } from '../src/db/org-delegation.js';
import { testOrg } from './fixtures-accounts.js';
import { useTestDb } from './harness.js';

/**
 * The organization's delegation setting (`db/org-delegation.ts`): a change commits with its `org.delegation` audit row
 * or not at all, a repeat of the value writes neither, and an unreadable setting rejects. Imports only the store, so a
 * change elsewhere does not select this suite; the routes' cases are in `audit-log.test.ts`.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const db = useTestDb({ max: 4 });

let sql: Sql;
let org: string;
const actor = randomUUID();

beforeEach(async () => {
    if (!enabled) return;
    sql = db.sql;
    org = testOrg();
    await sql`insert into organization (id, name) values (${org}, ${org})`;
});

const auditRows = () =>
    sql<{ actor_id: string; target: string; detail: unknown }[]>`
        select actor_id, target, detail from audit_event where org_id = ${org} and action = 'org.delegation' order by at, id
    `;
const settingOf = async () =>
    (await sql<{ delegation_enabled: boolean }[]>`select delegation_enabled from organization where id = ${org}`)[0]!
        .delegation_enabled;

describe.skipIf(!enabled)('the delegation setting store', () => {
    it('is on for an organization that never set it', async () => {
        expect(await createOrgDelegation({ sql, orgId: org }).enabled()).toBe(true);
    });

    it('turns off and on, each change with its audit row', async () => {
        const store = createOrgDelegation({ sql, orgId: org });
        expect(await store.set(actor, false)).toEqual({ enabled: false, changed: true });
        expect(await store.enabled()).toBe(false);
        expect(await store.set(actor, true)).toEqual({ enabled: true, changed: true });
        const rows = await auditRows();
        expect(rows.map((row) => [row.actor_id, row.target, row.detail])).toEqual([
            [actor, org, { enabled: false }],
            [actor, org, { enabled: true }],
        ]);
    });

    it('a repeat of the current value writes neither the setting nor an audit row', async () => {
        const store = createOrgDelegation({ sql, orgId: org });
        expect(await store.set(actor, true)).toEqual({ enabled: true, changed: false });
        expect(await auditRows()).toHaveLength(0);
        await store.set(actor, false);
        expect(await store.set(actor, false)).toEqual({ enabled: false, changed: false });
        expect(await auditRows()).toHaveLength(1);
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
            await expect(createOrgDelegation({ sql, orgId: org }).set(actor, false)).rejects.toThrow();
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
        const missing = createOrgDelegation({ sql, orgId: testOrg() });
        await expect(missing.enabled()).rejects.toThrow(/could not be read/);
    });
});
