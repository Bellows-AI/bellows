import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
    ArtifactGrantRefusedError,
    effectiveArtifacts,
    publishArtifactVersion,
    readArtifactVersion,
} from '../src/db/artifact-version-store.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { IdempotencyKeyReusedError } from '../src/db/jobs/job-store-idempotency.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { followUpInTx } from '../src/db/jobs/job-store-thread-actions.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { withoutTransitionGuard } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

/** Grants of published versions (202) on a create and a follow-up: who may grant what, and that a refusal writes nothing. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const USER = testUser('artifact-grantor');
const LEASE_SECONDS = 60;
const OK = { status: 'succeeded', exitCode: 0, output: 'ok' } as const;

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);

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
    /** A finished task whose thread can be followed up. */
    const finishedTask = async () => {
        const id = await make();
        const run = (await store.claim('worker', LEASE_SECONDS))!;
        expect(run.id).toBe(id);
        await store.session(id, run.leaseToken, randomUUID());
        await store.complete(id, run.leaseToken, OK);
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

    describe('delivery in the claim', () => {
        const emptyQueue = () =>
            withoutTransitionGuard(
                db.sql,
                (tx) =>
                    tx`update job set status = 'stopped', finished_at = now() where org_id = ${ORG} and status = 'queued'`
            );
        const claimNext = async () => {
            const claim = (await store.claim('worker', LEASE_SECONDS))!;
            await store.session(claim.id, claim.leaseToken, randomUUID());
            return claim;
        };
        const listed = (claim: { attachments: { id: string; name: string; mediaType: string }[] }) =>
            claim.attachments.map((file) => file.name);

        it('a claim lists only its own request’s versions', async () => {
            await emptyQueue();
            const author = await publisher();
            const second = await publish(author.id, '# plan, revised');
            const first = await make({ artifactIds: [author.version.id] });
            const run = await claimNext();
            expect(run.id).toBe(first);
            expect(run.attachments).toMatchObject([
                { id: author.version.id, name: 'plan v1', mediaType: 'text/markdown', sha256: author.version.sha256 },
            ]);
            await store.complete(first, run.leaseToken, OK);
            const again = await store.createFollowUp(
                first,
                'second look',
                USER.id,
                undefined,
                undefined,
                false,
                undefined,
                null,
                undefined,
                [second.id]
            );
            if (typeof again === 'string') throw new Error(again);
            const next = await claimNext();
            expect(next.id).toBe(again.id);
            expect(listed(next)).toEqual(['plan v2']);
        });

        it('a wake or workflow step keeps them', async () => {
            await emptyQueue();
            const author = await publisher();
            const first = await make({ artifactIds: [author.version.id] });
            const run = await claimNext();
            await store.complete(first, run.leaseToken, OK);
            const woken = await db.sql.begin((tx) =>
                followUpInTx(tx, {
                    orgId: ORG,
                    parentId: first,
                    command: 'carry on',
                    createdBy: USER.id,
                    continuation: true,
                })
            );
            if (typeof woken === 'string') throw new Error(woken);
            const next = await claimNext();
            expect(next.id).toBe(woken.id);
            expect(listed(next)).toEqual(['plan v1']);
        });

        it('an unknown job fails the read instead of listing nothing', async () => {
            await emptyQueue();
            const author = await publisher();
            const first = await make({ artifactIds: [author.version.id] });
            const run = await claimNext();
            expect(await effectiveArtifacts(db.sql, ORG, first)).toHaveLength(1);
            await expect(effectiveArtifacts(db.sql, ORG, randomUUID())).rejects.toThrow(/no such job/);
            await store.complete(first, run.leaseToken, OK);
        });
    });
});
