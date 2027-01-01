import { randomUUID } from 'node:crypto';
import { ORCHESTRATION_ANCESTOR_LIMIT } from '@factory-ai/core/contract';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { WorkflowDefinition } from '../src/db/workflows/workflow-schema.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { expireLease, startRow } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { subtreeRelation, subtreeRoots } from '../src/db/jobs/job-store-orchestration.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { subtaskMethods } from '../src/db/jobs/job-store-subtasks.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, subtaskMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * a task names the branch it bases on at creation; the choice lives on the root row and
 * every claim of the thread (retry, follow-up, reclaim) reads it from there, so no insert site
 * copies it.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const WORKER = 'worker-1';
const LEASE_SECONDS = 60;
const BRANCH = 'release/1';
const USER = testUser('base-branch-user');
const db = useTestDb({ orgs: [ORG], users: [USER], max: 8 });

let sql: Sql;
let store: JobSlices;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({ sql, orgId: ORG });
});

async function queue(baseBranch?: string | null): Promise<string> {
    const created = await store.create('do the work', USER.id, {
        repo: null,
        executor: null,
        ...(baseBranch === undefined ? {} : { baseBranch }),
    });
    if (typeof created === 'string') throw new Error(created);
    return created.id;
}

async function claim(): Promise<Claim> {
    const claimed = (await store.claim(WORKER, LEASE_SECONDS)) as Claim | null;
    expect(claimed).not.toBeNull();
    return claimed!;
}

describe.skipIf(!enabled)('task base branch — database', () => {
    it('stores the branch on the root and the claim carries it', async () => {
        const id = await queue(BRANCH);
        const [row] = await sql<{ base_branch: string | null }[]>`select base_branch from job where id = ${id}`;
        expect(row?.base_branch).toBe(BRANCH);
        expect(await claim()).toMatchObject({ id, baseBranch: BRANCH });
    });

    it('a task with no branch claims with none', async () => {
        await queue();
        expect(await claim()).not.toHaveProperty('baseBranch');
        await sql`delete from job`;
        await queue(null);
        expect(await claim()).not.toHaveProperty('baseBranch');
    });

    it('a retry claims with the root branch', async () => {
        const root = await queue(BRANCH);
        const first = await claim();
        await store.complete(first.id, first.leaseToken, { status: 'failed', exitCode: 1, output: 'red' });
        const retry = await store.createRetry(root, USER.id);
        if (typeof retry === 'string') throw new Error(`retry refused: ${retry}`);
        expect(await claim()).toMatchObject({ id: retry.id, baseBranch: BRANCH });
    });

    it('a follow-up claims with the root branch', async () => {
        const root = await queue(BRANCH);
        const first = await claim();
        await store.session(first.id, first.leaseToken, randomUUID());
        await store.complete(first.id, first.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        const followUp = await store.createFollowUp(root, 'and also this', USER.id);
        if (typeof followUp === 'string') throw new Error(`follow-up refused: ${followUp}`);
        expect(await claim()).toMatchObject({ id: followUp.id, baseBranch: BRANCH });
    });

    it('a workflow successor claims with the root branch', async () => {
        const walk: WorkflowDefinition = {
            entry: 'implement',
            params: [],
            nodes: [
                { name: 'implement', kind: 'agent', session: 'resume', prompt: 'implement' },
                { name: 'review', kind: 'agent', session: 'fresh', prompt: 'review the work', publish: true },
            ],
            edges: [{ from: 'implement', to: 'review', when: 'succeeded' }],
        };
        // job.workflow_id carries no foreign key, so a hand-built snapshot walks without the workflow store.
        const created = await store.create('fix the thing', USER.id, {
            repo: null,
            executor: null,
            baseBranch: BRANCH,
            workflow: { id: randomUUID(), name: 'walk', node: walk.entry, snapshot: walk, params: {} },
        });
        if (typeof created === 'string') throw new Error(created);
        const first = await claim();
        await store.session(first.id, first.leaseToken, randomUUID());
        await store.complete(first.id, first.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });

        const successor = await claim();
        expect(successor.id).not.toBe(first.id);
        const [row] = await sql<
            { workflow_node: string | null }[]
        >`select workflow_node from job where id = ${successor.id}`;
        expect(row?.workflow_node).toBe('review');
        expect(successor.baseBranch).toBe(BRANCH);
    });

    it('an expired-lease reclaim of the same row still carries the branch', async () => {
        const id = await queue(BRANCH);
        const first = await claim();
        await expireLease(sql, id);
        const second = await claim();
        expect(second.id).toBe(id);
        expect(second.claimSeq).toBe(first.claimSeq + 1);
        expect(second.baseBranch).toBe(BRANCH);
    });

    it('get and thread report the branch on every row of the thread, and null when none was asked for', async () => {
        const root = await queue(BRANCH);
        const first = await claim();
        await store.session(first.id, first.leaseToken, randomUUID());
        await store.complete(first.id, first.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        const followUp = await store.createFollowUp(root, 'more', USER.id);
        if (typeof followUp === 'string') throw new Error(`follow-up refused: ${followUp}`);

        expect((await store.get(followUp.id))?.baseBranch).toBe(BRANCH);
        const thread = await store.thread(root);
        expect(thread?.map((job) => job.baseBranch)).toEqual([BRANCH, BRANCH]);

        const plain = await queue();
        expect((await store.get(plain))?.baseBranch).toBeNull();
    });
});

const storeWith = (maxDepth: number, maxChildren: number, maxDescendants = 100): JobSlices =>
    jobStoreOf({ sql: db.sql, orgId: ORG, orchestration: { maxDepth, maxChildren, maxDescendants } });

async function make(store: JobSlices, parent?: string, key?: string) {
    const created = await store.create('do the work', USER.id, {
        repo: null,
        executor: null,
        ...(parent ? { orchestratorRootJobId: parent } : {}),
        ...(key ? { idempotency: { operation: 'create', key, fingerprint: 'f' } } : {}),
    });
    if (typeof created === 'string') throw new Error(created);
    return created;
}

async function parentOf(sql: Sql, id: string): Promise<string | null> {
    const [row] = await sql<{ p: string | null }[]>`
        select orchestrator_root_job_id as p from job where org_id = ${ORG} and id = ${id}
    `;
    return row!.p;
}

async function childCount(sql: Sql, parent: string): Promise<number> {
    const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from job where org_id = ${ORG} and orchestrator_root_job_id = ${parent}
    `;
    return row!.n;
}

describe.skipIf(!enabled)('orchestration — database', () => {
    it('stamps the parent root on the child root and exposes it on the thread', async () => {
        const store = storeWith(1, 10);
        const p = (await make(store)).id;
        const child = (await make(store, p)).id;
        expect(await parentOf(db.sql, child)).toBe(p);
        expect(await parentOf(db.sql, p)).toBeNull();
        expect((await store.thread(child))![0]!.orchestratorRootJobId).toBe(p);
    });

    it('refuses a child deeper than the depth cap', async () => {
        const store = storeWith(1, 10);
        const p = (await make(store)).id;
        const c = (await make(store, p)).id;
        await expect(make(store, c)).rejects.toMatchObject({ name: 'OrchestrationLimitError', limit: 'depth', max: 1 });
        expect(await childCount(db.sql, c)).toBe(0);
    });

    it('a store with no limits set allows two levels and refuses the third, naming the limit and the subtask way out', async () => {
        const store = jobStoreOf({ sql: db.sql, orgId: ORG });
        const p = (await make(store)).id;
        const c = (await make(store, p)).id;
        const g = (await make(store, c)).id;
        expect(await parentOf(db.sql, g)).toBe(c);
        await expect(make(store, g)).rejects.toMatchObject({
            name: 'OrchestrationLimitError',
            limit: 'depth',
            max: 2,
            message: expect.stringContaining('may nest 2 level(s) deep and this task is at level 2 or deeper'),
        });
        await expect(make(store, g)).rejects.toThrow(/start_subtask/);
    });

    it('after the cap was lowered, a task deeper than it hears the cap as a lower bound, never an exact level', async () => {
        const deep = storeWith(5, 10);
        const p = (await make(deep)).id;
        const c = (await make(deep, p)).id;
        const g = (await make(deep, c)).id;
        const lowered = storeWith(1, 10);
        await expect(make(lowered, g)).rejects.toMatchObject({
            limit: 'depth',
            message: expect.stringContaining('this task is at level 1 or deeper'),
        });
    });

    it('allows a grandchild when the depth cap is two', async () => {
        const store = storeWith(2, 10);
        const p = (await make(store)).id;
        const c = (await make(store, p)).id;
        const g = (await make(store, c)).id;
        expect(await parentOf(db.sql, g)).toBe(c);
    });

    it('refuses a child past the fan-out cap', async () => {
        const store = storeWith(1, 2);
        const p = (await make(store)).id;
        await make(store, p);
        await make(store, p);
        await expect(make(store, p)).rejects.toMatchObject({
            name: 'OrchestrationLimitError',
            limit: 'children',
            max: 2,
        });
        expect(await childCount(db.sql, p)).toBe(2);
    });

    it('two parents of one tree at the last place: one create wins', async () => {
        const store = storeWith(2, 10, 3);
        const top = (await make(store)).id;
        const first = (await make(store, top)).id;
        const second = (await make(store, top)).id;
        const settled = await Promise.allSettled([make(store, first), make(store, second)]);
        expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
        const refused = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
        expect(refused.reason).toMatchObject({ name: 'OrchestrationLimitError', limit: 'descendants', max: 3 });
        expect(await childCount(db.sql, first)).toBe(settled[0]!.status === 'fulfilled' ? 1 : 0);
        expect(await childCount(db.sql, first)).toBe(1 - (await childCount(db.sql, second)));
    });

    it('names how many tasks the caller has below it and the branch with most', async () => {
        const store = storeWith(3, 10, 4);
        const top = (await make(store)).id;
        const small = (await make(store, top)).id;
        const large = (await make(store, top)).id;
        await make(store, large);
        await make(store, large);
        await expect(make(store, top)).rejects.toMatchObject({
            limit: 'descendants',
            used: 4,
            branch: { taskId: large, used: 3 },
        });
        // The nested caller counts and names only what is below it.
        await expect(make(store, small)).rejects.toMatchObject({
            limit: 'descendants',
            used: 0,
            branch: { taskId: small, used: 0 },
        });
    });

    it('reads the budget of the tree from any of its tasks, a task caller for its own share', async () => {
        const store = storeWith(3, 10, 50);
        const top = (await make(store)).id;
        const small = (await make(store, top)).id;
        const large = (await make(store, top)).id;
        await make(store, large);
        await db.sql`insert into task_token_usage (org_id, root_job_id, tokens) values (${ORG}, ${large}, 40)`;
        await db.sql`insert into task_token_usage (org_id, root_job_id, tokens) values (${ORG}, ${small}, 10)`;

        const budget = await store.treeBudget(large, null);
        expect(budget).toEqual({
            rootTaskId: top,
            descendants: { used: 3, max: 50, branch: { taskId: large, used: 2 } },
            tokens: { used: 50, max: null, branch: { taskId: large, used: 40 } },
        });
        expect(await store.treeBudget(small, null)).toEqual(budget);
        // A task caller is answered for its own thread and below, never for its sibling.
        expect(await store.treeBudget(small, small)).toEqual({
            rootTaskId: small,
            descendants: { used: 0, max: 50, branch: { taskId: small, used: 0 } },
            tokens: { used: 10, max: null, branch: { taskId: small, used: 10 } },
        });
        expect(await store.treeBudget(randomUUID(), null)).toBeNull();
    });

    it('counts the parent links as the claim does: a task with 32 above it starts nothing, a longer chain is not confirmed', async () => {
        const store = storeWith(40, 10, 1000);
        let tip = (await make(store)).id;
        for (let link = 1; link <= 32; link += 1) tip = (await make(store, tip)).id;
        // The tip has 32 parent links above it, the most `holdRootsAbove` confirms: a task below it could never be claimed.
        await expect(make(store, tip)).rejects.toMatchObject({ name: 'OrchestrationLimitError', limit: 'depth' });
        // A chain that is longer all the same (written before the bound) is not confirmed: retryable, never "the top".
        const last = (await make(store)).id;
        await db.sql`update job set orchestrator_root_job_id = ${tip} where org_id = ${ORG} and id = ${last}`;
        expect(await parentOf(db.sql, last)).toBe(tip);
        await expect(make(store, last)).rejects.toMatchObject({ name: 'CallerClaimError', retryable: true });
    });

    it('a repeat with the same key at the cap answers the first task', async () => {
        const store = storeWith(1, 10, 1);
        const top = (await make(store)).id;
        const first = await make(store, top, 'k-tree-001');
        await expect(make(store, top)).rejects.toMatchObject({ limit: 'descendants' });
        expect(await make(store, top, 'k-tree-001')).toMatchObject({ id: first.id, replayed: true });
        expect(await childCount(db.sql, top)).toBe(1);
    });

    it('another tree has its own count', async () => {
        const store = storeWith(1, 10, 1);
        const full = (await make(store)).id;
        await make(store, full);
        const other = (await make(store)).id;
        expect(await parentOf(db.sql, (await make(store, other)).id)).toBe(other);
    });

    it('a link that is not found refuses nothing and creates nothing', async () => {
        const store = storeWith(2, 10, 5);
        const before = await db.sql<{ n: number }[]>`select count(*)::int as n from job where org_id = ${ORG}`;
        await expect(make(store, randomUUID())).rejects.toMatchObject({ name: 'CallerClaimError', retryable: true });
        const after = await db.sql<{ n: number }[]>`select count(*)::int as n from job where org_id = ${ORG}`;
        expect(after[0]!.n).toBe(before[0]!.n);
    });

    it('answers a replayed child without counting it again', async () => {
        const store = storeWith(1, 1);
        const p = (await make(store)).id;
        const first = await make(store, p, 'k-0000001');
        const again = await make(store, p, 'k-0000001');
        expect(again).toMatchObject({ id: first.id, replayed: true });
        expect(await childCount(db.sql, p)).toBe(1);
    });
});

describe.skipIf(!enabled)('a subtask counts as a child and not as a depth — database', () => {
    /** A coordinator, a task it started that is running, and that task's claim. */
    async function runningChild(store: JobSlices) {
        const parent = (await make(store)).id;
        const child = (await make(store, parent)).id;
        const first = await store.claim('w-parent', 300);
        const second = await store.claim('w-child', 300);
        expect([first?.id, second?.id]).toEqual([parent, child]);
        return { parent, child, claim: { jobId: child, claimSeq: second!.claimSeq } };
    }
    const subtask = (store: JobSlices, callerClaim: { jobId: string; claimSeq: number }) =>
        store.createSubtask('review it', USER.id, {
            repo: null,
            executor: null,
            executorScope: 'user',
            agentModel: null,
            callerClaim,
        });

    it('starts at the depth cap while children are free', async () => {
        const store = storeWith(1, 10);
        const { child, claim } = await runningChild(store);
        // The depth cap is reached by the task itself: another task of it would be refused.
        await expect(make(store, child)).rejects.toMatchObject({ name: 'OrchestrationLimitError', limit: 'depth' });
        const made = await subtask(store, claim);
        expect(await parentOf(db.sql, made.id)).toBe(child);
    });

    it('is exempt from the configured depth but not from the chain the board can walk: the last level is claimed and ends, one more is refused and writes nothing', async () => {
        // The highest configured depth: a chain of 32 links above the last task, the most every walk follows.
        const store = storeWith(ORCHESTRATION_ANCESTOR_LIMIT, 10, 200);
        const chain = [(await make(store)).id];
        for (let level = 1; level <= ORCHESTRATION_ANCESTOR_LIMIT; level += 1) {
            chain.push((await make(store, chain.at(-1))).id);
        }
        const claims = new Map<string, { jobId: string; claimSeq: number }>();
        for (const id of chain) {
            const claimed = await store.claim(`w-${id}`, 300);
            expect(claimed?.id).toBe(id);
            claims.set(id, { jobId: id, claimSeq: claimed!.claimSeq });
        }
        const deepest = chain.at(-1)!;
        const before = (await db.sql<{ n: number }[]>`select count(*)::int as n from job where org_id = ${ORG}`)[0]!.n;

        // The task at the bound is refused both a task and a subtask, permanently, with the way out.
        const tooDeep = {
            name: 'OrchestrationLimitError',
            limit: 'depth',
            message: expect.stringMatching(/too deep.*yourself/),
        };
        await expect(subtask(store, claims.get(deepest)!)).rejects.toMatchObject(tooDeep);
        await expect(make(store, deepest)).rejects.toMatchObject(tooDeep);
        expect(await childCount(db.sql, deepest)).toBe(0);
        expect((await db.sql<{ n: number }[]>`select count(*)::int as n from job where org_id = ${ORG}`)[0]!.n).toBe(
            before
        );

        // One level above it, a subtask is accepted, is claimed, ends, and the task above is free to go on.
        const last = await subtask(store, claims.get(chain.at(-2)!)!);
        const run = await store.claim('w-sub', 300, { readOnlyRuns: true, subtasks: true });
        expect(run?.id).toBe(last.id);
        await store.complete(run!.id, run!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'seen' });
        expect((await store.get(last.id))?.status).toBe('succeeded');
    });

    it('is refused at the children cap', async () => {
        const store = storeWith(1, 2);
        const { child, claim } = await runningChild(store);
        await subtask(store, claim);
        await subtask(store, claim);
        await expect(subtask(store, claim)).rejects.toMatchObject({
            name: 'OrchestrationLimitError',
            limit: 'children',
            max: 2,
        });
        expect(await childCount(db.sql, child)).toBe(2);
    });
    it('counts toward the descendants of its tree, and is refused at that limit', async () => {
        const store = storeWith(1, 10, 2);
        const { parent, child, claim } = await runningChild(store);
        // The tree holds the child below its top: one place is left.
        expect(await parentOf(db.sql, (await subtask(store, claim)).id)).toBe(child);
        await expect(subtask(store, claim)).rejects.toMatchObject({ limit: 'descendants', max: 2 });
        await expect(make(store, parent)).rejects.toMatchObject({ limit: 'descendants' });
    });

    it('shows its tokens in the tree’s use, to a caller that has only subtasks below it', async () => {
        const store = storeWith(1, 10, 50);
        const { parent, child, claim } = await runningChild(store);
        const sub = (await subtask(store, claim)).id;
        await db.sql`insert into task_token_usage (org_id, root_job_id, tokens) values (${ORG}, ${sub}, 70)`;
        expect(await store.treeBudget(child, child)).toEqual({
            rootTaskId: child,
            descendants: { used: 1, max: 50, branch: { taskId: sub, used: 1 } },
            tokens: { used: 70, max: null, branch: { taskId: sub, used: 70 } },
        });
        expect((await store.treeBudget(child, null))?.tokens.used).toBe(70);
        expect((await store.treeBudget(parent, null))?.tokens).toMatchObject({ used: 70 });
    });

    it('a plain child and a subtask of one parent at the last place: one wins', async () => {
        const store = storeWith(2, 1, 50);
        const { child, claim } = await runningChild(store);
        const settled = await Promise.allSettled([make(store, child), subtask(store, claim)]);
        expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const refused = settled.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect(refused.reason).toMatchObject({ name: 'OrchestrationLimitError', limit: 'children', max: 1 });
        expect(await childCount(db.sql, child)).toBe(1);
    });

    describe('at the tree’s spend limit', () => {
        const LIMIT = 1000;
        const limited = () =>
            jobStoreOf({
                sql: db.sql,
                orgId: ORG,
                orchestration: { maxDepth: 1, maxChildren: 10, maxDescendants: 50, maxTreeTokens: LIMIT },
            });

        it('refuses the spawn, a follow-up and a retry by a task, and not a person’s', async () => {
            const store = limited();
            const { child, claim } = await runningChild(store);
            const sub = (await subtask(store, claim)).id;
            const run = await store.claim('w-sub', 300, { readOnlyRuns: true, subtasks: true });
            await store.complete(run!.id, run!.leaseToken, { status: 'failed', exitCode: 1, output: 'no' });
            await db.sql`insert into task_token_usage (org_id, root_job_id, tokens) values (${ORG}, ${sub}, ${LIMIT})`;

            await expect(subtask(store, claim)).rejects.toMatchObject({ limit: 'tokens', max: LIMIT });
            await expect(
                store.createFollowUp(sub, 'more', USER.id, undefined, undefined, false, undefined, null, claim)
            ).rejects.toMatchObject({ limit: 'tokens' });
            await expect(store.createRetry(sub, USER.id, undefined, false, claim)).rejects.toMatchObject({
                limit: 'tokens',
            });
            expect(await store.createFollowUp(sub, 'more', USER.id)).toMatchObject({ id: expect.any(String) });
            expect(child).toBeDefined();
        });
    });
});

describe.skipIf(!enabled)('the subtree of a task — database', () => {
    const relation = async (caller: string, target: string, org = ORG) =>
        (await subtreeRelation(db.sql, org, caller, target))?.relation ?? null;
    const subtreeOf = async (caller: string, org = ORG) =>
        (await db.sql<{ id: string }[]>`${subtreeRoots(db.sql, org, caller)}`).map((row) => row.id).sort();

    /** root → child → grandchild, a second child, and a task of nobody. */
    async function tree() {
        const store = storeWith(3, 10);
        const root = (await make(store)).id;
        const child = (await make(store, root)).id;
        const sibling = (await make(store, root)).id;
        const grandchild = (await make(store, child)).id;
        return { store, root, child, sibling, grandchild, stranger: (await make(store)).id };
    }

    it('holds what a task started and what those started, at any depth, and never the task itself', async () => {
        const { root, child, sibling, grandchild, stranger } = await tree();
        expect(await relation(root, root)).toBe('own');
        expect(await relation(root, child)).toBe('subtree');
        expect(await relation(root, grandchild)).toBe('subtree');
        expect(await relation(root, stranger)).toBe('other');
        // Neither up nor sideways.
        expect(await relation(child, root)).toBe('other');
        expect(await relation(child, sibling)).toBe('other');
        expect(await relation(child, grandchild)).toBe('subtree');
    });

    it('lists exactly the roots the relation calls subtree, for every pair', async () => {
        const { root, child, sibling, grandchild, stranger } = await tree();
        const all = [root, child, sibling, grandchild, stranger];
        for (const caller of all) {
            const related: string[] = [];
            for (const target of all) if ((await relation(caller, target)) === 'subtree') related.push(target);
            expect(await subtreeOf(caller)).toEqual(related.sort());
        }
        expect(await subtreeOf(root)).toEqual([child, sibling, grandchild].sort());
    });

    it('judges any row of a thread by its root', async () => {
        const store = storeWith(3, 10);
        const root = (await make(store)).id;
        const rootRun = (await store.claim(WORKER, LEASE_SECONDS))!;
        const child = (await make(store, root)).id;
        await store.complete(root, rootRun.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        const childRun = (await store.claim(WORKER, LEASE_SECONDS))!;
        expect(childRun.id).toBe(child);
        await store.session(child, childRun.leaseToken, randomUUID());
        await store.complete(child, childRun.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });
        const followUp = await store.createFollowUp(child, 'and also this', USER.id);
        if (typeof followUp === 'string') throw new Error(`follow-up refused: ${followUp}`);

        expect(await relation(root, followUp.id)).toBe('subtree');
        expect(await relation(child, followUp.id)).toBe('own');
        // The follow-up is a row of the child's thread, never a root of its own.
        expect(await subtreeOf(root)).toEqual([child]);
    });

    it('answers null for a task that does not exist or is another organization’s', async () => {
        const { root, child } = await tree();
        expect(await relation(root, randomUUID())).toBeNull();
        const other = testOrg();
        expect(await relation(root, child, other)).toBeNull();
        expect(await subtreeOf(root, other)).toEqual([]);
    });

    it('throws when the read fails: never "other"', async () => {
        const { root, child } = await tree();
        const failed = db.sql.begin(async (tx) => {
            await tx`select 1 / 0`.catch(() => undefined);
            return subtreeRelation(tx, ORG, root, child);
        });
        await expect(failed).rejects.toThrow();
    });
});

describe.skipIf(!enabled)('the tree of a task — database', () => {
    const treeOf = (id: string, caller: string | null = null, org = ORG) =>
        jobStoreOf({ sql: db.sql, orgId: org }).tree(id, caller);
    const nodeOf = async (top: string, id: string) => (await treeOf(top))!.tasks.find((task) => task.taskId === id);
    const wide = () => storeWith(40, 300, 1000);

    const run = async (id: string, status: 'running' | 'succeeded' | 'failed' | 'stopped') => {
        await startRow(db.sql, id);
        if (status !== 'running') await db.sql`update job set status = ${status} where id = ${id}`;
    };
    /** A running task with one open question, asked under its own lease. */
    async function asking(id: string, text = 'Which one?') {
        const token = randomUUID();
        await startRow(db.sql, id);
        await db.sql`update job set lease_token = ${token} where id = ${id}`;
        await db.sql`
            insert into job_question (org_id, job_id, question_id, attempt, claim_seq, lease_token, questions, state)
            values (${ORG}, ${id}, ${randomUUID()}, 1, 1, ${token}, ${db.sql.json([{ question: text }])}, 'pending')`;
        return token;
    }
    const waitOn = (waiter: string, awaited: string[], mode: 'all' | 'any' = 'all') =>
        db.sql`
            insert into task_wait (org_id, parent_root_job_id, parent_job_id, request_job_id, awaited, mode, deadline_at)
            values (${ORG}, ${waiter}, ${waiter}, ${waiter}, ${awaited}::uuid[], ${mode}, now() + interval '1 hour')`;

    /** top → a → a1, top → b. */
    async function family() {
        const store = storeWith(5, 10);
        const top = (await make(store)).id;
        const a = (await make(store, top)).id;
        const b = (await make(store, top)).id;
        const a1 = (await make(store, a)).id;
        return { store, top, a, b, a1 };
    }

    it('the thread says whether anything is below it, for get and thread alike', async () => {
        const { store, top, a, b } = await family();
        for (const id of [top, a]) {
            expect((await store.thread(id))!.every((run) => run.hasTasksBelow)).toBe(true);
        }
        expect((await store.get(top))!.hasTasksBelow).toBe(true);
        // A task that started nothing has nothing below it.
        expect((await store.thread(b))!.every((run) => !run.hasTasksBelow)).toBe(true);
        expect((await store.get(b))!.hasTasksBelow).toBe(false);
    });

    it('lists every task and subtask below at any depth, the parent before the child, from any run of the thread', async () => {
        const { store, top, a, b, a1 } = await family();
        const sub = await store.create('read only', null, {
            repo: null,
            executor: null,
            orchestratorRootJobId: a1,
            sourceRootJobId: a1,
        });
        const subId = (
            typeof sub === 'string'
                ? (() => {
                      throw new Error(sub);
                  })()
                : sub
        ).id;
        await run(top, 'succeeded');
        const followUp = await store.createFollowUp(top, 'more', USER.id);
        if (typeof followUp === 'string') throw new Error(followUp);

        for (const from of [top, followUp.id]) {
            const tree = (await treeOf(from))!;
            expect(tree).toMatchObject({ taskId: top, above: [], total: 4 });
            const ids = tree.tasks.map((task) => task.taskId);
            expect(ids[0]).toBe(top);
            expect(new Set(ids)).toEqual(new Set([top, a, b, a1, subId]));
            for (const task of tree.tasks.slice(1))
                expect(ids.indexOf(task.parentTaskId!)).toBeLessThan(ids.indexOf(task.taskId));
            expect(tree.tasks.find((task) => task.taskId === subId)).toMatchObject({
                kind: 'subtask',
                parentTaskId: a1,
            });
            expect(tree.tasks.find((task) => task.taskId === a1)).toMatchObject({ kind: 'task', parentTaskId: a });
        }
    });

    it('the present tense is the newest run’s, the title and repository the root’s', async () => {
        const { store, top, a } = await family();
        await db.sql`update job set repo = 'org/app', title = 'Fix the build', title_origin = 'user' where id = ${a}`;
        await run(a, 'failed');
        const followUp = await store.createFollowUp(a, 'again', USER.id);
        if (typeof followUp === 'string') throw new Error(followUp);
        await startRow(db.sql, followUp.id);
        const node = (await nodeOf(top, a))!;
        expect(node).toMatchObject({
            title: 'Fix the build',
            repo: 'org/app',
            headRunId: followUp.id,
            status: 'running',
            open: true,
            parentTaskId: top,
        });
        // A task without a stored title shows the title derived from its command, never an empty one.
        const untitled = (await treeOf(top))!.tasks.filter((task) => task.taskId !== a && task.taskId !== top);
        expect(untitled.length).toBeGreaterThan(0);
        expect(untitled.map((task) => task.title)).toEqual(untitled.map(() => 'do the work'));
    });

    it('names the path up, top first, and a task caller’s ends at its own thread', async () => {
        const { top, a, a1 } = await family();
        await db.sql`update job set title = 'Top', title_origin = 'user' where id = ${top}`;
        await db.sql`update job set title = 'Middle', title_origin = 'user' where id = ${a}`;
        expect((await treeOf(a1))!.above).toEqual([
            { taskId: top, title: 'Top' },
            { taskId: a, title: 'Middle' },
        ]);
        expect((await treeOf(a1, a))!.above).toEqual([{ taskId: a, title: 'Middle' }]);
        expect((await treeOf(a1, a1))!.above).toEqual([]);
        expect((await treeOf(top))!.above).toEqual([]);
    });

    it('a pending wait names each awaited task and which have answered; a removed one is a null task', async () => {
        const { top, b, a1 } = await family();
        await run(a1, 'succeeded');
        const gone = randomUUID();
        await waitOn(top, [a1, b, gone], 'any');
        const [wait] = (await nodeOf(top, top))!.waits;
        expect(wait).toMatchObject({ mode: 'any' });
        expect(wait!.requests.map((request) => request.taskId)).toEqual([a1, b, null]);
        expect(wait!.requests.map((request) => request.answered)).toEqual([true, false, true]);
        expect((await nodeOf(top, top))!.open).toBe(true);
    });

    it('a request stopped while it waited reads stopped', async () => {
        const { top } = await family();
        await run(top, 'succeeded');
        await waitOn(top, [randomUUID()]);
        expect((await nodeOf(top, top))!.status).toBe('succeeded');
        await db.sql`
            update task_wait set state = 'cancelled', cancel_reason = 'stopped', settled_at = now()
            where org_id = ${ORG} and request_job_id = ${top}`;
        expect(await nodeOf(top, top)).toMatchObject({ status: 'stopped', waits: [] });
    });

    it('an archived task stays listed with its stamp', async () => {
        const { top, b } = await family();
        await run(b, 'succeeded');
        await db.sql`update job set archived_at = now() where id = ${b}`;
        const node = (await nodeOf(top, b))!;
        expect(node.archivedAt).not.toBeNull();
        expect(node.open).toBe(false);
    });

    it('open work comes first: a branch with a question, then other open branches, and a listed task has its parent listed', async () => {
        const store = wide();
        const top = (await make(store)).id;
        // 205 finished children in one statement: only the parent link and the stamps matter to the read.
        const finished = (
            await db.sql<{ id: string }[]>`
                insert into job (org_id, command, status, orchestrator_root_job_id, id, root_job_id, created_at, started_at, finished_at, exit_code)
                select ${ORG}, 'bulk', 'succeeded', ${top}, g, g, now() + n * interval '1 millisecond', now(), now(), 0
                from (select gen_random_uuid() as g, n from generate_series(1, 205) n) s
                returning id`
        ).map((row) => row.id);
        // A deep chain under the last finished task, a question at its bottom; and a deep open task without one.
        let tip = finished[204]!;
        for (let i = 0; i < 3; i += 1) tip = (await make(store, tip)).id;
        await asking(tip);
        const quiet = (await make(store, finished[203]!)).id;

        const tree = (await treeOf(top))!;
        const ids = tree.tasks.map((task) => task.taskId);
        expect(tree.tasks).toHaveLength(1 + 200);
        expect(tree.total).toBe(205 + 4);
        expect(ids).toContain(tip);
        expect(ids).toContain(quiet);
        expect(ids.indexOf(finished[204]!)).toBeLessThan(ids.indexOf(finished[203]!));
        for (const task of tree.tasks.slice(1)) expect(ids).toContain(task.parentTaskId);
        for (const task of tree.tasks.slice(1))
            expect(ids.indexOf(task.parentTaskId!)).toBeLessThan(ids.indexOf(task.taskId));
        expect(tree.tasks.filter((task) => task.open).map((task) => task.taskId)).toEqual(
            expect.arrayContaining([tip, quiet])
        );
    });

    it('open and finished: queued, running, waiting, asking and failed are open; succeeded, stopped, done and archived are not', async () => {
        const store = wide();
        const top = (await make(store)).id;
        const by: Record<string, string> = {};
        for (const key of [
            'queued',
            'running',
            'waiting',
            'asking',
            'failed',
            'succeeded',
            'stopped',
            'done',
            'archived',
            'failedDone',
        ]) {
            by[key] = (await make(store, top)).id;
        }
        await run(by.running!, 'running');
        await run(by.waiting!, 'succeeded');
        await waitOn(by.waiting!, [randomUUID()]);
        await asking(by.asking!);
        await run(by.failed!, 'failed');
        await run(by.succeeded!, 'succeeded');
        await run(by.stopped!, 'stopped');
        await run(by.done!, 'succeeded');
        await db.sql`update job set done_at = now() where id = ${by.done!}`;
        await run(by.archived!, 'failed');
        await db.sql`update job set archived_at = now() where id = ${by.archived!}`;
        await run(by.failedDone!, 'failed');
        await db.sql`update job set done_at = now() where id = ${by.failedDone!}`;

        const tree = (await treeOf(top))!;
        const open = (key: string) => tree.tasks.find((task) => task.taskId === by[key])!.open;
        for (const key of ['queued', 'running', 'waiting', 'asking', 'failed']) expect(open(key), key).toBe(true);
        for (const key of ['succeeded', 'stopped', 'done', 'archived', 'failedDone'])
            expect(open(key), key).toBe(false);
        expect(tree.tasks.find((task) => task.taskId === by.asking)!.needsAnswer).toBe(true);
        expect(tree.counts).toEqual({ open: 5, questions: 1, failed: 1, finished: 5 });
        expect(tree.total).toBe(10);
    });

    it('past the listed maximum the total, the counts, the tokens and the questions still cover everything', async () => {
        const store = wide();
        const top = (await make(store)).id;
        // 201 running tasks that each ask one question, in one statement. More than 200 sort ahead of the last one (a branch
        // with a question comes first, then depth and creation), so it is NOT listed; its question is the oldest.
        await db.sql`
            with seeded as (
                select gen_random_uuid() as id, gen_random_uuid() as lease, n from generate_series(1, 201) n
            ), jobs as (
                insert into job (org_id, id, root_job_id, command, status, attempts, orchestrator_root_job_id, lease_token,
                                 lease_expires_at, started_at, created_at)
                select ${ORG}, id, id, case when n = 201 then 'ask-last' else 'ask' end, 'running', 1, ${top}, lease,
                       now() + interval '1 day', now(), now() + n * interval '1 millisecond'
                from seeded
            )
            insert into job_question (org_id, job_id, question_id, attempt, claim_seq, lease_token, questions, state, asked_at)
            select ${ORG}, id, 'q', 1, 1, lease, ${db.sql.json([{ question: 'Past the cut?' }])}, 'pending',
                   now() - interval '1 hour' + case when n = 201 then interval '0' else n * interval '1 second' end
            from seeded`;
        const [last] = await db.sql<{ id: string }[]>`
            select id from job where org_id = ${ORG} and orchestrator_root_job_id = ${top} and command = 'ask-last'`;
        await db.sql`insert into task_token_usage (org_id, root_job_id, tokens) select ${ORG}, id, 10 from job where orchestrator_root_job_id = ${top}`;
        await db.sql`insert into task_token_usage (org_id, root_job_id, tokens) values (${ORG}, ${top}, 5)`;

        const tree = (await treeOf(top))!;
        expect(tree.tasks).toHaveLength(201);
        expect(tree.tasks.map((task) => task.taskId)).not.toContain(last!.id);
        expect(tree.total).toBe(201);
        expect(tree.counts).toEqual({ open: 201, questions: 201, failed: 0, finished: 0 });
        expect(tree.tokens).toEqual({ used: 2015, reported: 202 });
        // The questions cover the whole tree, the unlisted task's included: it asked first, so it heads the list.
        expect(tree.questions.total).toBe(201);
        expect(tree.questions.items).toHaveLength(50);
        expect(tree.questions.items[0]).toMatchObject({ taskId: last!.id, jobId: last!.id });
    });

    it('a thread without usage is null and not counted as reported, never zero', async () => {
        const { top, a, b } = await family();
        await db.sql`insert into task_token_usage (org_id, root_job_id, tokens) values (${ORG}, ${a}, 1200), (${ORG}, ${top}, 0)`;
        const tree = (await treeOf(top))!;
        expect(tree.tokens).toEqual({ used: 1200, reported: 2 });
        expect(tree.tasks.find((task) => task.taskId === a)!.tokens).toBe(1200);
        expect(tree.tasks.find((task) => task.taskId === top)!.tokens).toBe(0);
        expect(tree.tasks.find((task) => task.taskId === b)!.tokens).toBeNull();
    });

    it('another organization’s task is null, and none of its tasks is listed', async () => {
        const { top, a } = await family();
        expect(await treeOf(top, null, testOrg())).toBeNull();
        expect(await treeOf(randomUUID())).toBeNull();
        expect((await treeOf(a))!.tasks.map((task) => task.taskId)).toContain(a);
    });

    it('a failed read throws', async () => {
        const { top } = await family();
        await db.sql`alter table task_token_usage rename to task_token_usage_gone`;
        try {
            await expect(treeOf(top)).rejects.toThrow();
        } finally {
            await db.sql`alter table task_token_usage_gone rename to task_token_usage`;
        }
    });
});
