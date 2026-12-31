import { describe, expect, it } from 'vitest';
import { createOrgSubagentStore, MAX_ORG_SUBAGENTS, ORG_SUBAGENT_VERSIONS_PAGE } from '../src/db/org-subagent-store.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { useTestDb } from './harness.js';

const ORG = testOrg();
const OTHER_ORG = testOrg();
const ALICE = testUser('subagent-alice');

const db = useTestDb({ orgs: [ORG, OTHER_ORG], users: [ALICE] });

const scene = () => ({
    by: ALICE.id,
    store: createOrgSubagentStore({ sql: db.sql, orgId: ORG }),
    other: createOrgSubagentStore({ sql: db.sql, orgId: OTHER_ORG }),
});

describe.skipIf(!db.url)('the organization subagent store', () => {
    it('keeps every version, refuses a taken or changed name and a stale save, and stays in its organization', async () => {
        const { store, other, by } = scene();
        const made = await store.create({ name: 'reviewer', content: 'one', by });
        if (typeof made === 'string') throw new Error(made);
        expect(await store.create({ name: 'reviewer', content: 'again', by })).toBe('exists');
        expect(await store.save(made.id, { name: 'reviewer', content: 'two', base: 1, by })).toBe('ok');
        expect(await store.save(made.id, { name: 'reviewer', content: 'late', base: 1, by })).toBe('stale');
        expect(await store.save(made.id, { name: 'other', content: 'three', base: 2, by })).toBe('renamed');
        expect(await store.list()).toMatchObject([{ id: made.id, name: 'reviewer', version: 2, content: 'two' }]);
        const versions = await store.versions(made.id);
        expect(versions?.map(({ version, content }) => [version, content])).toEqual([
            [2, 'two'],
            [1, 'one'],
        ]);
        expect(await other.list()).toEqual([]);
        expect(await other.versions(made.id)).toBeNull();
        expect(await other.save(made.id, { name: 'reviewer', content: 'x', base: 2, by })).toBe('missing');
        expect(await other.setEnabled(made.id, false)).toBe('missing');
        expect(await other.remove(made.id)).toBe('missing');
        expect(await store.setEnabled(made.id, false)).toBe('ok');
        expect(await store.list()).toMatchObject([{ enabled: false, version: 2 }]);
        expect(await store.remove(made.id)).toBe('ok');
        expect(await store.list()).toEqual([]);
    });

    it('reads the versions a page at a time, the newest first', async () => {
        const { store, by } = scene();
        const made = await store.create({ name: 'paged', content: 'v1', by });
        if (typeof made === 'string') throw new Error(made);
        const total = ORG_SUBAGENT_VERSIONS_PAGE + 5;
        for (let base = 1; base < total; base++) {
            expect(await store.save(made.id, { name: 'paged', content: `v${base + 1}`, base, by })).toBe('ok');
        }
        const first = await store.versions(made.id);
        expect(first).toHaveLength(ORG_SUBAGENT_VERSIONS_PAGE);
        expect(first?.[0]?.version).toBe(total);
        const before = first![first!.length - 1]!.version;
        expect((await store.versions(made.id, before))?.map(({ version }) => version)).toEqual([5, 4, 3, 2, 1]);
        expect(await store.versions(made.id, 1)).toBeNull();
    });

    it('holds at most the limit, also for creates at once', async () => {
        const { store, by } = scene();
        const answers = await Promise.all(
            Array.from({ length: MAX_ORG_SUBAGENTS + 2 }, (_, n) => store.create({ name: `s${n}`, content: 'x', by }))
        );
        expect(answers.filter((answer) => answer === 'full')).toHaveLength(2);
        expect(await store.list()).toHaveLength(MAX_ORG_SUBAGENTS);
    });
});
