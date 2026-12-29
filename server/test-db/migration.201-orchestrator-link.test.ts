import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { assertTestDatabase } from './harness.js';

/** 201 keeps the link of a task started by a task: the parent row cannot go while a child stays. */
const url = process.env.DATABASE_URL;
if (url) assertTestDatabase(url);
const enabled = Boolean(url);

const VERSION = '201_orchestrator_link_kept.sql';
const DIR = new URL('../migrations/', import.meta.url);
const migration = (name: string): string => readFileSync(new URL(name, DIR), 'utf8');

let admin: Sql;
let pool: Sql;
let schema: string;

const id = () => randomUUID();
const orgOf = () => `o${randomUUID().replaceAll('-', '').slice(0, 30)}`;
const earlierOrg = orgOf();
const heldOrg = orgOf();
const purgedOrg = orgOf();
const clearedChild = id();

const insertJob = (org: string, job: string, parent: string | null = null) =>
    pool`insert into job (org_id, id, root_job_id, orchestrator_root_job_id, command)
         values (${org}, ${job}, ${job}, ${parent}, 'work')`;
const linkOf = async (org: string, job: string) =>
    (
        await pool<{ p: string | null }[]>`
        select orchestrator_root_job_id as p from job where org_id = ${org} and id = ${job}`
    )[0]?.p;

beforeAll(async () => {
    if (!enabled) return;
    admin = postgres(url as string, { max: 1, onnotice: () => {} });
    schema = `mig_${randomUUID().replaceAll('-', '')}`;
    await admin.unsafe(`create schema ${schema}`);
    pool = postgres(url as string, { max: 2, onnotice: () => {}, connection: { search_path: schema } });
    const earlier = readdirSync(DIR)
        .filter((name) => name.endsWith('.sql') && !name.endsWith('.repeatable.sql') && name < VERSION)
        .sort();
    for (const name of earlier) await pool.unsafe(migration(name));
    for (const org of [earlierOrg, heldOrg, purgedOrg]) {
        await pool`insert into organization (id, name) values (${org}, ${org})`;
    }
    // Under the old constraint a parent's deletion cleared the child's link.
    const parent = id();
    await insertJob(earlierOrg, parent);
    await insertJob(earlierOrg, clearedChild, parent);
    await pool`delete from job where org_id = ${earlierOrg} and id = ${parent}`;
    await pool.unsafe(migration(VERSION));
});

afterAll(async () => {
    if (!enabled) return;
    await pool.end();
    await admin.unsafe(`drop schema ${schema} cascade`);
    await admin.end();
});

describe.runIf(enabled)('201: a task keeps what it started', () => {
    it('deleting a parent with a child is refused, and both stay', async () => {
        const parent = id();
        const child = id();
        await insertJob(heldOrg, parent);
        await insertJob(heldOrg, child, parent);
        await expect(pool`delete from job where org_id = ${heldOrg} and id = ${parent}`).rejects.toMatchObject({
            code: '23503',
        });
        expect(await linkOf(heldOrg, child)).toBe(parent);
        // Child first, then the parent: the order the retention pass takes.
        await pool`delete from job where org_id = ${heldOrg} and id = ${child}`;
        await pool`delete from job where org_id = ${heldOrg} and id = ${parent}`;
        expect(await pool`select 1 from job where org_id = ${heldOrg}`).toHaveLength(0);
    });

    it('a link cleared earlier stays null', async () => {
        expect(await linkOf(earlierOrg, clearedChild)).toBeNull();
        const [constraint] = await pool<{ validated: boolean }[]>`
            select convalidated as validated from pg_constraint where conname = 'job_orchestrator_fk'
              and connamespace = ${schema}::regnamespace`;
        expect(constraint?.validated).toBe(true);
    });

    it('purging the organization still works', async () => {
        const parent = id();
        await insertJob(purgedOrg, parent);
        await insertJob(purgedOrg, id(), parent);
        await pool`delete from organization where id = ${purgedOrg}`;
        expect(await pool`select 1 from job where org_id = ${purgedOrg}`).toHaveLength(0);
    });

    it('applies twice', async () => {
        await pool.unsafe(migration(VERSION));
        expect(await linkOf(earlierOrg, clearedChild)).toBeNull();
    });
});
