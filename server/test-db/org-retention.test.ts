import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createArtifactStore } from '../src/db/artifact-store.js';
import { publishArtifactVersion } from '../src/db/artifact-version-store.js';
import { createFilesystemStore } from '../src/artifacts/fs-store.js';
import type { ObjectStore } from '../src/artifacts/object-store.js';
import { type OrgRetentionDeps, orgRetentionView, runRetentionPass } from '../src/db/org-retention.js';
import { crossOrgPool, requestPools } from '../src/db/pool.js';
import { createSecretRef } from '../src/secrets/secret-input.js';
import type { SecretIdentity } from '../src/secrets/secret-store.js';
import { testSecretStore } from './env-secrets-harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, type CraftShape } from './fixtures-jobs.js';
import { archiveAct, uncommittedArchive } from './fixtures-stop.js';
import { useTestDb } from './harness.js';

/**
 * The retention pass (`org-retention.ts`, docs/retention.md): each active org's settled threads past its window are
 * deleted whole — secrets, objects, rows — while active and suspended work, audit and usage rows stay; a lower window
 * waits a 30-day notice and a higher one applies at once.
 */
const org = testOrg();
const other = testOrg();
const user = testUser('retention');
const db = useTestDb({ orgs: [org, other], users: [user], max: 6 });
const enabled = Boolean(db.url);

const PREFIX = 'factory/';
const DAY = 1440;
const HOUR = 60;
const bytes = (text: string) => new TextEncoder().encode(text);

let objects: ObjectStore;
let lines: string[];

beforeEach(async () => {
    if (!enabled) return;
    objects = createFilesystemStore(await mkdtemp(join(tmpdir(), 'factory-retention-')));
    lines = [];
});

const deps = (over: Partial<OrgRetentionDeps> = {}): OrgRetentionDeps => ({
    sql: db.sql,
    secrets: testSecretStore(db.sql),
    objects,
    prefix: PREFIX,
    planDefaults: { retentionDays: 7 },
    log: (line) => lines.push(line),
    // No writer is in flight here; the drain is pinned by org-retention.fence.test.ts.
    writeDrainMs: 0,
    ...over,
});

/** The org's window as if the pass had already applied it (no notice pending). */
const settle = (orgId: string, days: number) => db.sql`
    insert into org_retention (org_id, effective_days) values (${orgId}, ${days})
    on conflict (org_id) do update set effective_days = excluded.effective_days, pending_days = null, pending_from = null
`;
const push = (orgId: string, days: number) => db.sql`
    insert into org_plan (org_id, plan, version, max_retention_days) values (${orgId}, 'pro', 1, ${days})
    on conflict (org_id) do update set max_retention_days = excluded.max_retention_days
`;

/** A settled one-run thread that finished `finishedMinutesAgo` ago. */
const thread = (orgId: string, finishedMinutesAgo: number, shape: CraftShape = {}) =>
    craftJob(
        { sql: db.sql, org: orgId, author: user.id },
        { status: 'succeeded', createdMinutesAgo: finishedMinutesAgo + HOUR, finishedMinutesAgo, ...shape }
    );
const present = async (id: string) => (await db.sql`select 1 from job where id = ${id}`).length === 1;
const pass = (over: Partial<OrgRetentionDeps> = {}) => runRetentionPass(deps(over));
const ageNotice = (orgId: string, days: number) =>
    db.sql`update org_retention set pending_from = now() - make_interval(days => ${days}) where org_id = ${orgId}`;

async function chunkOf(orgId: string, root: string, job = root): Promise<string> {
    const artifacts = createArtifactStore({ sql: db.sql, orgId, ready: Promise.resolve(), objects, prefix: PREFIX });
    const ref = {
        member: 'member-1',
        root,
        job,
        claimSeq: 1,
        executor: 'claude-code',
        session: randomUUID(),
        stream: 'raw',
    };
    const put = await artifacts.putChunk(ref, 0, bytes('transcript'));
    if (put.result !== 'stored') throw new Error(`seed chunk not stored: ${put.result}`);
    return put.key;
}
const objectsUnder = (orgId: string) => objects.list(`${PREFIX}${orgId}/`);
/** Makes `review` a named-profile review of `of`. */
const reviewOf = (review: string, of: string) => db.sql`
    update job set review_of = ${of}, review_key = ${randomUUID()}, review_profile = 'reviewer', review_spec = '{}',
                   review_revision = 'abc', review_ref = 'refs/heads/main'
    where id = ${review}
`;

describe.skipIf(!enabled)('the window', () => {
    it('expires a Free thread settled just past 7 days and keeps one just inside', async () => {
        await settle(org, 7);
        const past = await thread(org, 7 * DAY + HOUR);
        const inside = await thread(org, 7 * DAY - HOUR);
        await pass();
        expect(await present(past)).toBe(false);
        expect(await present(inside)).toBe(true);
    });

    it('keeps a Pro thread for 180 days', async () => {
        await push(org, 180);
        await settle(org, 180);
        const past = await thread(org, 180 * DAY + HOUR);
        const inside = await thread(org, 179 * DAY);
        await pass();
        expect(await present(past)).toBe(false);
        expect(await present(inside)).toBe(true);
    });

    it('reads the days an Enterprise plan pushed, and applies the longer window at once', async () => {
        await settle(org, 7);
        await push(org, 400);
        const month = await thread(org, 30 * DAY);
        await pass();
        expect(await present(month)).toBe(true);
        const [row] = await db.sql`select effective_days, pending_days from org_retention where org_id = ${org}`;
        expect(row).toEqual({ effective_days: 400, pending_days: null });
        expect(await orgRetentionView(db.sql, org, { retentionDays: 7 })).toEqual({ days: 400, pending: null });
    });

    it('gives an org with no window yet (every org at rollout) the 30-day notice before anything is deleted', async () => {
        const old = await thread(org, 365 * DAY);
        await pass();
        await pass();
        expect(await present(old)).toBe(true);
        const [row] = await db.sql`select effective_days, pending_days from org_retention where org_id = ${org}`;
        expect(row).toEqual({ effective_days: null, pending_days: 7 });
        const audit = await db.sql`
            select actor_kind, detail from audit_event where org_id = ${org} and action = 'org.retention_downgrade'
        `;
        expect(audit).toHaveLength(1);
        expect(audit[0]).toMatchObject({ actor_kind: 'system', detail: { fromDays: null, toDays: 7 } });
        const view = await orgRetentionView(db.sql, org, { retentionDays: 7 });
        expect(view.days).toBeNull();
        expect(view.pending?.days).toBe(7);

        await ageNotice(org, 30);
        await pass();
        expect(await present(old)).toBe(false);
    });

    it('applies a downgrade only once its 30-day notice has run', async () => {
        await settle(org, 180);
        const old = await thread(org, 100 * DAY);
        await pass();
        await ageNotice(org, 29);
        await pass();
        expect(await present(old)).toBe(true);
        await ageNotice(org, 30);
        await pass();
        expect(await present(old)).toBe(false);
        const [row] = await db.sql`select effective_days, pending_days from org_retention where org_id = ${org}`;
        expect(row).toEqual({ effective_days: 7, pending_days: null });
    });

    it('expires nothing where no window is set: a self-hosted board with no default', async () => {
        const old = await thread(org, 3650 * DAY);
        await pass({ planDefaults: {} });
        expect(await present(old)).toBe(true);
    });

    it("never applies one org's window to another org's threads", async () => {
        await settle(org, 7);
        await settle(other, 30);
        const mine = await thread(org, 10 * DAY);
        const theirs = await thread(other, 10 * DAY);
        await pass();
        expect(await present(mine)).toBe(false);
        expect(await present(theirs)).toBe(true);
    });
});

describe.skipIf(!enabled)('what never expires', () => {
    it('keeps a thread with an active member, however old its root', async () => {
        await settle(org, 7);
        for (const status of ['queued', 'running'] as const) {
            const root = await thread(org, 30 * DAY);
            await craftJob(
                { sql: db.sql, org, author: user.id },
                { parent: root, status, createdMinutesAgo: 20 * DAY }
            );
            await pass();
            expect(await present(root), status).toBe(true);
        }
    });

    it('a waiting thread does not expire', async () => {
        await settle(org, 7);
        const waiting = await thread(org, 30 * DAY);
        await db.sql`
            insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
            values (${org}, ${waiting}, ${waiting}, ${waiting}, array[gen_random_uuid()], 'all', now() + interval '7 days')`;
        await pass();
        expect(await present(waiting)).toBe(true);

        await db.sql`
            update task_wait set state = 'cancelled', cancel_reason = 'closed', settled_at = now()
            where org_id = ${org} and parent_root_job_id = ${waiting}`;
        await pass();
        expect(await present(waiting)).toBe(false);
    });

    it('keeps an archived thread past the window, and deletes it once unarchived', async () => {
        await settle(org, 7);
        const archived = await thread(org, 30 * DAY);
        const plain = await thread(org, 30 * DAY);
        await db.sql`update job set archived_at = now() where id = ${archived}`;

        await pass();
        expect(await present(archived)).toBe(true);
        expect(await present(plain)).toBe(false);

        await db.sql`update job set archived_at = null where id = ${archived}`;
        await pass();
        expect(await present(archived)).toBe(false);
    });

    it('deletes nothing of a suspended org, its interrupted runs queued again included', async () => {
        await settle(org, 7);
        const settled = await thread(org, 30 * DAY);
        const interrupted = await craftJob(
            { sql: db.sql, org, author: user.id },
            { status: 'queued', createdMinutesAgo: 30 * DAY }
        );
        await db.sql`update organization set status = 'suspended', operator_status = 'suspended' where id = ${org}`;
        await pass();
        expect(await present(settled)).toBe(true);
        expect(await present(interrupted)).toBe(true);
    });

    it('keeps an old review whose thread is active, and a thread whose review settled inside the window', async () => {
        await settle(org, 7);
        const active = await thread(org, 30 * DAY);
        await craftJob({ sql: db.sql, org, author: user.id }, { parent: active, status: 'running' });
        const oldReview = await thread(org, 30 * DAY);
        await reviewOf(oldReview, active);

        const settled = await thread(org, 30 * DAY);
        const freshReview = await thread(org, DAY);
        await reviewOf(freshReview, settled);
        await pass();
        for (const id of [active, oldReview, settled, freshReview]) expect(await present(id)).toBe(true);
    });

    it('takes a thread’s reviews with it', async () => {
        await settle(org, 7);
        const root = await thread(org, 30 * DAY);
        const review = await thread(org, 29 * DAY);
        await reviewOf(review, root);
        await chunkOf(org, review);
        await pass();
        expect(await present(root)).toBe(false);
        expect(await present(review)).toBe(false);
        expect(await objectsUnder(org)).toEqual([]);
    });
});

/** A settled thread started by `parent`'s task (the orchestrator link sits on the child's root row). */
const childOf = async (orgId: string, parent: string, finishedMinutesAgo: number, shape: CraftShape = {}) => {
    const id = await thread(orgId, finishedMinutesAgo, shape);
    await db.sql`update job set orchestrator_root_job_id = ${parent} where id = ${id}`;
    return id;
};
const unitOf = async (root: string) =>
    (await db.sql<{ unit: string }[]>`select unit from thread_expiry where root_job_id = ${root}`)[0]?.unit;

describe.skipIf(!enabled)('a task and everything below it', () => {
    it('expires a coordinator with everything two levels below in one unit', async () => {
        await settle(org, 7);
        const top = await thread(org, 30 * DAY);
        const mid = await childOf(org, top, 30 * DAY);
        const leaf = await childOf(org, mid, 30 * DAY);
        await chunkOf(org, leaf);
        await pass({ writeDrainMs: 60_000 });
        expect(await unitOf(top)).toBe(`thread:${top}`);
        expect(await unitOf(mid)).toBe(`thread:${top}`);
        expect(await unitOf(leaf)).toBe(`thread:${top}`);
        await db.sql`update thread_expiry set stamped_at = now() - interval '1 day'`;
        await pass({ writeDrainMs: 60_000 });
        for (const id of [top, mid, leaf]) expect(await present(id)).toBe(false);
        expect(await objectsUnder(org)).toEqual([]);
    });

    it('keeps a stopped coordinator and its open fence while a task below it runs', async () => {
        await settle(org, 7);
        const top = await thread(org, 30 * DAY, { status: 'stopped' });
        const child = await childOf(org, top, 30 * DAY, {
            status: 'running',
            createdMinutesAgo: 30 * DAY,
            startedMinutesAgo: 30 * DAY,
        });
        await db.sql`insert into task_stop (org_id, root_job_id, stopped_at) values (${org}, ${top}, now())`;

        await pass();

        for (const id of [top, child]) expect(await present(id)).toBe(true);
        expect(await db.sql`select 1 from task_stop where org_id = ${org} and root_job_id = ${top}`).toHaveLength(1);
    });

    it('keeps all of them while one below runs, waits, or is inside the window', async () => {
        await settle(org, 7);
        const shapes: CraftShape[] = [
            { status: 'running', createdMinutesAgo: 30 * DAY, startedMinutesAgo: 30 * DAY },
            { status: 'queued', createdMinutesAgo: 30 * DAY },
            { status: 'succeeded', createdMinutesAgo: 2 * DAY, finishedMinutesAgo: DAY },
        ];
        for (const shape of shapes) {
            const top = await thread(org, 30 * DAY);
            const child = await childOf(org, top, 30 * DAY);
            const grandchild = await childOf(org, child, 30 * DAY, shape);
            await pass();
            for (const id of [top, child, grandchild]) expect(await present(id), JSON.stringify(shape)).toBe(true);
            expect(await unitOf(top)).toBeUndefined();
        }
        const waiting = await thread(org, 30 * DAY);
        const below = await childOf(org, waiting, 30 * DAY);
        await db.sql`
            insert into workflow_wait (org_id, root_job_id, reason, repo, pr_number)
            values (${org}, ${below}, 'review', 'acme/widgets', 7)
        `;
        await pass();
        for (const id of [waiting, below]) expect(await present(id), 'wait').toBe(true);
    });

    it('an archived task keeps everything above it, and a settled sibling subtree still goes', async () => {
        await settle(org, 7);
        const top = await thread(org, 30 * DAY);
        const archived = await childOf(org, top, 30 * DAY);
        await db.sql`update job set archived_at = now() where id = ${archived}`;
        const sibling = await childOf(org, top, 30 * DAY);
        const siblingLeaf = await childOf(org, sibling, 30 * DAY);
        await pass();
        expect(await present(top)).toBe(true);
        expect(await present(archived)).toBe(true);
        expect(await present(sibling)).toBe(false);
        expect(await present(siblingLeaf)).toBe(false);
        // The kept parent keeps its link to the archived child.
        const [row] = await db.sql`select orchestrator_root_job_id as parent from job where id = ${archived}`;
        expect(row?.parent).toBe(top);
    });

    it('a failed subtree read stamps nothing', async () => {
        await settle(org, 7);
        const top = await thread(org, 30 * DAY);
        const child = await childOf(org, top, 30 * DAY);
        const failing = new Proxy(db.sql, {
            get(target, prop, receiver) {
                if (prop !== 'begin') return Reflect.get(target, prop, receiver) as unknown;
                return (run: (tx: unknown) => Promise<unknown>) =>
                    target.begin((tx) =>
                        run(
                            new Proxy(tx, {
                                apply(inner, self, args: unknown[]) {
                                    const strings = args[0] as readonly string[] | undefined;
                                    if (Array.isArray(strings) && strings.join('').includes('recursive subtree')) {
                                        return Promise.reject(new Error('read failed'));
                                    }
                                    return Reflect.apply(inner, self, args) as unknown;
                                },
                            })
                        )
                    );
            },
        });
        await pass({ sql: failing as typeof db.sql });
        expect(await db.sql`select 1 from thread_expiry`).toHaveLength(0);
        for (const id of [top, child]) expect(await present(id)).toBe(true);
    });

    it('a child already stamped on its own is finished before its parent is judged', async () => {
        await settle(org, 7);
        const top = await thread(org, 30 * DAY);
        const child = await childOf(org, top, 30 * DAY);
        await db.sql`insert into thread_expiry (org_id, root_job_id, unit) values (${org}, ${child}, ${`thread:${child}`})`;
        await pass();
        // The child's own unit is finished; the parent was refused in this pass, as its subtree held a foreign stamp.
        expect(await present(child)).toBe(false);
        expect(await present(top)).toBe(true);
        await pass();
        expect(await present(top)).toBe(false);
    });
});

/** A tree of three settled tasks, the middle one below the first and the last below the middle. */
const tree = async (): Promise<[string, string, string]> => {
    const top = await thread(org, 30 * DAY);
    const mid = await childOf(org, top, 30 * DAY);
    const leaf = await childOf(org, mid, 30 * DAY);
    return [top, mid, leaf];
};
const stamps = async () => (await db.sql`select 1 from thread_expiry where rows_deleted_at is null`).length;

describe.skipIf(!enabled)('the deletion of a tree', () => {
    it('a missing, null or malformed answer at the deletion start deletes nothing', async () => {
        await settle(org, 7);
        const answers: unknown[][] = [[], [{ n: 3, ok: null }], [{}]];
        for (const answer of answers) {
            const all = await tree();
            const garbled = new Proxy(db.sql, {
                get(target, prop, receiver) {
                    if (prop !== 'begin') return Reflect.get(target, prop, receiver) as unknown;
                    return (run: (tx: unknown) => Promise<unknown>) =>
                        target.begin((tx) =>
                            run(
                                new Proxy(tx, {
                                    apply(inner, self, args: unknown[]) {
                                        const text = ((args[0] as readonly string[] | undefined) ?? []).join('');
                                        if (text.includes('bool_and') && text.includes('review_of is null')) {
                                            return Promise.resolve(answer);
                                        }
                                        return Reflect.apply(inner, self, args) as unknown;
                                    },
                                })
                            )
                        );
                },
            });
            await pass({ sql: garbled as typeof db.sql });
            for (const id of all) expect(await present(id), JSON.stringify(answer)).toBe(true);
            await db.sql`delete from thread_expiry`;
            await db.sql`delete from job where id = any(${all}::uuid[])`;
        }
    });

    it('a unit whose rows are already gone is finished', async () => {
        await settle(org, 7);
        const all = await tree();
        await pass({ writeDrainMs: 60_000 });
        expect(await stamps()).toBe(3);
        await db.sql`update job set orchestrator_root_job_id = null where id = any(${all}::uuid[])`;
        await db.sql`delete from job where id = any(${all}::uuid[])`;
        await pass({ writeDrainMs: 0 });
        expect(await stamps()).toBe(0);
        expect(lines.at(-1)).toContain('"expired":1');
    });

    it('an upgrade between stamp and deletion revives the whole tree', async () => {
        await settle(org, 7);
        const all = await tree();
        await pass({ writeDrainMs: 60_000 });
        expect(await stamps()).toBe(3);
        await settle(org, 400);
        await pass({ writeDrainMs: 0 });
        expect(await stamps()).toBe(0);
        for (const id of all) expect(await present(id)).toBe(true);
    });

    it('a task that appeared below the unit after its stamp revives it, and goes on its own', async () => {
        await settle(org, 7);
        const [top, mid, leaf] = await tree();
        await pass({ writeDrainMs: 60_000 });
        const late = await childOf(org, leaf, 30 * DAY);
        await pass({ writeDrainMs: 0 });
        // The unit no longer holds everything below its roots: it is revived, never deleted around the late task.
        for (const id of [top, mid, leaf]) expect(await present(id)).toBe(true);
        expect(await stamps()).toBe(0);
        expect(await present(late)).toBe(false);
        await pass();
        for (const id of [top, mid, leaf]) expect(await present(id)).toBe(false);
    });

    it('finishes a unit whose deletion an older board began, and keeps its child', async () => {
        await settle(org, 7);
        const parent = await thread(org, 30 * DAY);
        const child = await childOf(org, parent, DAY);
        // An older board stamped the parent alone and began deleting it; the link now refuses the row step.
        await db.sql`
            insert into thread_expiry (org_id, root_job_id, unit, stamped_at, deleting_at)
            values (${org}, ${parent}, ${`thread:${parent}`}, now() - interval '1 day', now() - interval '1 day')
        `;
        await pass();
        expect(await present(parent)).toBe(false);
        expect(await present(child)).toBe(true);
        const [row] = await db.sql`select orchestrator_root_job_id as p from job where id = ${child}`;
        expect(row?.p).toBeNull();
        expect(await stamps()).toBe(0);
        expect(lines.join('\n')).toContain('"event":"retention.links_cleared","cleared":1');
        expect(lines.join('\n')).not.toContain(parent);
    });

    it('a blocked coordinator takes no place of the pass: more of them than it holds starve nothing', async () => {
        await settle(org, 7);
        for (let n = 0; n < 3; n += 1) {
            const blocked = await thread(org, 40 * DAY);
            await childOf(org, blocked, DAY);
        }
        const single = await thread(org, 30 * DAY);
        const top = await thread(org, 30 * DAY);
        const below = await childOf(org, top, 30 * DAY);
        await pass({ threadsPerPass: 2 });
        for (const id of [single, top, below]) expect(await present(id)).toBe(false);
    });

    it('a unit that keeps failing does not hold the place of a newer one', async () => {
        await settle(org, 7);
        const failing = await thread(org, 40 * DAY);
        await chunkOf(org, failing);
        const fine = await thread(org, 30 * DAY);
        // Stamp both; only the older one fails to delete, and the bound is one unit per pass.
        const broken = { objects: { ...objects, delete: () => Promise.reject(new Error('store down')) } };
        await pass({ ...broken, threadsPerPass: 1 });
        await pass({ ...broken, threadsPerPass: 1 });
        await pass({ ...broken, threadsPerPass: 1 });
        expect(await present(failing)).toBe(true);
        expect(await present(fine)).toBe(false);
    });

    it('one failed object delete keeps every row of the tree, and the next pass finishes', async () => {
        await settle(org, 7);
        const all = await tree();
        await chunkOf(org, all[0]);
        await chunkOf(org, all[2]);
        await pass({ objects: { ...objects, delete: () => Promise.reject(new Error('store down')) } });
        for (const id of all) expect(await present(id)).toBe(true);
        expect(await stamps()).toBe(3);
        await pass();
        for (const id of all) expect(await present(id)).toBe(false);
        expect(await objectsUnder(org)).toEqual([]);
    });
});

describe.skipIf(!enabled)('what is deleted and what is kept', () => {
    it('deletes the thread’s objects, index rows and PR links, queues its volume reclaim, and keeps audit and usage', async () => {
        await settle(org, 7);
        const root = await thread(org, 30 * DAY);
        const follow = await thread(org, 20 * DAY, { parent: root });
        await chunkOf(org, root);
        await chunkOf(org, root, follow);
        await db.sql`
            insert into job_execution (org_id, job_id, claim_seq, root_job_id, created_at)
            values (${org}, ${root}, 1, ${root}, now() - interval '30 days')
        `;
        await db.sql`
            insert into audit_event (org_id, actor_kind, actor_id, action, target, detail)
            values (${org}, 'system', null, 'org.activate', ${org}, '{}')
        `;
        await pass();

        expect(await present(root)).toBe(false);
        expect(await present(follow)).toBe(false);
        expect(await objectsUnder(org)).toEqual([]);
        expect(await db.sql`select 1 from artifact_chunk where org_id = ${org}`).toHaveLength(0);
        expect(await db.sql`select 1 from task_reclaim where org_id = ${org} and root_job_id = ${root}`).toHaveLength(
            1
        );
        const [execution] =
            await db.sql`select removed_at from job_execution where org_id = ${org} and job_id = ${root}`;
        expect(execution?.removed_at).not.toBeNull();
        expect(await db.sql`select 1 from audit_event where org_id = ${org} and action = 'org.activate'`).toHaveLength(
            1
        );
    });

    it('a version outlives its producer while a grant exists, and goes with the last one', async () => {
        await settle(org, 7);
        const producer = await thread(org, 7 * DAY + HOUR);
        const grantee = await thread(org, HOUR);
        const version = await publishArtifactVersion(db.sql, {
            orgId: org,
            producerJobId: producer,
            name: 'plan',
            mediaType: 'text/markdown',
            body: '# plan',
        });
        await db.sql`
            insert into artifact_grant (org_id, version_id, root_job_id, job_id)
            values (${org}, ${version.id}, ${grantee}, ${grantee})
        `;
        const versions = () => db.sql`select id from artifact_version where org_id = ${org} and id = ${version.id}`;

        await pass();
        expect(await present(producer)).toBe(false);
        expect(await present(grantee)).toBe(true);
        expect(await versions()).toHaveLength(1);

        await db.sql`
            update job set created_at = now() - interval '9 days', finished_at = now() - interval '8 days' where id = ${grantee}
        `;
        await pass();
        expect(await present(grantee)).toBe(false);
        expect(await versions()).toHaveLength(0);
    });

    it('a version goes with its producer when no thread holds a grant', async () => {
        await settle(org, 7);
        const producer = await thread(org, 7 * DAY + HOUR);
        const version = await publishArtifactVersion(db.sql, {
            orgId: org,
            producerJobId: producer,
            name: 'plan',
            mediaType: 'text/markdown',
            body: '# plan',
        });
        await pass();
        expect(await db.sql`select id from artifact_version where id = ${version.id}`).toHaveLength(0);
    });

    it('retries a failed object delete, and never reads an unconfirmed list as empty', async () => {
        await settle(org, 7);
        const root = await thread(org, 30 * DAY);
        await chunkOf(org, root);
        const failing: Record<string, Partial<ObjectStore>> = {
            'object-delete-failed': { delete: () => Promise.reject(new Error('store down')) },
            'object-list-failed': { list: () => Promise.resolve(undefined as unknown as string[]) },
        };
        for (const [code, fault] of Object.entries(failing)) {
            await pass({ objects: { ...objects, ...fault } });
            expect(await present(root), code).toBe(true);
            const [stamp] = await db.sql`select last_error from thread_expiry where root_job_id = ${root}`;
            expect(stamp?.last_error).toBe(code);
            expect(lines.at(-1)).toContain(code);
        }
        expect(await objectsUnder(org)).toHaveLength(1);
        await pass();
        expect(await present(root)).toBe(false);
        expect(await objectsUnder(org)).toEqual([]);
    });

    it('retries a failed secret collect, and deletes the thread only once its secret is collected', async () => {
        await settle(org, 7);
        const root = await thread(org, 30 * DAY);
        const store = testSecretStore(db.sql);
        const identity: SecretIdentity = {
            owner: { kind: 'organization', orgId: org },
            scope: { type: 'organization', id: org },
            purpose: 'environment-secret',
            owningRecord: { type: 'job', id: root },
        };
        const ref = createSecretRef();
        const made = await store.create({
            identity,
            ref,
            operationId: await store.issueOperationId(),
            payload: bytes('v'),
        });
        expect(made.ok).toBe(true);

        const down = { ...store, collect: () => Promise.reject(new Error('collector down')) };
        await pass({ secrets: down });
        expect(await present(root)).toBe(true);
        const [stamp] = await db.sql`select last_error from thread_expiry where root_job_id = ${root}`;
        expect(stamp?.last_error).toBe('secret-collect-failed');

        await pass({ secrets: store });
        expect(await present(root)).toBe(false);
        expect(await db.sql`select 1 from secret where ref = ${ref}`).toHaveLength(0);
        expect(await db.sql`select 1 from secret_version where ref = ${ref}`).toHaveLength(0);
    });

    it("expires the org's telemetry older than the window, and no other org's", async () => {
        await settle(org, 7);
        await settle(other, 7);
        const session = randomUUID();
        const foreign = randomUUID();
        await db.sql`insert into telemetry_session_owner (session_id, org_id, created_at)
                     values (${session}, ${org}, now() - interval '30 days')`;
        for (const [id, owner, ageDays] of [
            [session, org, 30],
            [session, org, 1],
            [foreign, null, 30],
        ] as const) {
            await db.sql`
                insert into metric_point (metric, session_id, value, temporality, time, org_id)
                values ('m', ${id}, 1, 'delta', now() - make_interval(days => ${ageDays}), ${owner})
            `;
        }
        await db.sql`
            insert into session_branch (session_id, repo, branch, first_seen, last_seen, org_id)
            values (${session}, 'acme/widgets', 'old', now() - interval '30 days', now() - interval '30 days', ${org}),
                   (${session}, 'acme/widgets', 'new', now() - interval '30 days', now(), ${org})
        `;
        await pass();
        const points = await db.sql<{ session_id: string; days: number }[]>`
            select session_id, extract(day from now() - time)::int as days from metric_point order by days
        `;
        expect(points).toEqual([
            { session_id: session, days: 1 },
            { session_id: foreign, days: 30 },
        ]);
        expect(await db.sql`select branch from session_branch where session_id = ${session}`).toEqual([
            { branch: 'new' },
        ]);
    });
});

describe.skipIf(!enabled)('telemetry with no owner row', () => {
    it("expires an org's old points whose session only a task binding or a branch row names, and keeps recent ones", async () => {
        await settle(org, 7);
        const root = await thread(org, 30 * DAY);
        const bound = randomUUID();
        const branched = randomUUID();
        // Sessions stored before owner rows existed: their org came from a task binding or a branch row.
        await db.sql`
            insert into job_execution (org_id, job_id, claim_seq, root_job_id, created_at)
            values (${org}, ${root}, 1, ${root}, now() - interval '31 days')
        `;
        await db.sql`
            insert into job_execution_session (org_id, job_id, claim_seq, session_id, origin)
            values (${org}, ${root}, 1, ${bound}, 'backfill')
        `;
        await db.sql`
            insert into session_branch (session_id, repo, branch, first_seen, last_seen, org_id)
            values (${branched}, 'acme/widgets', 'main', now() - interval '40 days', now(), ${org})
        `;
        for (const [session, ageDays] of [
            [bound, 30],
            [bound, 1],
            [branched, 30],
            [branched, 1],
        ] as const) {
            await db.sql`
                insert into metric_point (metric, session_id, value, temporality, time, org_id)
                values ('m', ${session}, 1, 'delta', now() - make_interval(days => ${ageDays}), ${org})
            `;
        }
        await pass();
        const points = await db.sql<{ session_id: string; days: number }[]>`
            select session_id, extract(day from now() - time)::int as days from metric_point order by session_id
        `;
        expect(points.map((p) => p.days)).toEqual([1, 1]);
        expect(new Set(points.map((p) => p.session_id))).toEqual(new Set([bound, branched]));
    });
});

describe.skipIf(!enabled)('a cross-org pool of one connection', () => {
    it('completes the pass: no step waits on a second connection while it holds the only one', async () => {
        await settle(org, 7);
        const root = await thread(org, 30 * DAY);
        await chunkOf(org, root);
        const session = randomUUID();
        await db.sql`insert into telemetry_session_owner (session_id, org_id, created_at)
                     values (${session}, ${org}, now() - interval '30 days')`;
        await db.sql`
            insert into metric_point (metric, session_id, value, temporality, time, org_id)
            values ('m', ${session}, 1, 'delta', now() - interval '30 days', ${org})
        `;
        const single = crossOrgPool(db.url as string, { max: 1, statementTimeoutMs: 10_000 });
        try {
            let timer: NodeJS.Timeout | undefined;
            const stuck = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('the pass waited on a second connection')), 10_000);
            });
            await Promise.race([pass({ sql: single }), stuck]).finally(() => clearTimeout(timer));
        } finally {
            await single.end({ timeout: 1 });
        }
        expect(await present(root)).toBe(false);
        expect(await objectsUnder(org)).toEqual([]);
        expect(await db.sql`select 1 from metric_point where session_id = ${session}`).toHaveLength(0);
    }, 30_000);
});

describe.skipIf(!enabled)('the pass', () => {
    it('is bounded per org per pass, and the next pass continues', async () => {
        await settle(org, 7);
        const ids = [await thread(org, 30 * DAY), await thread(org, 31 * DAY), await thread(org, 32 * DAY)];
        await pass({ threadsPerPass: 2 });
        expect((await Promise.all(ids.map(present))).filter(Boolean)).toHaveLength(1);
        await pass({ threadsPerPass: 2 });
        expect((await Promise.all(ids.map(present))).filter(Boolean)).toHaveLength(0);
    });

    it('logs one line per org with counts only: no thread id, command or repository', async () => {
        await settle(org, 7);
        const root = await thread(org, 30 * DAY, { command: 'rotate the payroll key', repo: 'acme/payroll' });
        await pass();
        expect(await present(root)).toBe(false);
        const mine = lines.filter((line) => line.includes(org));
        expect(mine).toHaveLength(1);
        for (const secret of [root, 'payroll', 'rotate']) expect(lines.join('\n')).not.toContain(secret);
        const record = JSON.parse(mine[0]!.replace(/^\[retention\] /, ''));
        expect(record).toMatchObject({
            event: 'retention.pass',
            orgId: org,
            days: 7,
            stamped: 1,
            expired: 1,
            errors: [],
        });
    });

    it('never runs under the request role, where a missing org setting reads no rows', async () => {
        await settle(org, 7);
        const old = await thread(org, 30 * DAY);
        const pools = requestPools(
            { databaseUrl: db.url as string, databaseRequestUrl: null },
            { max: 2, statementTimeoutMs: 10_000 }
        );
        try {
            await pass({ sql: pools.request });
        } finally {
            await Promise.all([pools.request, pools.secrets, pools.owner].map((p) => p.end({ timeout: 5 })));
        }
        expect(await present(old)).toBe(true);
        expect(lines).toEqual([expect.stringContaining('retention.refused')]);
    });
});

describe.skipIf(!enabled)('a task below an archived one', () => {
    /** A recent coordinator the person archives, and a settled task below it that is past the window. */
    const archivedAbove = async (archive = true) => {
        const top = await thread(org, HOUR);
        const below = await childOf(org, top, 30 * DAY);
        if (archive) await archiveAct(db.sql, org, top);
        return { top, below };
    };

    it('a settled task below an archived one is kept before the archive reaches it', async () => {
        await settle(org, 7);
        const { top, below } = await archivedAbove();

        await pass();

        expect(await present(top)).toBe(true);
        expect(await present(below)).toBe(true);
        expect(await stamps()).toBe(0);
    });

    it('an archive after the stamp and before the deletion revives the unit', async () => {
        await settle(org, 7);
        const { top, below } = await archivedAbove(false);
        await pass({ writeDrainMs: 60_000 });
        expect(await stamps()).toBe(1);

        await archiveAct(db.sql, org, top);
        await pass({ writeDrainMs: 0 });

        expect(await stamps()).toBe(0);
        expect(await present(below)).toBe(true);
    });

    it('an archive after the deletion began: the unit is finished', async () => {
        await settle(org, 7);
        const { top, below } = await archivedAbove(false);
        await db.sql`
            insert into thread_expiry (org_id, root_job_id, unit, stamped_at, deleting_at)
            values (${org}, ${below}, ${`thread:${below}`}, now() - interval '1 day', now() - interval '1 day')
        `;

        await archiveAct(db.sql, org, top);
        await pass();

        expect(await present(below)).toBe(false);
        expect(await stamps()).toBe(0);
    });

    it('an archive that is not committed yet stamps nothing', async () => {
        await settle(org, 7);
        const { top, below } = await archivedAbove(false);
        const archiving = await uncommittedArchive(db.sql, org, top);

        await pass();
        expect(await present(below)).toBe(true);
        expect(await stamps()).toBe(0);

        await archiving.commit();
        await pass();
        expect(await present(below)).toBe(true);
        expect(await stamps()).toBe(0);
    });

    it('an archive that commits between the judgement and the deletion start deletes nothing', async () => {
        await settle(org, 7);
        const { top, below } = await archivedAbove(false);
        await pass({ writeDrainMs: 60_000 });
        expect(await stamps()).toBe(1);
        const archiving = await uncommittedArchive(db.sql, org, top);

        // The judgement reads no archive yet; the roots above are busy, so the mark is put off.
        await pass({ writeDrainMs: 0 });
        expect(await present(below)).toBe(true);
        expect(await db.sql`select 1 from thread_expiry where deleting_at is not null`).toHaveLength(0);

        await archiving.commit();
        await pass({ writeDrainMs: 0 });
        expect(await present(below)).toBe(true);
        expect(await stamps()).toBe(0);
    });

    it('a task a person unarchived alone below an archived one still expires', async () => {
        await settle(org, 7);
        const { below } = await archivedAbove();
        await archiveAct(db.sql, org, below, false);

        await pass();

        expect(await present(below)).toBe(false);
    });
});
