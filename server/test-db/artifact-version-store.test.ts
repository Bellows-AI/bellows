import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { MAX_ARTIFACT_BYTES } from '@factory-ai/core/contract';
import { describe, expect, it } from 'vitest';
import { ArtifactRefusedError, publishArtifactVersion, readArtifactVersion } from '../src/db/artifact-version-store.js';
import { refuseOverStorage, storageUsed } from '../src/db/plan-allowances.js';
import { PlanLimitError } from '../src/db/plan-limits.js';
import { artifactMethods } from '../src/db/jobs/job-store-artifacts.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, withoutTransitionGuard } from './fixtures-jobs.js';
import { linkBelow, stopFence } from './fixtures-stop.js';
import { useTestDb } from './harness.js';

/** Published artifact versions (202): written once, numbered in the producer's thread, read by the right callers. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER_ORG = testOrg();
const USER = testUser('artifact-owner');
const db = useTestDb({ max: 8, orgs: [ORG, OTHER_ORG], users: [USER] });

const ctx = () => ({ sql: db.sql, org: ORG, author: USER.id });
const runningRoot = () => craftJob(ctx(), { status: 'running', lease: 'live' });
const claimOf = async (jobId: string) => {
    const [row] = await db.sql<
        { claim_seq: number }[]
    >`select claim_seq from job where org_id = ${ORG} and id = ${jobId}`;
    return { jobId, claimSeq: row!.claim_seq };
};
const grant = (versionId: string, rootJobId: string) => db.sql`
    insert into artifact_grant (org_id, version_id, root_job_id, job_id) values (${ORG}, ${versionId}, ${rootJobId}, ${rootJobId})
`;
const publish = (producerJobId: string, over: Record<string, unknown> = {}) =>
    publishArtifactVersion(db.sql, {
        orgId: ORG,
        producerJobId,
        name: 'plan',
        mediaType: 'text/markdown',
        body: '# plan',
        ...over,
    });

describe.skipIf(!enabled)('artifact version store', () => {
    it('a version reads back byte for byte with its hash', async () => {
        const root = await runningRoot();
        const body = 'héllo\r\n\t — "quoted" ☃ 😀';
        const meta = await publish(root, {
            body,
            schema: 'plan/v1',
            sourceRevisions: [{ repo: 'acme/widgets', revision: 'abc123' }],
        });
        expect(meta).toMatchObject({ name: 'plan', version: 1, predecessorId: null, schema: 'plan/v1' });
        const read = await readArtifactVersion(db.sql, ORG, meta.id, { person: true });
        if (read.result !== 'ok') throw new Error(read.result);
        expect(read.version.body).toBe(body);
        expect(read.version.size).toBe(Buffer.byteLength(body));
        expect(read.version.sha256).toBe(createHash('sha256').update(body).digest('hex'));
        expect(read.version.sourceRevisions).toEqual([{ repo: 'acme/widgets', revision: 'abc123' }]);
        expect(read.version.producerRootJobId).toBe(root);
    });

    it('numbers each name one above the highest of the thread and links the predecessor', async () => {
        const root = await runningRoot();
        const first = await publish(root);
        const second = await publish(root, { predecessorId: first.id });
        const other = await publish(root, { name: 'notes' });
        expect([first.version, second.version, other.version]).toEqual([1, 2, 1]);
        expect(second.predecessorId).toBe(first.id);
    });

    it('an update is refused by the database', async () => {
        const meta = await publish(await runningRoot());
        await expect(
            db.sql`update artifact_version set body = 'changed' where org_id = ${ORG} and id = ${meta.id}`
        ).rejects.toThrow(/immutable/);
    });

    it('two publishes at once by a coordinator’s first run, through the held claim, both finish with different numbers', async () => {
        const root = await runningRoot();
        const claim = await claimOf(root);
        const both = await Promise.all([publish(root, { claim, body: 'a' }), publish(root, { claim, body: 'b' })]);
        expect(both.map((m) => m.version).sort()).toEqual([1, 2]);
    });

    it('deleting a predecessor’s thread leaves its successor readable', async () => {
        const first = await runningRoot();
        const second = await runningRoot();
        const v1 = await publish(first);
        await grant(v1.id, second);
        const v2 = await publish(second, { predecessorId: v1.id });
        expect(v2.predecessorId).toBe(v1.id);
        await db.sql`delete from job where org_id = ${ORG} and id = ${first}`;
        const read = await readArtifactVersion(db.sql, ORG, v2.id, { person: true });
        expect(read.result).toBe('ok');
    });

    it('a predecessor the publisher cannot read is refused', async () => {
        const v1 = await publish(await runningRoot());
        await expect(publish(await runningRoot(), { predecessorId: v1.id })).rejects.toMatchObject({
            reason: 'predecessor-unreadable',
        });
    });

    it('another organization reads nothing', async () => {
        const meta = await publish(await runningRoot());
        expect(await readArtifactVersion(db.sql, OTHER_ORG, meta.id, { person: true })).toEqual({ result: 'missing' });
        await expect(
            publishArtifactVersion(db.sql, {
                orgId: OTHER_ORG,
                producerJobId: randomUUID(),
                name: 'plan',
                mediaType: 'text/markdown',
                body: 'x',
            })
        ).rejects.toMatchObject({ reason: 'producer-gone' });
    });

    it('the size limit counts bytes, not characters', async () => {
        const root = await runningRoot();
        const characters = '☃'.repeat(Math.ceil(MAX_ARTIFACT_BYTES / 3));
        expect(characters.length).toBeLessThan(MAX_ARTIFACT_BYTES);
        await expect(publish(root, { body: characters })).rejects.toMatchObject({ reason: 'too-large' });
        await expect(publish(root, { body: 'a'.repeat(MAX_ARTIFACT_BYTES) })).resolves.toMatchObject({
            size: MAX_ARTIFACT_BYTES,
        });
        // The table refuses what the route did not.
        await expect(
            db.sql`
                insert into artifact_version (org_id, name, version, media_type, size_bytes, sha256, body,
                                              producer_job_id, producer_root_job_id)
                values (${ORG}, 'big', 1, 'text/markdown', ${MAX_ARTIFACT_BYTES + 1}, 'x',
                        ${'a'.repeat(MAX_ARTIFACT_BYTES + 1)}, ${root}, ${root})
            `
        ).rejects.toThrow(/artifact_version_size_ck/);
    });

    it('invalid JSON is refused', async () => {
        const root = await runningRoot();
        const refused = publish(root, { mediaType: 'application/json', body: '{"a":' });
        await expect(refused).rejects.toBeInstanceOf(ArtifactRefusedError);
        await expect(refused).rejects.toMatchObject({ reason: 'invalid-json' });
        await expect(publish(root, { mediaType: 'application/json', body: '{"a":1}' })).resolves.toBeDefined();
    });

    it('JSON behind a byte-order mark is accepted, and its bytes are kept', async () => {
        const body = '\uFEFF{"a":1}';
        const version = await publish(await runningRoot(), { mediaType: 'application/json', body });
        const [row] = await db.sql<{ body: string }[]>`select body from artifact_version where id = ${version.id}`;
        expect(row?.body).toBe(body);
    });

    it('a body with a NUL character is refused by name', async () => {
        await expect(publish(await runningRoot(), { body: 'a\u0000b' })).rejects.toMatchObject({
            reason: 'invalid-text',
        });
    });

    it('a replay publishes nothing, a read-only run does', async () => {
        const replay = await runningRoot();
        await db.sql`update job set is_replay = true where org_id = ${ORG} and id = ${replay}`;
        await expect(publish(replay)).rejects.toMatchObject({ reason: 'replay' });
        const readOnly = await runningRoot();
        await withoutTransitionGuard(
            db.sql,
            (tx) => tx`update job set access = 'read' where org_id = ${ORG} and id = ${readOnly}`
        );
        await expect(publish(readOnly)).resolves.toMatchObject({ version: 1 });
    });

    it('a name outside letters, digits, dot, underscore and dash is refused', async () => {
        await expect(publish(await runningRoot(), { name: '../etc/passwd' })).rejects.toMatchObject({
            reason: 'bad-name',
        });
    });

    describe('publishing under a lease with a key', () => {
        const store = () => artifactMethods({ sql: db.sql, orgId: ORG } as never);
        const leased = async (shape: { cancel?: boolean; status?: 'running' | 'queued' } = {}) => {
            const id = await craftJob(ctx(), { status: shape.status ?? 'running', lease: 'live' });
            const token = randomUUID();
            await db.sql`
                update job set lease_token = ${token}, claim_seq = 3,
                    cancel_requested_at = ${shape.cancel ? new Date() : null}
                where org_id = ${ORG} and id = ${id}`;
            return { id, token };
        };
        const input = (over: Record<string, unknown> = {}) => ({
            name: 'plan',
            mediaType: 'text/markdown',
            body: '# plan',
            publishKey: 'k1',
            ...over,
        });

        it('a repeat with the same key returns the version already written, also after the answer was lost', async () => {
            const { id, token } = await leased();
            const first = await store().publishArtifactLeased(id, token, input());
            const again = await store().publishArtifactLeased(id, token, input());
            if (first.result !== 'ok' || again.result !== 'ok') throw new Error('not ok');
            expect(again.version).toEqual(first.version);
            expect(first.version.version).toBe(1);
            const [{ n } = { n: -1 }] = await db.sql<{ n: number }[]>`
                select count(*)::int as n from artifact_version where org_id = ${ORG} and producer_job_id = ${id}`;
            expect(n).toBe(1);
        });

        it('the same key with other content is refused and writes nothing', async () => {
            const { id, token } = await leased();
            await store().publishArtifactLeased(id, token, input());
            await expect(store().publishArtifactLeased(id, token, input({ body: '# other' }))).rejects.toMatchObject({
                reason: 'key-reused',
            });
        });

        it('a new key is a new version', async () => {
            const { id, token } = await leased();
            await store().publishArtifactLeased(id, token, input());
            const next = await store().publishArtifactLeased(id, token, input({ publishKey: 'k2' }));
            expect(next).toMatchObject({ result: 'ok', version: { version: 2 } });
        });

        it('a stale lease, a stopped run and an unknown job publish nothing', async () => {
            const { id, token } = await leased();
            expect(await store().publishArtifactLeased(id, randomUUID(), input())).toEqual({ result: 'lost' });
            const stopped = await leased({ cancel: true });
            // A stop being settled is not a lost lease: the driver must still settle it.
            expect(await store().publishArtifactLeased(stopped.id, stopped.token, input())).toEqual({
                result: 'stopping',
            });
            expect(await store().publishArtifactLeased(stopped.id, randomUUID(), input())).toEqual({ result: 'lost' });
            expect(await store().publishArtifactLeased(randomUUID(), token, input())).toEqual({ result: 'missing' });
            const [{ n } = { n: -1 }] = await db.sql<{ n: number }[]>`
                select count(*)::int as n from artifact_version where org_id = ${ORG} and producer_job_id in (${id}, ${stopped.id})`;
            expect(n).toBe(0);
        });

        it('a stop above that the cascade has not carried down yet reads as stopping, never as a lost lease', async () => {
            const top = await craftJob(ctx(), { status: 'running', lease: 'live' });
            const { id, token } = await leased();
            await linkBelow(db.sql, ORG, id, top);
            await stopFence(db.sql, ORG, top);
            // The child itself carries no request to stop: its driver still holds the lease and has to settle it.
            expect(await store().publishArtifactLeased(id, token, input())).toEqual({ result: 'stopping' });
            expect(await store().publishArtifactLeased(id, randomUUID(), input())).toEqual({ result: 'lost' });
        });

        it('the same key and content with other metadata is refused', async () => {
            const { id, token } = await leased();
            await store().publishArtifactLeased(id, token, input({ schema: 'plan/v1' }));
            for (const other of [
                { schema: 'plan/v2' },
                { schema: null },
                { schema: 'plan/v1', sourceRevisions: [{ repo: 'a/b', revision: 'c' }] },
            ]) {
                await expect(store().publishArtifactLeased(id, token, input(other))).rejects.toMatchObject({
                    reason: 'key-reused',
                });
            }
            const same = await store().publishArtifactLeased(
                id,
                token,
                input({ schema: 'plan/v1', sourceRevisions: [] })
            );
            expect(same).toMatchObject({ result: 'ok', version: { version: 1 } });
        });

        it('a repeat after a new claim of the run returns the same version, other bytes a new one', async () => {
            const { id, token } = await leased();
            const first = await store().publishArtifactLeased(id, token, input());
            const fresh = randomUUID();
            await db.sql`update job set lease_token = ${fresh}, claim_seq = 4 where org_id = ${ORG} and id = ${id}`;
            const again = await store().publishArtifactLeased(id, fresh, input());
            if (first.result !== 'ok' || again.result !== 'ok') throw new Error('not ok');
            expect(again.version.id).toBe(first.version.id);
            const other = await store().publishArtifactLeased(id, fresh, input({ publishKey: 'k-other', body: '# b' }));
            expect(other).toMatchObject({ result: 'ok', version: { version: 2 } });
        });

        it('a malformed key is refused by name', async () => {
            const { id, token } = await leased();
            await expect(store().publishArtifactLeased(id, token, input({ publishKey: 'a b' }))).rejects.toMatchObject({
                reason: 'bad-key',
            });
        });
    });
});

describe.skipIf(!enabled)('artifact versions against the storage allowance', () => {
    const SIZE = 10;
    const body = (c: string) => c.repeat(SIZE);
    const count = async (org = ORG) =>
        Number((await db.sql<{ n: string }[]>`select count(*) as n from artifact_version where org_id = ${org}`)[0]!.n);
    const limited = (storageBytes: number | undefined) => ({
        planDefaults: storageBytes === undefined ? {} : { storageBytes },
    });

    it('counts the versions of the organization, and no other organization’s', async () => {
        const before = await storageUsed(db.sql, ORG);
        await publish(await runningRoot(), { body: body('a') });
        expect(await storageUsed(db.sql, ORG)).toBe(before + SIZE);
        const other = await storageUsed(db.sql, OTHER_ORG);
        await publish(await runningRoot(), { body: body('b') });
        expect(await storageUsed(db.sql, OTHER_ORG)).toBe(other);
    });

    it('refuses a publish past the allowance and stores nothing; one that fits is stored', async () => {
        const used = await storageUsed(db.sql, ORG);
        const root = await runningRoot();
        const allowance = used + SIZE;
        await expect(publish(root, { ...limited(allowance), body: body('a').concat('b') })).rejects.toMatchObject({
            name: 'PlanLimitError',
            limit: 'storage',
            max: allowance,
        });
        expect(await storageUsed(db.sql, ORG)).toBe(used);
        await publish(root, { ...limited(allowance), body: body('a') });
        expect(await storageUsed(db.sql, ORG)).toBe(used + SIZE);
        await expect(publish(root, { ...limited(allowance), body: 'b' })).rejects.toBeInstanceOf(PlanLimitError);
    });

    it('a repeat under its key still answers its version when the storage is full', async () => {
        const root = await runningRoot();
        const allowance = (await storageUsed(db.sql, ORG)) + SIZE;
        const first = await publish(root, { ...limited(allowance), body: body('k'), publishKey: 'again-1' });
        const again = await publish(root, { ...limited(allowance), body: body('k'), publishKey: 'again-1' });
        expect(again.id).toBe(first.id);
        // Another key at the full allowance is refused.
        await expect(publish(root, { ...limited(allowance), body: body('k'), publishKey: 'again-2' })).rejects.toThrow(
            PlanLimitError
        );
    });

    it('versions count against an upload', async () => {
        const allowance = (await storageUsed(db.sql, ORG)) + SIZE;
        await publish(await runningRoot(), { ...limited(allowance), body: body('u') });
        await expect(db.sql.begin((tx) => refuseOverStorage(tx, ORG, allowance, 1))).rejects.toThrow(PlanLimitError);
    });

    it('two publishes at once do not both take the last place', async () => {
        const [a, b] = [await runningRoot(), await runningRoot()];
        const allowance = (await storageUsed(db.sql, ORG)) + SIZE;
        const settled = await Promise.allSettled([
            publish(a, { ...limited(allowance), body: body('x') }),
            publish(b, { ...limited(allowance), body: body('y') }),
        ]);
        expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect((settled.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(
            PlanLimitError
        );
        expect(await storageUsed(db.sql, ORG)).toBe(allowance);
    });

    it('with no allowance nothing changes', async () => {
        const before = await count();
        await publish(await runningRoot(), { ...limited(undefined), body: body('n') });
        expect(await count()).toBe(before + 1);
    });
});
