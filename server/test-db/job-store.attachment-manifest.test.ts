import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { publishArtifactVersion } from '../src/db/artifact-version-store.js';
import { effectiveAttachments } from '../src/db/jobs/job-store-attachments.js';
import { reviewRefOf, reviewMethods } from '../src/db/jobs/job-store-reviews.js';
import { insertWorkflowSuccessor } from '../src/db/jobs/job-store-rows.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { ReviewerSpec } from '../src/db/jobs/job-store-reviews.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { withoutTransitionGuard } from './fixtures-jobs.js';
import { GATEWAY_TOKEN_PATTERN } from '../src/db/gateway-token.js';
import { SHA_A, readersAnswering, recordStart } from './replay-fixtures.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { replayMethods } from '../src/db/jobs/job-store-replays.js';
import { followUpInTx, threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, replayMethods, reviewMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * The claim's attachment manifest: what a run is told it carries is computed at read, from the thread root and the
 * created_at of the row (a review inherits the row it reviews), so a retry, a takeover and a late follow-up all agree.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const ALICE = testUser('manifest-alice');
const BOB = testUser('manifest-bob');
const WORKER = 'manifest-worker';
const LEASE_SECONDS = 60;
const SMALL = 512;
const db = useTestDb({ orgs: [ORG], users: [ALICE, BOB], max: 8 });

const SECURITY: ReviewerSpec = { name: 'security', instructions: 'Look.', timeoutMinutes: 7, connections: [] };

let sql: Sql;
let store: JobSlices;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({
        sql,
        orgId: ORG,
        plan: {
            readFor: async () => ({ config: null, error: null, services: [], revision: null, reviewers: [SECURITY] }),
        },
        githubApp: true,
    });
});

/** One ready file, written directly: the upload path has its own tests. */
const file = async (name = 'notes.txt'): Promise<{ id: string; name: string; sha256: string }> => {
    const id = randomUUID();
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, '0');
    await sql`
        insert into input_attachment (org_id, id, uploader_id, name, media_type, size_bytes, sha256, object_key, state)
        values (${ORG}, ${id}, ${ALICE.id}, ${name}, 'text/plain', ${SMALL}, ${sha256}, ${`k/${id}`}, 'ready')
    `;
    return { id, name, sha256 };
};

const claimNext = async (): Promise<Claim> => {
    const claim = await store.claim(WORKER, LEASE_SECONDS);
    if (!claim) throw new Error('nothing to claim');
    return claim as Claim;
};

const finish = (claim: Claim) =>
    store.complete(claim.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });

const unwrap = <T extends { id: string }>(ref: T | string): T => {
    if (typeof ref === 'string') throw new Error(ref);
    return ref;
};

/** A claimed, finished root that carried `files`. */
const finishedRoot = async (files: { id: string }[]) => {
    const root = unwrap(
        await store.create('do the work', ALICE.id, {
            repo: 'acme/web',
            executor: null,
            attachmentIds: files.map((f) => f.id),
        })
    );
    const claim = await claimNext();
    expect(claim.id).toBe(root.id);
    await finish(claim);
    return { root, claim };
};

const followUp = async (rootId: string, files: { id: string }[]) =>
    unwrap(
        await store.createFollowUp(
            rootId,
            'again',
            ALICE.id,
            undefined,
            [],
            undefined,
            files.map((f) => f.id)
        )
    );

/** A published version of `name`, made by a plain root that ran and finished. */
const version = async (name: string, body = '# text') => {
    const producer = unwrap(await store.create('produce', ALICE.id, { repo: 'acme/web', executor: null }));
    await finish(await claimNext());
    return publishArtifactVersion(sql, {
        orgId: ORG,
        producerJobId: producer.id,
        name,
        mediaType: 'text/markdown',
        body,
    });
};

const artifactIdsOf = (claim: { attachments: { id: string }[] }) => claim.attachments.map((file) => file.id);

const followUpNaming = async (parent: string, versions: { id: string }[], by = ALICE.id) =>
    unwrap(
        await store.createFollowUp(
            parent,
            'again',
            by,
            undefined,
            [],
            undefined,
            [],
            null,
            undefined,
            versions.map((v) => v.id)
        )
    );

const manifest = (origin: string, f: { id: string; name: string; sha256: string }) => ({
    id: f.id,
    name: f.name,
    mediaType: 'text/plain',
    size: SMALL,
    sha256: f.sha256,
    originJobId: origin,
});

describe.runIf(enabled)('the claim attachment manifest', () => {
    it('hands the root its own files, in the order named', async () => {
        const [a, b] = [await file('a.txt'), await file('b.txt')];
        const root = unwrap(
            await store.create('do the work', ALICE.id, {
                repo: 'acme/web',
                executor: null,
                attachmentIds: [b.id, a.id],
            })
        );

        const claim = await claimNext();

        expect(claim.id).toBe(root.id);
        expect(claim.attachments).toEqual([manifest(root.id, b), manifest(root.id, a)]);
        await finish(claim);
    });

    it('hands a task without files an empty manifest', async () => {
        unwrap(await store.create('plain', ALICE.id, { repo: 'acme/web', executor: null }));
        const claim = await claimNext();
        expect(claim.attachments).toEqual([]);
        await finish(claim);
    });

    it('hands a follow-up the root files then its own, each naming the task that carried it', async () => {
        const [rootFile, own] = [await file('root.txt'), await file('own.txt')];
        const { root } = await finishedRoot([rootFile]);

        const next = await followUp(root.id, [own]);
        const claim = await claimNext();

        expect(claim.id).toBe(next.id);
        expect(claim.attachments).toEqual([manifest(root.id, rootFile), manifest(next.id, own)]);
        await finish(claim);
    });

    it('hands a retry of the follow-up the identical set', async () => {
        const [rootFile, own] = [await file(), await file()];
        const { root } = await finishedRoot([rootFile]);
        const next = await followUp(root.id, [own]);
        const first = await claimNext();
        await store.complete(first.id, first.leaseToken, { status: 'failed', exitCode: 1, output: 'no' });

        const retry = unwrap(await store.createRetry(next.id, ALICE.id));
        const second = await claimNext();

        expect(second.id).toBe(retry.id);
        expect(second.attachments).toEqual(first.attachments);
        expect(second.attachments.map((a) => a.sha256)).toEqual([rootFile.sha256, own.sha256]);
        await finish(second);
    });

    it('hands a workflow successor everything bound up to its own created_at', async () => {
        const [rootFile, own] = [await file(), await file()];
        const { root } = await finishedRoot([rootFile]);
        const next = await followUp(root.id, [own]);
        await finish(await claimNext());

        const successor = await sql.begin((tx) =>
            insertWorkflowSuccessor(tx, {
                orgId: ORG,
                command: 'next',
                createdBy: ALICE.id,
                repo: null,
                executor: null,
                executorScope: 'user',
                parentJobId: next.id,
                sessionId: null,
                rootJobId: root.id,
                workflowId: null,
                workflowName: null,
                workflowNode: 'n',
            })
        );
        const claim = await claimNext();

        expect(claim.id).toBe(successor);
        expect(claim.attachments).toEqual([manifest(root.id, rootFile), manifest(next.id, own)]);
        await finish(claim);
    });

    it('does not let a later follow-up change a re-claim of the earlier row', async () => {
        const [rootFile, later] = [await file(), await file()];
        const { root } = await finishedRoot([rootFile]);
        await followUp(root.id, [later]);
        // The earlier row is back in line, as after a takeover.
        await withoutTransitionGuard(
            sql,
            (tx) => tx`update job set status = 'queued', lease_token = null, lease_expires_at = now()
                       where org_id = ${ORG} and id = ${root.id}`
        );

        const reclaim = await claimNext();

        expect(reclaim.id).toBe(root.id);
        expect(reclaim.attachments).toEqual([manifest(root.id, rootFile)]);
        await finish(reclaim);
        await finish(await claimNext());
    });

    it('drops the files of a removed thread, never answering for them', async () => {
        const f = await file();
        const { root } = await finishedRoot([f]);
        expect(await effectiveAttachments(sql, ORG, root.id)).toHaveLength(1);

        await sql`update input_attachment set state = 'deleting' where org_id = ${ORG} and id = ${f.id}`;

        expect(await effectiveAttachments(sql, ORG, root.id)).toEqual([]);
    });
});

describe.runIf(enabled)('the review claim attachment manifest', () => {
    /** The caller's review claim: the caller must be running, so it is claimed first. */
    const reviewOf = async (callerId: string, callerClaim: Claim, key: string) => {
        const asked = await store.requestReview(callerId, callerClaim.leaseToken, {
            key,
            profile: 'security',
            revision: 'h:2',
            ref: reviewRefOf(callerId, key),
        });
        if (!('claim' in asked) || !asked.claim) throw new Error('no live review claim');
        return asked.claim;
    };

    it('hands a review of a follow-up exactly the follow-up set', async () => {
        const [rootFile, own] = [await file(), await file()];
        const { root } = await finishedRoot([rootFile]);
        const next = await followUp(root.id, [own]);
        const caller = await claimNext();
        expect(caller.id).toBe(next.id);

        const review = await reviewOf(caller.id, caller, 'k1');

        expect(review.attachments).toEqual([manifest(root.id, rootFile), manifest(next.id, own)]);
        await store.complete(review.id, review.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        await finish(caller);
    });

    it('hands a review of the root only the root files, whatever a later follow-up adds', async () => {
        const [rootFile, later] = [await file(), await file()];
        const created = unwrap(
            await store.create('do the work', ALICE.id, {
                repo: 'acme/web',
                executor: null,
                attachmentIds: [rootFile.id],
            })
        );
        const caller = await claimNext();
        const review = await reviewOf(caller.id, caller, 'k2');
        expect(review.attachments).toEqual([manifest(created.id, rootFile)]);
        await store.complete(review.id, review.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        await finish(caller);

        await followUp(created.id, [later]);

        expect(await effectiveAttachments(sql, ORG, review.id)).toEqual([expect.objectContaining({ id: rootFile.id })]);
        await finish(await claimNext());
    });

    it('fails the read, rather than answering empty, when the reviewed row is missing', async () => {
        const f = await file();
        const created = unwrap(
            await store.create('do the work', ALICE.id, { repo: 'acme/web', executor: null, attachmentIds: [f.id] })
        );
        const caller = await claimNext();
        const review = await reviewOf(created.id, caller, 'k3');
        await sql`update job set review_of = ${randomUUID()} where org_id = ${ORG} and id = ${review.id}`;

        await expect(effectiveAttachments(sql, ORG, review.id)).rejects.toThrow();
        await expect(effectiveAttachments(sql, ORG, randomUUID())).rejects.toThrow();
        await sql`update job set review_of = ${created.id} where org_id = ${ORG} and id = ${review.id}`;
        await store.complete(review.id, review.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        await finish(caller);
    });
});

describe.runIf(enabled)('replay claim', () => {
    /** A claimed, finished root named 'work' that carried `files`, with its start recorded. */
    const finishedSource = async (files: { id: string }[], baseBranch: string | null = null) => {
        const source = unwrap(
            await store.create('work', ALICE.id, {
                repo: 'acme/web',
                executor: null,
                baseBranch,
                attachmentIds: files.map((f) => f.id),
            })
        );
        await recordStart(sql, ORG, source.id, SHA_A);
        await finish(await claimNext());
        return source;
    };

    const startReplayOf = async (source: { id: string }) => {
        const result = await store.createReplay(
            { source: source.id, requesterId: BOB.id, overrides: {} },
            readersAnswering(null, null)
        );
        if (result.result !== 'created') throw new Error(`not created: ${JSON.stringify(result)}`);
        return result;
    };

    const reviewOf = async (callerId: string, callerClaim: Claim, key: string) => {
        const asked = await store.requestReview(callerId, callerClaim.leaseToken, {
            key,
            profile: 'security',
            revision: 'h:2',
            ref: reviewRefOf(callerId, key),
        });
        if (!('claim' in asked) || !asked.claim) throw new Error('no live review claim');
        return asked.claim;
    };

    const isReplay = async (id: string) =>
        (await sql<{ is_replay: boolean }[]>`select is_replay from job where org_id = ${ORG} and id = ${id}`)[0]!
            .is_replay;

    it('claims as an ordinary queued root, run as the requester', async () => {
        const source = await finishedSource([], 'release');
        const replayRoot = await startReplayOf(source);
        const claim = await claimNext();
        expect(claim.id).toBe(replayRoot.id);
        expect(claim.rootJobId).toBe(claim.id);
        expect(claim.command).toBe('work');
        expect(claim.baseBranch).toBe('release');
        expect(claim.userId).toBe(BOB.id);
        expect(claim.gatewayToken).toMatch(GATEWAY_TOKEN_PATTERN);
        await finish(claim);
    });

    it('hands a replay claim the source root files', async () => {
        const [f1, f2] = [await file('one.txt'), await file('two.txt')];
        const source = await finishedSource([f1, f2]);
        await startReplayOf(source);
        const claim = await claimNext();
        expect(claim.attachments).toEqual([manifest(source.id, f1), manifest(source.id, f2)]);
        await finish(claim);
    });

    it('leaves out files bound to a later turn of the source', async () => {
        const [f1, f2] = [await file('one.txt'), await file('two.txt')];
        const source = await finishedSource([f1]);
        await followUp(source.id, [f2]);
        await finish(await claimNext());
        await startReplayOf(source);
        const claim = await claimNext();
        expect(claim.attachments).toEqual([manifest(source.id, f1)]);
        await finish(claim);
    });

    it('hands a review of a replay the same set', async () => {
        const f1 = await file('one.txt');
        const source = await finishedSource([f1]);
        await startReplayOf(source);
        const claim = await claimNext();
        const review = await reviewOf(claim.id, claim, 'k1');
        expect(review.attachments).toEqual([manifest(source.id, f1)]);
        await store.complete(review.id, review.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        await finish(claim);
    });

    it('hands a replay of a task without files an empty manifest', async () => {
        const source = await finishedSource([]);
        await startReplayOf(source);
        const claim = await claimNext();
        expect(claim.attachments).toEqual([]);
        await finish(claim);
    });

    it('a reviewer a replay spawns is a replay, an ordinary reviewer is not', async () => {
        const source = await finishedSource([]);
        await startReplayOf(source);
        const replayClaim = await claimNext();
        const replayReview = await reviewOf(replayClaim.id, replayClaim, 'k1');
        await store.complete(replayReview.id, replayReview.leaseToken, {
            status: 'succeeded',
            exitCode: 0,
            output: 'ok',
        });
        await finish(replayClaim);

        unwrap(await store.create('plain', ALICE.id, { repo: 'acme/web', executor: null }));
        const ordinaryClaim = await claimNext();
        const ordinaryReview = await reviewOf(ordinaryClaim.id, ordinaryClaim, 'k2');
        await store.complete(ordinaryReview.id, ordinaryReview.leaseToken, {
            status: 'succeeded',
            exitCode: 0,
            output: 'ok',
        });
        await finish(ordinaryClaim);

        expect(await isReplay(replayReview.id)).toBe(true);
        expect(await isReplay(ordinaryReview.id)).toBe(false);
    });

    it('hands a follow-up on a replay what it names, not the source’s, and a review of it the same', async () => {
        const [one, two] = [await version('one'), await version('two')];
        const source = unwrap(
            await store.create('work', ALICE.id, { repo: 'acme/web', executor: null, artifactIds: [one.id] })
        );
        await recordStart(sql, ORG, source.id, SHA_A);
        await finish(await claimNext());
        await startReplayOf(source);
        const replayClaim = await claimNext();
        expect(artifactIdsOf(replayClaim)).toEqual([one.id]);
        await finish(replayClaim);

        const next = await followUpNaming(replayClaim.id, [two], BOB.id);
        const claim = await claimNext();
        expect(claim.id).toBe(next.id);
        expect(artifactIdsOf(claim)).toEqual([two.id]);
        const review = await reviewOf(claim.id, claim, 'k-artifacts');
        expect(artifactIdsOf(review)).toEqual([two.id]);
        await store.complete(review.id, review.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        await finish(claim);
    });

    it('keeps a queued replay’s versions when its source and the producer both expire', async () => {
        const one = await version('one', '# kept');
        const source = unwrap(
            await store.create('work', ALICE.id, { repo: 'acme/web', executor: null, artifactIds: [one.id] })
        );
        await recordStart(sql, ORG, source.id, SHA_A);
        await finish(await claimNext());
        const replay = await startReplayOf(source);

        await store.removeThread(source.id, null);
        await store.removeThread(one.producerRootJobId, null);

        const claim = await claimNext();
        expect(claim.id).toBe(replay.id);
        expect(artifactIdsOf(claim)).toEqual([one.id]);
        const [row] = await sql<
            { body: string }[]
        >`select body from artifact_version where org_id = ${ORG} and id = ${one.id}`;
        expect(row?.body).toBe('# kept');
        await finish(claim);
    });

    it('a replay whose copy of the grants fails leaves no run behind', async () => {
        const one = await version('one');
        const source = unwrap(
            await store.create('work', ALICE.id, { repo: 'acme/web', executor: null, artifactIds: [one.id] })
        );
        await recordStart(sql, ORG, source.id, SHA_A);
        await finish(await claimNext());
        const count = async () =>
            (await sql<{ n: number }[]>`select count(*)::int as n from job where org_id = ${ORG}`)[0]!.n;
        const before = await count();
        await sql`create or replace function artifact_grant_copy_fails() returns trigger language plpgsql as
            $$ begin raise exception 'copy refused'; end; $$`;
        await sql`create trigger artifact_grant_copy_fails before insert on artifact_grant
            for each row execute function artifact_grant_copy_fails()`;
        try {
            await expect(
                store.createReplay(
                    { source: source.id, requesterId: BOB.id, overrides: {} },
                    readersAnswering(null, null)
                )
            ).rejects.toThrow(/copy refused/);
            expect(await count()).toBe(before);
        } finally {
            await sql`drop trigger artifact_grant_copy_fails on artifact_grant`;
        }
    });
});

describe.runIf(enabled)('published artifact versions in the claim', () => {
    it('a claim lists only its own request’s versions', async () => {
        const [one, two] = [await version('one'), await version('two')];
        const root = unwrap(
            await store.create('work', ALICE.id, { repo: 'acme/web', executor: null, artifactIds: [one.id] })
        );
        const first = await claimNext();
        expect(first.id).toBe(root.id);
        expect(first.attachments).toEqual([
            expect.objectContaining({ id: one.id, name: 'one v1', mediaType: 'text/markdown', sha256: one.sha256 }),
        ]);
        await finish(first);

        const next = await followUpNaming(root.id, [two]);
        const claim = await claimNext();
        expect(claim.id).toBe(next.id);
        expect(artifactIdsOf(claim)).toEqual([two.id]);
        await finish(claim);
    });

    it('a wake keeps the versions of the request it continues', async () => {
        const one = await version('one');
        const root = unwrap(
            await store.create('work', ALICE.id, { repo: 'acme/web', executor: null, artifactIds: [one.id] })
        );
        await finish(await claimNext());
        const woken = unwrap(
            await sql.begin((tx) =>
                followUpInTx(tx, {
                    orgId: ORG,
                    parentId: root.id,
                    command: 'carry on',
                    createdBy: ALICE.id,
                    continuation: true,
                })
            )
        );
        const claim = await claimNext();
        expect(claim.id).toBe(woken.id);
        expect(artifactIdsOf(claim)).toEqual([one.id]);
        await finish(claim);
    });

    it('a retry holds the versions of the request it repeats, after a create and after a follow-up', async () => {
        const [one, two] = [await version('one'), await version('two')];
        const root = unwrap(
            await store.create('work', ALICE.id, { repo: 'acme/web', executor: null, artifactIds: [one.id] })
        );
        const failed = await claimNext();
        await store.complete(failed.id, failed.leaseToken, { status: 'failed', exitCode: 1, output: 'no' });
        const retry = unwrap(await store.createRetry(root.id, ALICE.id));
        const again = await claimNext();
        expect(again.id).toBe(retry.id);
        expect(artifactIdsOf(again)).toEqual([one.id]);
        await finish(again);

        const next = await followUpNaming(root.id, [two]);
        const second = await claimNext();
        expect(second.id).toBe(next.id);
        await store.complete(second.id, second.leaseToken, { status: 'failed', exitCode: 1, output: 'no' });
        const secondRetry = unwrap(await store.createRetry(next.id, ALICE.id));
        const last = await claimNext();
        expect(last.id).toBe(secondRetry.id);
        expect(artifactIdsOf(last)).toEqual([two.id]);
        await finish(last);
    });
});
