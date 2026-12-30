import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { publishArtifactVersion, readArtifactVersion } from '../src/db/artifact-version-store.js';
import { ArtifactGrantRefusedError, effectiveArtifacts, removingVersionsInTx } from '../src/db/artifact-grant-store.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { IdempotencyKeyReusedError } from '../src/db/jobs/job-store-idempotency.js';
import { removeLockedThreadInTx, threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { lockThreadRootInTx } from '../src/db/connection-bindings.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { withoutTransitionGuard } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

/** Grants of published versions (202) on a create and a follow-up: who may grant what, and that a refusal writes nothing. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const USER = testUser('artifact-grantor');

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, threadActionMethods, titleMethods);

describe.skipIf(!enabled)('artifact grants on create and follow-up', () => {
    const db = useTestDb({ orgs: [ORG], users: [USER] });
    let store: ReturnType<typeof jobStoreOf>;
    beforeAll(() => {
        store = jobStoreOf({ sql: db.sql, orgId: ORG, orchestration: { maxDepth: 2, maxChildren: 10 } });
    });

    const make = async (target: Record<string, unknown> = {}) =>
        (await store.create('do the work', USER.id, { repo: null, executor: null, ...target })).id;
    const publish = (producerJobId: string, body = '# plan') =>
        publishArtifactVersion(db.sql, { orgId: ORG, producerJobId, name: 'plan', mediaType: 'text/markdown', body });
    const jobCount = async () => {
        const [row] = await db.sql<{ n: number }[]>`select count(*)::int as n from job where org_id = ${ORG}`;
        return row!.n;
    };
    const grants = (versionId: string) =>
        db.sql<{ root_job_id: string; job_id: string }[]>`
            select root_job_id, job_id from artifact_grant where org_id = ${ORG} and version_id = ${versionId}
        `;

    /** A running root that publishes one version, then is left running. */
    const publisher = async () => {
        const id = await make();
        await db.sql`update job set status = 'running', lease_expires_at = now() + interval '5 minutes' where org_id = ${ORG} and id = ${id}`;
        return { id, version: await publish(id) };
    };
    /** Moves a row to a terminal state, as a run that finished would. */
    const settle = (id: string, status: 'succeeded' | 'failed') =>
        withoutTransitionGuard(
            db.sql,
            (tx) => tx`update job set status = ${status}, finished_at = now() where org_id = ${ORG} and id = ${id}`
        );
    /** A finished task whose thread can be followed up. */
    const finishedTask = async () => {
        const id = await make();
        await settle(id, 'succeeded');
        return id;
    };

    it('a follow-up with an unreadable version queues nothing', async () => {
        const { version } = await publisher();
        const finished = await finishedTask();
        const coordinator = await publisher();
        const [row] = await db.sql<{ claim_seq: number }[]>`
            select claim_seq from job where org_id = ${ORG} and id = ${coordinator.id}
        `;
        const before = await jobCount();
        const refused = store.createFollowUp(
            finished,
            'more',
            USER.id,
            undefined,
            undefined,
            false,
            undefined,
            null,
            {
                jobId: coordinator.id,
                claimSeq: row!.claim_seq,
            },
            [version.id]
        );
        await expect(refused).rejects.toBeInstanceOf(ArtifactGrantRefusedError);
        expect(await jobCount()).toBe(before);
        expect(await grants(version.id)).toEqual([]);
    });

    it('a person grants any version of the organization to a follow-up', async () => {
        const { version } = await publisher();
        const finished = await finishedTask();
        const queued = await store.createFollowUp(
            finished,
            'review it',
            USER.id,
            undefined,
            undefined,
            false,
            undefined,
            null,
            undefined,
            [version.id]
        );
        if (typeof queued === 'string') throw new Error(queued);
        expect(await grants(version.id)).toEqual([{ root_job_id: finished, job_id: queued.id }]);
    });

    it('a repeat with the same key grants once', async () => {
        const { version } = await publisher();
        const finished = await finishedTask();
        const idem = { operation: 'follow-up', key: 'grant-once', fingerprint: 'f1' } as const;
        const ask = () =>
            store.createFollowUp(finished, 'review it', USER.id, idem, undefined, false, undefined, null, undefined, [
                version.id,
            ]);
        const first = await ask();
        const again = await ask();
        if (typeof first === 'string' || typeof again === 'string') throw new Error('refused');
        expect(again).toEqual({ id: first.id, replayed: true });
        expect(await grants(version.id)).toHaveLength(1);
    });

    it('the same key with other versions is refused', async () => {
        const { version } = await publisher();
        const finished = await finishedTask();
        const idem = (fingerprint: string) => ({ operation: 'follow-up', key: 'other-versions', fingerprint }) as const;
        const ask = (fingerprint: string, ids: string[]) =>
            store.createFollowUp(
                finished,
                'review it',
                USER.id,
                idem(fingerprint),
                undefined,
                false,
                undefined,
                null,
                undefined,
                ids
            );
        await ask('print-of-one', [version.id]);
        await expect(ask('print-of-two', [])).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
    });

    it('a create grants to its new thread, and refuses an unknown version whole', async () => {
        const { version } = await publisher();
        const id = await make({ artifactIds: [version.id] });
        expect(await grants(version.id)).toEqual([{ root_job_id: id, job_id: id }]);
        const before = await jobCount();
        await expect(make({ artifactIds: [randomUUID()] })).rejects.toBeInstanceOf(ArtifactGrantRefusedError);
        expect(await jobCount()).toBe(before);
    });

    describe('reading by id', () => {
        const readAs = (id: string, rootJobId: string) => readArtifactVersion(db.sql, ORG, id, { rootJobId });
        /** A coordinator that started two sibling tasks, each running and able to publish. */
        const family = async () => {
            const parent = await publisher();
            const sibling = async () => {
                const id = await publisher();
                await db.sql`update job set orchestrator_root_job_id = ${parent.id} where org_id = ${ORG} and id = ${id.id}`;
                return id;
            };
            return { parent, a: await sibling(), b: await sibling() };
        };

        it('a sibling without a grant is refused by id', async () => {
            const { parent, a, b } = await family();
            expect(await readAs(a.version.id, b.id)).toEqual({ result: 'forbidden' });
            expect((await readAs(a.version.id, a.id)).result).toBe('ok');
            expect((await readAs(a.version.id, parent.id)).result).toBe('ok');
            expect((await readArtifactVersion(db.sql, ORG, a.version.id, { person: true })).result).toBe('ok');
            await db.sql`
                insert into artifact_grant (org_id, version_id, root_job_id, job_id)
                values (${ORG}, ${a.version.id}, ${b.id}, ${b.id})
            `;
            expect((await readAs(a.version.id, b.id)).result).toBe('ok');
        });

        it('the reviewer reads exactly the version it was given, not the newer one', async () => {
            const author = await publisher();
            const second = await publish(author.id, '# plan, revised');
            const reviewer = await make({ artifactIds: [author.version.id] });
            const given = await readAs(author.version.id, reviewer);
            if (given.result !== 'ok') throw new Error(given.result);
            expect(given.version.body).toBe('# plan');
            expect(await readAs(second.id, reviewer)).toEqual({ result: 'forbidden' });
        });

        it('another organization’s id is missing, and a read that fails throws instead of refusing', async () => {
            const { version } = await publisher();
            expect(await readArtifactVersion(db.sql, 'no-such-org', version.id, { person: true })).toEqual({
                result: 'missing',
            });
            const failing = db.sql.begin(async (tx) => {
                await tx`select 1/0`.catch(() => undefined);
                return readArtifactVersion(tx, ORG, version.id, { person: true });
            });
            await expect(failing).rejects.toThrow();
        });
    });

    const idsOf = async (jobId: string) => (await effectiveArtifacts(db.sql, ORG, jobId)).map((file) => file.id);

    it('an unknown job fails the read instead of listing nothing', async () => {
        await expect(effectiveArtifacts(db.sql, ORG, randomUUID())).rejects.toThrow(/no such job/);
    });

    describe('every request holds its own grants', () => {
        it('a retry copies the grants of the request it repeats, after a create and after a follow-up', async () => {
            const [a, b] = [(await publisher()).version, (await publisher()).version];
            const root = await make({ artifactIds: [a.id] });
            await settle(root, 'failed');
            const retry = await store.createRetry(root, USER.id);
            if (typeof retry === 'string') throw new Error(retry);
            expect(await idsOf(retry.id)).toEqual([a.id]);
            await settle(retry.id, 'succeeded');

            const next = await store.createFollowUp(
                retry.id,
                'again',
                USER.id,
                undefined,
                undefined,
                false,
                undefined,
                null,
                undefined,
                [b.id]
            );
            if (typeof next === 'string') throw new Error(next);
            expect(await idsOf(next.id)).toEqual([b.id]);
            await settle(next.id, 'failed');
            const second = await store.createRetry(next.id, USER.id);
            if (typeof second === 'string') throw new Error(second);
            expect(await idsOf(second.id)).toEqual([b.id]);
        });

        it('a follow-up holds exactly what it names, whatever the thread was given before', async () => {
            const [a, b] = [(await publisher()).version, (await publisher()).version];
            const root = await make({ artifactIds: [a.id] });
            await settle(root, 'succeeded');
            const bare = await store.createFollowUp(root, 'plain', USER.id);
            if (typeof bare === 'string') throw new Error(bare);
            expect(await idsOf(bare.id)).toEqual([]);
            await settle(bare.id, 'succeeded');
            const named = await store.createFollowUp(
                bare.id,
                'named',
                USER.id,
                undefined,
                undefined,
                false,
                undefined,
                null,
                undefined,
                [b.id]
            );
            if (typeof named === 'string') throw new Error(named);
            expect(await idsOf(named.id)).toEqual([b.id]);
            expect(await idsOf(root)).toEqual([a.id]);
        });

        it('a retry whose copy fails leaves no run behind', async () => {
            const { version } = await publisher();
            const root = await make({ artifactIds: [version.id] });
            await settle(root, 'failed');
            await db.sql`
                create or replace function artifact_grant_copy_fails() returns trigger language plpgsql as
                $$ begin raise exception 'copy refused'; end; $$
            `;
            await db.sql`
                create trigger artifact_grant_copy_fails before insert on artifact_grant
                for each row execute function artifact_grant_copy_fails()
            `;
            try {
                const before = await jobCount();
                await expect(store.createRetry(root, USER.id)).rejects.toThrow(/copy refused/);
                expect(await jobCount()).toBe(before);
            } finally {
                await db.sql`drop trigger artifact_grant_copy_fails on artifact_grant`;
            }
        });
    });

    describe('version ids are compared as PostgreSQL writes them', () => {
        it('grants and reads an uppercase id, and counts it as a repeat of the lowercase one', async () => {
            const { version } = await publisher();
            const upper = version.id.toUpperCase();
            const id = await make({ artifactIds: [upper] });
            expect(await idsOf(id)).toEqual([version.id]);
            await expect(make({ artifactIds: [version.id, upper] })).rejects.toMatchObject({ reason: 'duplicate' });
            expect((await readArtifactVersion(db.sql, ORG, upper, { rootJobId: id })).result).toBe('ok');
            const producer = await publisher();
            const next = await publishArtifactVersion(db.sql, {
                orgId: ORG,
                producerJobId: producer.id,
                name: 'plan',
                mediaType: 'text/markdown',
                body: 'x',
                predecessorId: producer.version.id.toUpperCase(),
            });
            expect(next.predecessorId).toBe(producer.version.id);
        });
    });

    describe('a version nobody can reach does not stay', () => {
        /** The thread's removal, held open after its work until `release`. */
        const removing = (root: string) => {
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            let worked!: () => void;
            const done = new Promise<void>((resolve) => {
                worked = resolve;
            });
            const result = db.sql.begin(async (tx) => {
                await lockThreadRootInTx(tx, ORG, root);
                const removed = await removingVersionsInTx(tx, ORG, [root], () =>
                    removeLockedThreadInTx(tx, { orgId: ORG, prs: undefined }, root, null)
                );
                worked();
                await gate;
                return removed;
            });
            return { done, release, result };
        };
        const left = async (id: string) =>
            (await db.sql`select id from artifact_version where org_id = ${ORG} and id = ${id}`).length;

        it.each([
            ['the producer first', true],
            ['the last grantee first', false],
        ])('removes the producer and the last grantee at the same moment: %s', async (_name, producerFirst) => {
            const producer = await make();
            await settle(producer, 'succeeded');
            const version = await publish(producer);
            const grantee = await make({ artifactIds: [version.id] });
            await settle(grantee, 'succeeded');
            const [first, second] = producerFirst ? [producer, grantee] : [grantee, producer];

            const one = removing(first);
            await one.done;
            const two = removing(second);
            // The second removal must not decide on what the first has not committed; it waits for it.
            await Promise.race([two.done, new Promise((resolve) => setTimeout(resolve, 300))]);
            one.release();
            await one.result;
            two.release();
            await two.result;

            expect(await left(version.id)).toBe(0);
        });
    });

    it('a coordinator that retries a child a person gave a version gives the child its file again, and gains no access', async () => {
        const { version } = await publisher();
        const coordinator = await publisher();
        const child = await make({ artifactIds: [version.id] });
        await db.sql`update job set orchestrator_root_job_id = ${coordinator.id} where org_id = ${ORG} and id = ${child}`;
        await settle(child, 'failed');
        const [row] = await db.sql<{ claim_seq: number }[]>`
            select claim_seq from job where org_id = ${ORG} and id = ${coordinator.id}
        `;
        expect((await readArtifactVersion(db.sql, ORG, version.id, { rootJobId: coordinator.id })).result).toBe(
            'forbidden'
        );

        const retry = await store.createRetry(child, USER.id, undefined, false, {
            jobId: coordinator.id,
            claimSeq: row!.claim_seq,
        });
        if (typeof retry === 'string') throw new Error(retry);

        expect(await idsOf(retry.id)).toEqual([version.id]);
        expect((await readArtifactVersion(db.sql, ORG, version.id, { rootJobId: coordinator.id })).result).toBe(
            'forbidden'
        );
    });

    it('a removal of two threads against a create that grants their two versions in the opposite order: both finish', async () => {
        const [one, two] = [await make(), await make()];
        await settle(one, 'succeeded');
        await settle(two, 'succeeded');
        const [a, b] = [await publish(one), await publish(two, '# two')];
        const [first, second] = a.id < b.id ? [a, b] : [b, a];

        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let midway!: () => void;
        const reached = new Promise<void>((resolve) => {
            midway = resolve;
        });
        const removal = db.sql.begin(async (tx) => {
            for (const root of [one, two]) await lockThreadRootInTx(tx, ORG, root);
            await removingVersionsInTx(tx, ORG, [one, two], async () => {
                await removeLockedThreadInTx(tx, { orgId: ORG, prs: undefined }, one, null);
                midway();
                await gate;
                await removeLockedThreadInTx(tx, { orgId: ORG, prs: undefined }, two, null);
            });
        });
        await reached;
        // Granted highest id first: the opposite of the order the removal locks them in.
        const creating = make({ artifactIds: [second.id, first.id] });
        await Promise.race([creating, new Promise((resolve) => setTimeout(resolve, 300))]);
        release();
        const [, granted] = await Promise.all([removal, creating]);

        expect(await idsOf(granted)).toEqual(expect.arrayContaining([first.id, second.id]));
        expect(
            await db.sql`select id from artifact_version where org_id = ${ORG} and id in ${db.sql([a.id, b.id])}`
        ).toHaveLength(2);
    });
});
