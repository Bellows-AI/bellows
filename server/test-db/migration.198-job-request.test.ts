import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres, { type Sql } from 'postgres';
import { requestIdFragment } from '../src/db/jobs/job-store-sql-fragments.js';
import { assertTestDatabase } from './harness.js';

/** 198 adds the request a run belongs to and the task that asked for it: two nullable columns, no row rewritten. */
const url = process.env.DATABASE_URL;
if (url) assertTestDatabase(url);
const enabled = Boolean(url);

const VERSION = '198_job_request.sql';
const DIR = new URL('../migrations/', import.meta.url);
const migration = (name: string): string => readFileSync(new URL(name, DIR), 'utf8');

let admin: Sql;
let pool: Sql;
let schema: string;

const org = `o${randomUUID().replaceAll('-', '').slice(0, 30)}`;
const root = randomUUID();
const followUp = randomUUID();

/** Every column of the seeded rows but the two 198 adds. */
const seededRows = async (): Promise<unknown[]> =>
    (
        await pool<{ row: unknown }[]>`
            select to_jsonb(job) - 'request_job_id' - 'request_parent_root_job_id' as row
            from job where org_id = ${org} order by id
        `
    ).map((r) => r.row);
let before: unknown[] = [];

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

    await pool`insert into organization (id, name) values (${org}, ${org})`;
    await pool`insert into job (org_id, id, root_job_id, command) values (${org}, ${root}, ${root}, 'first')`;
    await pool`insert into job (org_id, id, root_job_id, parent_job_id, command)
               values (${org}, ${followUp}, ${root}, ${root}, 'more')`;
    before = await seededRows();
    await pool.unsafe(migration(VERSION));
});

afterAll(async () => {
    if (!enabled) return;
    await pool.end();
    await admin.unsafe(`drop schema ${schema} cascade`);
    await admin.end();
});

const newColumns = () => pool`
    select column_name, data_type, is_nullable, column_default from information_schema.columns
    where table_schema = ${schema} and table_name = 'job' and column_name like 'request%'
    order by column_name
`;
const COLUMNS = ['request_job_id', 'request_parent_root_job_id'].map((column_name) => ({
    column_name,
    data_type: 'uuid',
    is_nullable: 'YES',
    column_default: null,
}));

describe.runIf(enabled)('198: a run names its request', () => {
    it('adds two nullable uuid columns with no default', async () => {
        expect([...(await newColumns())]).toEqual(COLUMNS);
    });

    it('leaves earlier rows untouched, and each reads as its own request', async () => {
        expect(before).toHaveLength(2);
        expect(await seededRows()).toEqual(before);
        const rows = await pool<{ id: string; request: string; asked_by: string | null }[]>`
            select id, ${requestIdFragment(pool, 'job')} as request, request_parent_root_job_id as asked_by
            from job where org_id = ${org}
        `;
        expect(rows.map((row) => row.request)).toEqual(rows.map((row) => row.id));
        expect(rows.map((row) => row.asked_by)).toEqual([null, null]);
    });

    it('applies twice', async () => {
        await pool.unsafe(migration(VERSION));
        expect([...(await newColumns())]).toEqual(COLUMNS);
        expect(await seededRows()).toEqual(before);
    });
});
