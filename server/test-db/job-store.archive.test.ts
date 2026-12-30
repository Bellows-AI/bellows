import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import type { TaskState } from '../src/db/jobs/job-store-reads.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { craftJob, type CraftShape } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { createArchiveCascadeStore } from '../src/orchestration/archive-cascade.js';
import { archiveAct, uncommittedArchive } from './fixtures-stop.js';

const jobStoreOf = (deps: CreateJobStoreDeps) => jobSlices(deps, readMethods, threadActionMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

const enabled = Boolean(process.env.DATABASE_URL);

let sql: Sql;
let store: JobSlices;

const ORG = testOrg();
const AUTHOR_USER = testUser('archive-cat');
const AUTHOR = AUTHOR_USER.id;

const db = useTestDb({ max: 8, orgs: [ORG], users: [AUTHOR_USER] });

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
});

const craft = (shape: CraftShape = {}) => craftJob({ sql, org: ORG, author: AUTHOR }, shape);

/** A finished, not-done task: the "review" bucket. */
const finished = () => craft({ status: 'succeeded', finishedMinutesAgo: 1 });

const idsIn = async (state: TaskState) =>
    (await store.listTasks({ state, sort: 'newest', limit: 50 })).page.items.map((item) => item.id);

describe.skipIf(!enabled)('archiving a task', () => {
    it('takes a finished task out of every active bucket and into the archived one, still readable', async () => {
        const archived = await finished();
        const kept = await finished();

        expect(await store.archiveThread(archived, AUTHOR)).toMatchObject({ result: 'ok', rootJobId: archived });

        for (const state of ['attention', 'review', 'past', 'running'] as const) {
            expect(await idsIn(state)).not.toContain(archived);
        }
        expect(await idsIn('review')).toContain(kept);
        expect(await idsIn('archived')).toEqual([archived]);

        const job = await store.get(archived);
        expect(job?.archivedAt).toEqual(expect.any(String));
        expect(job?.archivedBy?.id).toBe(AUTHOR);
        expect(await store.thread(archived)).toHaveLength(1);
        const { navigation } = await store.listTasks({ state: 'archived', sort: 'newest', limit: 5 });
        expect(navigation.counts).toMatchObject({ review: 1, archived: 1 });
    });

    it('archives a running task by stopping it first', async () => {
        const id = await craft({ status: 'running', lease: 'live' });

        expect(await store.archiveThread(id, AUTHOR)).toMatchObject({ result: 'ok' });

        const job = await store.get(id);
        expect(job?.cancelRequestedAt).toEqual(expect.any(String));
        expect(job?.archivedAt).toEqual(expect.any(String));
        expect(await idsIn('running')).not.toContain(id);
        expect(await idsIn('archived')).toContain(id);
    });

    it('stops a queued follow-up and archives the whole thread, whichever member is named', async () => {
        const root = await finished();
        const queued = await craft({ parent: root, root, status: 'queued' });

        expect(await store.archiveThread(root, AUTHOR)).toMatchObject({ result: 'ok' });

        expect((await store.get(queued))?.status).toBe('stopped');
        const members = (await store.thread(root))!;
        expect(members).toHaveLength(2);
        expect(members.every((member) => member.archivedAt !== null)).toBe(true);
    });

    it('an archive cancels the waits', async () => {
        const root = await finished();
        const [wait] = await sql<{ id: string }[]>`
            insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
            values (${ORG}, ${root}, ${root}, ${root}, array[${randomUUID()}::uuid], 'all', now() + interval '1 hour')
            returning id`;

        expect(await store.archiveThread(root, AUTHOR)).toMatchObject({ result: 'ok' });

        const [after] = await sql<{ state: string; cancel_reason: string | null }[]>`
            select state, cancel_reason from task_wait where org_id = ${ORG} and id = ${wait!.id}`;
        expect(after).toEqual({ state: 'cancelled', cancel_reason: 'closed' });
    });

    it('is idempotent: a second archive keeps the first instant', async () => {
        const id = await finished();
        await store.archiveThread(id, AUTHOR);
        const first = (await store.get(id))!.archivedAt;

        expect(await store.archiveThread(id, null)).toMatchObject({ result: 'ok' });
        expect((await store.get(id))!.archivedAt).toBe(first);
    });

    it('answers missing for an unknown task', async () => {
        expect(await store.archiveThread(randomUUID(), AUTHOR)).toBe('missing');
    });

    it('refuses to follow up or retry an archived task until it is unarchived', async () => {
        const id = await finished();
        await store.archiveThread(id, AUTHOR);

        expect(await store.createFollowUp(id, 'again', AUTHOR)).toBe('task_archived');
        expect(await store.createRetry(id, AUTHOR)).toBe('task_archived');

        expect(await store.unarchiveThread(id, AUTHOR)).toEqual({ result: 'ok' });
        expect(await store.createFollowUp(id, 'again', AUTHOR)).toMatchObject({ id: expect.any(String) });
    });
});

describe.skipIf(!enabled)('unarchiving a task', () => {
    it('returns each task to the bucket it left', async () => {
        const review = await finished();
        const past = await craft({ status: 'succeeded', finishedMinutesAgo: 1, doneMinutesAgo: 1 });
        await store.archiveThread(review, AUTHOR);
        await store.archiveThread(past, AUTHOR);

        await store.unarchiveThread(review, AUTHOR);
        await store.unarchiveThread(past, AUTHOR);

        expect(await idsIn('review')).toContain(review);
        expect(await idsIn('past')).toContain(past);
        expect(await idsIn('archived')).toEqual([]);
        expect((await store.get(review))?.archivedAt).toBeNull();
    });

    it('refuses a task that is not archived, and an unknown one', async () => {
        const id = await finished();
        expect(await store.unarchiveThread(id, AUTHOR)).toBe('not_archived');
        expect(await store.unarchiveThread(randomUUID(), AUTHOR)).toBe('missing');
    });
});

const actOf = async (root: string) =>
    (
        await sql<{ archived: boolean; acted_by: string | null; revision: string }[]>`
            select archived, acted_by, revision::text from task_archive where org_id = ${ORG} and root_job_id = ${root}`
    )[0];
const fenceOf = async (root: string) =>
    (
        await sql<{ stopped_by: string | null }[]>`
        select stopped_by from task_stop where org_id = ${ORG} and root_job_id = ${root}`
    )[0];

describe.skipIf(!enabled)('the act of a person on a task', () => {
    it('archiving a finished task records the act and the stop fence', async () => {
        const id = await finished();

        await store.archiveThread(id, AUTHOR);

        expect(await actOf(id)).toMatchObject({ archived: true, acted_by: AUTHOR, revision: '1' });
        expect(await fenceOf(id)).toMatchObject({ stopped_by: AUTHOR });
        const [root] = await sql<{ archived_from: string | null }[]>`select archived_from from job where id = ${id}`;
        expect(root).toMatchObject({ archived_from: null });
    });

    it('a repeat records one act', async () => {
        const id = await finished();
        await store.archiveThread(id, AUTHOR);
        const first = await sql<{ acted_at: Date }[]>`select acted_at from task_archive where root_job_id = ${id}`;

        await store.archiveThread(id, AUTHOR);

        expect(await actOf(id)).toMatchObject({ revision: '1' });
        const again = await sql<{ acted_at: Date }[]>`select acted_at from task_archive where root_job_id = ${id}`;
        expect(again[0]!.acted_at).toEqual(first[0]!.acted_at);
    });

    it('unarchiving records the act and starts no run', async () => {
        const id = await finished();
        await store.archiveThread(id, AUTHOR);

        await store.unarchiveThread(id, AUTHOR);

        expect(await actOf(id)).toMatchObject({ archived: false, acted_by: AUTHOR, revision: '2' });
        expect(await fenceOf(id)).toBeDefined();
        const [live] =
            await sql`select 1 from job where org_id = ${ORG} and root_job_id = ${id} and status in ('queued', 'running')`;
        expect(live).toBeUndefined();
        const [root] = await sql<{ archived_from: string | null }[]>`select archived_from from job where id = ${id}`;
        expect(root!.archived_from).toBeNull();
    });

    it('a person archiving a task that was taken along makes it their own', async () => {
        const id = await finished();
        const above = await finished();
        await store.archiveThread(id, null);
        // The cascade's archive: stamped by another person, from a root above.
        await sql`update job set archived_from = ${above}, archived_by = null where org_id = ${ORG} and root_job_id = ${id}`;
        await sql`delete from task_archive where org_id = ${ORG} and root_job_id = ${id}`;

        await store.archiveThread(id, AUTHOR);

        const [root] = await sql<{ archived_from: string | null; archived_by: string | null }[]>`
            select archived_from, archived_by from job where id = ${id}`;
        expect(root).toEqual({ archived_from: null, archived_by: AUTHOR });
        expect(await actOf(id)).toMatchObject({ archived: true, acted_by: AUTHOR });
    });
});

describe.skipIf(!enabled)('the archive cascade', () => {
    const cascadeOf = (followArchive = (root: string) => store.followArchive(root)) =>
        createArchiveCascadeStore({ sql, orgId: ORG, followArchive });
    /** A task below `parent`: a root of its own whose orchestrator is the parent's thread. */
    const below = async (parent: string, shape: CraftShape = { status: 'succeeded', finishedMinutesAgo: 1 }) => {
        const id = await craft(shape);
        await sql`update job set orchestrator_root_job_id = ${parent} where org_id = ${ORG} and id = ${id}`;
        return id;
    };
    const stateOf = async (id: string) =>
        (
            await sql<
                {
                    archived_at: Date | null;
                    archived_from: string | null;
                    archived_by: string | null;
                    status: string;
                    cancel_requested_at: Date | null;
                }[]
            >`select archived_at, archived_from, archived_by, status, cancel_requested_at from job where org_id = ${ORG} and id = ${id}`
        )[0]!;
    const archivedOf = async (id: string) => (await stateOf(id)).archived_at !== null;
    const actOpen = async (root: string) =>
        (
            await sql<{ cascaded_at: Date | null }[]>`
                select cascaded_at from task_archive where org_id = ${ORG} and root_job_id = ${root}`
        )[0]!.cascaded_at === null;

    it('A archived, T below untouched: T archived, taken along from A', async () => {
        const a = await finished();
        const t = await below(a);
        await store.archiveThread(a, AUTHOR);

        expect(await cascadeOf().run()).toMatchObject({ changed: 1, closed: 1, open: 0 });

        expect(await stateOf(t)).toMatchObject({ archived_from: a, archived_by: AUTHOR });
        expect(await archivedOf(t)).toBe(true);
        expect(await actOpen(a)).toBe(false);
    });

    it('A archived and unarchived before the cascade reached T: nothing (guard)', async () => {
        const a = await finished();
        const t = await below(a);
        await store.archiveThread(a, AUTHOR);
        await store.unarchiveThread(a, AUTHOR);

        await cascadeOf().run();

        expect(await archivedOf(t)).toBe(false);
        expect(await actOpen(a)).toBe(false);
    });

    it('T archived by a person first, then A archived and unarchived: T stays archived (guard)', async () => {
        const a = await finished();
        const t = await below(a);
        await store.archiveThread(t, AUTHOR);
        await store.archiveThread(a, AUTHOR);
        await cascadeOf().run();
        await store.unarchiveThread(a, AUTHOR);
        await cascadeOf().run();

        expect(await archivedOf(t)).toBe(true);
        expect((await stateOf(t)).archived_from).toBeNull();
    });

    it('A took M and T along, a person unarchives M: M and T come back, A stays', async () => {
        const a = await finished();
        const m = await below(a);
        const t = await below(m);
        await store.archiveThread(a, AUTHOR);
        await cascadeOf().run();
        expect([await archivedOf(m), await archivedOf(t)]).toEqual([true, true]);

        await store.unarchiveThread(m, AUTHOR);
        await cascadeOf().run();

        expect([await archivedOf(a), await archivedOf(m), await archivedOf(t)]).toEqual([true, false, false]);
    });

    it('M archived by a person took T, then A archived and unarchived: M and T stay archived (guard)', async () => {
        const a = await finished();
        const m = await below(a);
        const t = await below(m);
        await store.archiveThread(m, AUTHOR);
        await cascadeOf().run();
        await store.archiveThread(a, AUTHOR);
        await cascadeOf().run();
        await store.unarchiveThread(a, AUTHOR);
        await cascadeOf().run();

        expect([await archivedOf(m), await archivedOf(t)]).toEqual([true, true]);
        expect([(await stateOf(m)).archived_from, (await stateOf(t)).archived_from]).toEqual([null, m]);
    });

    it('a person unarchives T alone while A stays archived: T stays on the list, also after later passes', async () => {
        const a = await finished();
        const t = await below(a);
        await store.archiveThread(a, AUTHOR);
        await cascadeOf().run();

        await store.unarchiveThread(t, AUTHOR);
        await sql`update task_archive set cascaded_at = null where org_id = ${ORG} and root_job_id = ${a}`;
        await cascadeOf().run();
        await cascadeOf().run();

        expect(await archivedOf(t)).toBe(false);
        expect(await archivedOf(a)).toBe(true);
    });

    it('A is archived again after that: T is archived again, it is a new act', async () => {
        const a = await finished();
        const t = await below(a);
        await store.archiveThread(a, AUTHOR);
        await cascadeOf().run();
        await store.unarchiveThread(t, AUTHOR);
        await store.unarchiveThread(a, AUTHOR);
        await cascadeOf().run();
        expect(await archivedOf(t)).toBe(false);

        await store.archiveThread(a, AUTHOR);
        await cascadeOf().run();

        expect(await archivedOf(t)).toBe(true);
    });

    it('archives and stops three levels down, subtasks and tasks alike', async () => {
        const a = await finished();
        const running = await below(a, { status: 'running', lease: 'live' });
        const queued = await below(running, { status: 'queued' });
        const deep = await below(queued, { status: 'succeeded', finishedMinutesAgo: 1 });
        await store.archiveThread(a, AUTHOR);

        await cascadeOf().run();

        expect(await stateOf(running)).toMatchObject({ cancel_requested_at: expect.any(Date), archived_from: a });
        expect(await stateOf(queued)).toMatchObject({ status: 'stopped', archived_from: a });
        expect(await archivedOf(deep)).toBe(true);
        expect(await actOpen(a)).toBe(false);
    });

    it('a crash between two tasks: the next pass finishes', async () => {
        const a = await finished();
        const first = await below(a);
        const second = await below(a);
        await store.archiveThread(a, AUTHOR);
        const crashing = cascadeOf(async (root) => {
            if (root === second) throw new Error('the board went away');
            return store.followArchive(root);
        });

        expect(await crashing.run()).toMatchObject({ closed: 0, open: 1 });
        expect([await archivedOf(first), await archivedOf(second)]).toEqual([true, false]);
        expect(await actOpen(a)).toBe(true);

        expect(await cascadeOf().run()).toMatchObject({ closed: 1, open: 0 });
        expect(await archivedOf(second)).toBe(true);
    });

    it('two replicas archive each task once', async () => {
        const a = await finished();
        const ids = [await below(a), await below(a), await below(a)];
        await store.archiveThread(a, AUTHOR);
        const seen: string[] = [];
        const counting = () =>
            cascadeOf(async (root) => {
                const done = await store.followArchive(root);
                if (done === 'archive') seen.push(root);
                return done;
            });

        await Promise.all([counting().runFor(a), counting().runFor(a)]);

        for (const id of ids) {
            expect(await archivedOf(id)).toBe(true);
            expect(await stateOf(id)).toMatchObject({ archived_from: a });
        }
        expect(seen.sort()).toEqual([...ids].sort());
        expect(await actOpen(a)).toBe(false);
    });

    it('a person unarchives a task while the pass holds its old list: it stays', async () => {
        const a = await finished();
        const t = await below(a);
        await store.archiveThread(a, AUTHOR);
        let acted = false;
        const stale = cascadeOf(async (root) => {
            if (!acted) {
                acted = true;
                // The pass listed T as asked to be archived; the person archives and unarchives it alone meanwhile.
                await store.archiveThread(t, AUTHOR);
                await store.unarchiveThread(t, AUTHOR);
            }
            return store.followArchive(root);
        });

        await stale.run();

        expect(await archivedOf(t)).toBe(false);
    });

    describe('the acts in force decide, whichever order they came in and wherever the cascade stopped', () => {
        type Step = 'archive A' | 'archive M' | 'unarchive A' | 'unarchive M';
        const SEQUENCES: { steps: Step[]; archived: [boolean, boolean, boolean] }[] = [
            // [A, M, T] after the cascade has finished. M's own archive is still in force in the first two.
            { steps: ['archive M', 'archive A', 'unarchive A'], archived: [false, true, true] },
            { steps: ['archive A', 'archive M', 'unarchive A'], archived: [false, true, true] },
            { steps: ['archive A', 'archive M', 'unarchive A', 'unarchive M'], archived: [false, false, false] },
            { steps: ['archive M', 'archive A', 'unarchive A', 'unarchive M'], archived: [false, false, false] },
        ];
        /** Every way of running the cascade (or not) after each step, then once more at the end. */
        const runs = (count: number) => Array.from({ length: 2 ** count }, (_, mask) => mask);

        for (const { steps, archived } of SEQUENCES) {
            it.each(runs(steps.length))(`${steps.join(', ')}: cascade after steps %i`, async (mask) => {
                const a = await finished();
                const m = await below(a);
                const t = await below(m);
                const roots = { A: a, M: m };
                for (const [at, step] of steps.entries()) {
                    const [verb, which] = step.split(' ') as ['archive' | 'unarchive', 'A' | 'M'];
                    if (verb === 'archive') await store.archiveThread(roots[which], AUTHOR);
                    else await store.unarchiveThread(roots[which], AUTHOR);
                    if ((mask >> at) % 2 === 1) await cascadeOf().run();
                }
                await cascadeOf().run();
                await cascadeOf().run();

                expect([await archivedOf(a), await archivedOf(m), await archivedOf(t)]).toEqual(archived);
                expect(await actOpen(a)).toBe(false);
            });
        }
    });

    it('a slow act that fails each time does not starve the one after it', async () => {
        const slow = await finished();
        const slowChild = await below(slow);
        await store.archiveThread(slow, AUTHOR);
        const next = await finished();
        const nextChild = await below(next);
        await store.archiveThread(next, AUTHOR);
        const clock = { t: 0 };
        const cascade = createArchiveCascadeStore({
            sql,
            orgId: ORG,
            passBudgetMs: 100,
            now: () => clock.t,
            followArchive: async (root) => {
                if (root === slowChild) {
                    clock.t += 150;
                    throw new Error('this one is slow and fails');
                }
                return store.followArchive(root);
            },
        });

        await cascade.run();
        clock.t = 0;
        await cascade.run();

        expect(await archivedOf(nextChild)).toBe(true);
        expect(await archivedOf(slowChild)).toBe(false);
    });

    it('a failed read changes nothing and leaves the act open', async () => {
        const a = await finished();
        const t = await below(a);
        await store.archiveThread(a, AUTHOR);
        const failing = cascadeOf(async () => {
            throw new Error('the read failed');
        });

        expect(await failing.run()).toMatchObject({ changed: 0, closed: 0, open: 1 });

        expect(await archivedOf(t)).toBe(false);
        expect(await actOpen(a)).toBe(true);
    });

    it('a chain past the limit is not confirmed: nothing changes and the act stays open', async () => {
        const a = await finished();
        let parent = a;
        for (let level = 0; level < 34; level += 1) parent = await below(parent);
        await store.archiveThread(a, AUTHOR);

        await cascadeOf().run();

        expect(await archivedOf(parent)).toBe(false);
        expect(await actOpen(a)).toBe(true);
    });

    it('an archive an older board undid without a row goes no further', async () => {
        const a = await finished();
        const t = await below(a);
        await store.archiveThread(a, AUTHOR);
        await sql`update job set archived_at = null, archived_by = null where org_id = ${ORG} and root_job_id = ${a}`;

        await cascadeOf().run();

        expect(await archivedOf(t)).toBe(false);
        expect(await actOpen(a)).toBe(false);
    });

    it('a task whose deletion began is skipped and does not keep the act open', async () => {
        const a = await finished();
        const t = await below(a);
        await sql`
            insert into thread_expiry (org_id, root_job_id, unit, deleting_at) values (${ORG}, ${t}, 'task', now())`;
        await store.archiveThread(a, AUTHOR);

        expect(await cascadeOf().run()).toMatchObject({ closed: 1, open: 0 });

        expect(await archivedOf(t)).toBe(false);
    });

    it('a task stamped for expiry keeps the act open until retention gives it back, then follows', async () => {
        const a = await finished();
        const t = await below(a);
        await sql`insert into thread_expiry (org_id, root_job_id, unit) values (${ORG}, ${t}, 'task')`;
        await store.archiveThread(a, AUTHOR);

        expect(await cascadeOf().run()).toMatchObject({ closed: 0, open: 1 });
        expect(await archivedOf(t)).toBe(false);
        expect(await actOpen(a)).toBe(true);

        // Retention sees the archive above and takes its stamp back (the deletion had not begun).
        await sql`delete from thread_expiry where org_id = ${ORG} and root_job_id = ${t}`;
        expect(await cascadeOf().run()).toMatchObject({ closed: 1, open: 0 });

        expect(await archivedOf(t)).toBe(true);
        expect(await actOpen(a)).toBe(false);
    });

    it('an archive above that is not committed yet: the task below ends archived', async () => {
        const a = await finished();
        const m = await below(a);
        const t = await below(m);
        // T was taken along by M's archive; a person unarchived M, and an archive of A is being written right now.
        await sql`update job set archived_at = now(), archived_from = ${m}
                  where org_id = ${ORG} and root_job_id = ${t}`;
        await archiveAct(sql, ORG, m, false);
        const archiving = await uncommittedArchive(sql, ORG, a);

        expect(await cascadeOf().run()).toMatchObject({ closed: 0 });
        expect(await archivedOf(t)).toBe(true);

        await archiving.commit();
        await cascadeOf().run();
        expect(await archivedOf(t)).toBe(true);
        expect(await archivedOf(m)).toBe(true);
    });
});

describe.skipIf(!enabled)('the preview of an archive', () => {
    it('counts the tasks below that are not archived yet, and those with an unfinished run', async () => {
        const a = await finished();
        const link = async (parent: string, shape: CraftShape) => {
            const id = await craft(shape);
            await sql`update job set orchestrator_root_job_id = ${parent} where org_id = ${ORG} and id = ${id}`;
            return id;
        };
        const running = await link(a, { status: 'running', lease: 'live' });
        await link(running, { status: 'queued' });
        await link(a, { status: 'succeeded', finishedMinutesAgo: 1 });
        const done = await link(a, { status: 'succeeded', finishedMinutesAgo: 1 });
        await store.archiveThread(done, AUTHOR);

        expect(await store.archivePreview(a)).toEqual({ below: 3, running: 2 });
        expect(await store.archivePreview(done)).toEqual({ below: 0, running: 0 });
        expect(await store.archivePreview(randomUUID())).toBe('missing');
    });
});

/** A subtask root (204): below `parent` by the orchestrator link and reading its volume, written as the insert makes it. */
const subtaskBelow = async (parent: string, status: 'queued' | 'running' | 'succeeded') => {
    const id = randomUUID();
    await sql`
        insert into job (org_id, id, root_job_id, command, status, created_by, execution_user_id, repo,
                         lease_expires_at, finished_at, orchestrator_root_job_id, source_root_job_id)
        values (${ORG}, ${id}, ${id}, 'review', ${status}, ${AUTHOR}, ${AUTHOR}, 'acme/widgets',
                ${status === 'running' ? sql`now() + interval '5 minutes'` : sql`now() - interval '1 second'`},
                ${status === 'succeeded' ? sql`now()` : null}, ${parent}, ${parent})
    `;
    return id;
};

describe.skipIf(!enabled)('archiving a task with subtasks below it (204)', () => {
    const cascade = () =>
        createArchiveCascadeStore({ sql, orgId: ORG, followArchive: (root) => store.followArchive(root) });
    const stateOf = async (id: string) =>
        (
            await sql<{ archived_at: Date | null; status: string; cancel_requested_at: Date | null }[]>`
                select archived_at, status, cancel_requested_at from job where org_id = ${ORG} and id = ${id}`
        )[0]!;
    const unfinished = async () =>
        (
            await sql<{ n: number }[]>`
                select count(*)::int as n from job where org_id = ${ORG} and status in ('queued', 'running')
                  and cancel_requested_at is null`
        )[0]!.n;

    it('archives and stops them with the task, and brings them back without starting a run', async () => {
        const a = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
        const running = await subtaskBelow(a, 'running');
        const queued = await subtaskBelow(a, 'queued');
        const done = await subtaskBelow(a, 'succeeded');
        await store.archiveThread(a, AUTHOR);
        await cascade().run();

        expect(await stateOf(queued)).toMatchObject({ status: 'stopped', archived_at: expect.any(Date) });
        expect(await stateOf(running)).toMatchObject({ cancel_requested_at: expect.any(Date) });
        expect((await stateOf(running)).archived_at).not.toBeNull();
        expect((await stateOf(done)).archived_at).not.toBeNull();

        await store.unarchiveThread(a, AUTHOR);
        await cascade().run();
        for (const id of [running, queued, done]) expect((await stateOf(id)).archived_at).toBeNull();
        // Nothing queued or running again: the stopped one stays stopped, the asked-to-stop one still stops.
        expect((await stateOf(queued)).status).toBe('stopped');
        expect(await unfinished()).toBe(0);
    });

    it('counts them in what an archive takes along, said before it', async () => {
        const a = await craft({ status: 'succeeded', finishedMinutesAgo: 1 });
        await subtaskBelow(a, 'running');
        await subtaskBelow(a, 'queued');
        await subtaskBelow(a, 'succeeded');
        expect(await store.archivePreview(a)).toEqual({ below: 3, running: 2 });
    });
});
