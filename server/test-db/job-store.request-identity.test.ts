import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { USER_SCOPE } from '@factory-ai/core/contract';
import { agentInvokeMethods, type AgentLinkInput } from '../src/db/agents/agent-invoke.js';
import { snapshotOf } from '../src/db/agents/agent-store.js';
import { agentThreadMethods } from '../src/db/agents/agent-thread.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { replayMethods } from '../src/db/jobs/job-store-replays.js';
import { reviewMethods, reviewRefOf, type ReviewerSpec } from '../src/db/jobs/job-store-reviews.js';
import { insertWorkflowSuccessor } from '../src/db/jobs/job-store-rows.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { requestIdFragment } from '../src/db/jobs/job-store-sql-fragments.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { orgSql, REQUEST_ROLE } from '../src/db/org-sql.js';
import { boardPool } from '../src/db/pool.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { sweepRuntimeWakes } from '../src/db/workflows/workflow-blocks/runtime.js';
import type { WorkflowDefinition } from '../src/db/workflows/workflow-schema.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { newAgent } from './fixtures-agents.js';
import { expireLease } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';
import { readersAnswering, recordStart, SHA_A } from './replay-fixtures.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        agentInvokeMethods,
        agentThreadMethods,
        claimMethods,
        replayMethods,
        reviewMethods,
        runControlMethods,
        threadActionMethods,
        titleMethods,
        workerMethods
    );
type JobSlices = ReturnType<typeof jobStoreOf>;

/** Which request a run belongs to (198): nothing copies it for a writer, so each path that inserts a run has a case. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER_ORG = testOrg();
const USER = testUser('request-owner');
const LEASE_SECONDS = 300;
const REPO = 'acme/web';
const OK = { status: 'succeeded', exitCode: 0, output: 'ok' } as const;
const FAILED = { status: 'failed', exitCode: 1, output: 'no' } as const;
const SECURITY: ReviewerSpec = {
    name: 'security',
    instructions: 'Look for injection.',
    timeoutMinutes: 5,
    connections: [],
};

const db = useTestDb({ orgs: [ORG, OTHER_ORG], users: [USER], max: 4 });
let sql: Sql;
let requestPool: Sql;
let store: JobSlices;
let prs: ReturnType<typeof createPrLifecycleStore>;

const storeOn = (on: Sql): JobSlices =>
    jobStoreOf({
        sql: on,
        orgId: ORG,
        prs,
        plan: {
            readFor: async () => ({ config: null, error: null, services: [], revision: null, reviewers: [SECURITY] }),
        },
    });

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    prs = createPrLifecycleStore({ sql, orgId: ORG });
    store = storeOn(sql);
    requestPool = boardPool(db.url as string, { max: 1, statementTimeoutMs: 10_000, role: REQUEST_ROLE });
});

afterAll(async () => {
    if (enabled) await requestPool.end({ timeout: 5 });
});

/** What the row stores, and the request it reads as. */
const requestOf = async (id: string): Promise<{ stored: string | null; request: string }> => {
    const [row] = await sql<{ stored: string | null; request: string }[]>`
        select j.request_job_id as stored, ${requestIdFragment(sql, 'j')} as request from job j where j.id = ${id}
    `;
    return { ...row! };
};
const continues = (request: string) => ({ stored: request, request });

const idOf = (made: { id: string } | string): string => {
    if (typeof made === 'string') throw new Error(`refused: ${made}`);
    return made.id;
};
const create = async (): Promise<string> =>
    idOf(await store.create('do the work', USER.id, { repo: REPO, executor: null }));
const claimOf = async (id: string): Promise<Claim> => {
    const claim = await store.claim('worker-1', LEASE_SECONDS);
    expect(claim?.id).toBe(id);
    return claim!;
};
const run = async (id: string, verdict: typeof OK | typeof FAILED = OK): Promise<void> => {
    const claim = await claimOf(id);
    await store.complete(id, claim.leaseToken, verdict);
};
const followUp = async (id: string): Promise<string> => idOf(await store.createFollowUp(id, 'more', USER.id));

const walkOf = (definition: WorkflowDefinition) =>
    store
        .create('go', USER.id, {
            repo: REPO,
            executor: null,
            workflow: {
                id: randomUUID(),
                name: 'walk',
                node: definition.entry,
                snapshot: definition,
                params: {},
            },
        })
        .then(idOf);
/** The one run of `node` in the thread. */
const atNode = async (root: string, node: string): Promise<string> => {
    const rows = await sql<{ id: string }[]>`
        select id from job where org_id = ${ORG} and root_job_id = ${root} and workflow_node = ${node}
    `;
    expect(rows).toHaveLength(1);
    return rows[0]!.id;
};

const CHAIN: WorkflowDefinition = {
    entry: 'plan',
    params: [],
    nodes: [
        { name: 'plan', kind: 'agent', session: 'resume', prompt: 'plan' },
        { name: 'build', kind: 'agent', session: 'resume', prompt: 'build' },
        { name: 'check', kind: 'agent', session: 'fresh', publish: true, prompt: 'check' },
    ],
    edges: [
        { from: 'plan', to: 'build', when: 'succeeded' },
        { from: 'build', to: 'check', when: 'succeeded' },
    ],
};

/** `publish` opens the PR, then the thread parks until a review arrives. */
const WAITING: WorkflowDefinition = {
    entry: 'publish',
    params: [],
    nodes: [
        { name: 'publish', kind: 'agent', session: 'fresh', publish: true, prompt: 'publish' },
        {
            name: 'react',
            kind: 'agent',
            session: 'fresh',
            prompt: 'react to the review',
            runtime: { runtime: 'pr-delivery-wait', block: 'fake/test-block', params: {} },
        },
    ],
    edges: [{ from: 'publish', to: 'react', when: 'succeeded' }],
};

const successorOf = (parentJobId: string) => (tx: TransactionSql) =>
    insertWorkflowSuccessor(tx, {
        orgId: ORG,
        command: 'next step',
        createdBy: USER.id,
        repo: REPO,
        executor: null,
        executorScope: USER_SCOPE,
        parentJobId,
        sessionId: null,
        rootJobId: parentJobId,
        workflowId: null,
        workflowName: 'walk',
        workflowNode: 'next',
    });

const reviewOf = async (on: JobSlices, caller: Claim): Promise<string> => {
    const key = `sec-${randomUUID().slice(0, 8)}`;
    const asked = await on.requestReview(caller.id, caller.leaseToken, {
        key,
        profile: SECURITY.name,
        revision: 'h:1',
        ref: reviewRefOf(caller.id, key),
    });
    if (asked.result !== 'created') throw new Error(`review refused: ${asked.result}`);
    return asked.review.id;
};

/** A running follow-up that continues the request of an earlier run of its thread, and that request. */
async function continuingCaller(): Promise<{ caller: Claim; request: string }> {
    const root = await create();
    await run(root);
    const middle = await followUp(root);
    await run(middle);
    const later = await followUp(middle);
    await sql`update job set request_job_id = ${middle} where id = ${later}`;
    return { caller: await claimOf(later), request: middle };
}

describe.skipIf(!enabled)('the request a run belongs to — database', () => {
    describe('a new request', () => {
        const REPLAY_READERS = readersAnswering(null, null);
        const ISSUE: AgentLinkInput = { kind: 'github_issue', repo: REPO, number: 12 };
        const invoked = async () => {
            const { view } = await newAgent(sql, ORG, { slug: `a-${randomUUID().slice(0, 8)}` });
            const made = await store.invokeAgent({
                agentId: view.id,
                agentUpdatedAt: view.updatedAt,
                snapshot: snapshotOf(view, null),
                source: 'github_comment',
                sourceRef: `${REPO}#12`,
                dedupeKey: randomUUID(),
                fingerprint: 'fp',
                input: {},
                replyTarget: null,
                actor: { kind: 'github', login: 'octocat', id: 101 },
                createdBy: null,
                command: 'Fix it',
                repo: REPO,
                baseBranch: null,
                workflow: null,
                link: ISSUE,
            });
            if (made.kind !== 'created') throw new Error(`invoke refused: ${JSON.stringify(made)}`);
            return { agentId: view.id, id: made.taskId };
        };
        const PATHS: [string, () => Promise<string>][] = [
            ['a create', create],
            ['an agent invocation', async () => (await invoked()).id],
            [
                'a replay',
                async () => {
                    const source = await create();
                    await run(source);
                    await recordStart(sql, ORG, source, SHA_A);
                    const made = await store.createReplay(
                        { source, requesterId: USER.id, overrides: {} },
                        REPLAY_READERS
                    );
                    if (made.result !== 'created') throw new Error(`replay refused: ${JSON.stringify(made)}`);
                    return made.id;
                },
            ],
            [
                'a follow-up of a run that continues a request',
                async () => {
                    const { caller } = await continuingCaller();
                    await store.complete(caller.id, caller.leaseToken, OK);
                    return followUp(caller.id);
                },
            ],
            [
                'an agent comment’s follow-up',
                async () => {
                    const { agentId, id } = await invoked();
                    await run(id);
                    const made = await store.followUpAgent({
                        agentId,
                        sourceRef: `${REPO}#12`,
                        dedupeKey: randomUUID(),
                        fingerprint: 'fp-2',
                        input: { comment: 'text', author: 'octocat' },
                        replyTarget: null,
                        actor: { kind: 'github', login: 'octocat', id: 101 },
                        command: 'Follow-up text',
                        link: ISSUE,
                    });
                    expect(made).toMatchObject({ kind: 'created' });
                    const [row] = await sql<{ id: string }[]>`
                        select id from job where org_id = ${ORG} and root_job_id = ${id} and id <> ${id}
                    `;
                    return row!.id;
                },
            ],
            [
                'a retry of a run that continues a request',
                async () => {
                    const { caller } = await continuingCaller();
                    await store.complete(caller.id, caller.leaseToken, FAILED);
                    return idOf(await store.createRetry(caller.id, USER.id));
                },
            ],
        ];
        it.each(PATHS)('%s starts its own request', async (_, make) => {
            const id = await make();
            expect(await requestOf(id)).toEqual({ stored: null, request: id });
        });
    });

    it('a takeover keeps the request', async () => {
        const id = await create();
        const first = await claimOf(id);
        await expireLease(sql, id);
        const next = await claimOf(id);
        expect(next.claimSeq).toBeGreaterThan(first.claimSeq);
        expect(await requestOf(id)).toEqual({ stored: null, request: id });
    });

    it('a takeover of a run that continues a request keeps that request', async () => {
        const { caller, request } = await continuingCaller();
        await expireLease(sql, caller.id);
        const next = await claimOf(caller.id);
        expect(next.claimSeq).toBeGreaterThan(caller.claimSeq);
        expect(await requestOf(caller.id)).toEqual(continues(request));
    });

    it('a chain of two workflow transitions names the first run', async () => {
        const root = await walkOf(CHAIN);
        await run(root);
        const build = await atNode(root, 'build');
        await run(build);
        expect(await requestOf(build)).toEqual(continues(root));
        expect(await requestOf(await atNode(root, 'check'))).toEqual(continues(root));
    });

    it('a transition after a follow-up keeps the follow-up’s request', async () => {
        const root = await walkOf(CHAIN);
        await run(root, FAILED);
        const asked = await followUp(root);
        await run(asked);
        expect(await requestOf(await atNode(root, 'build'))).toEqual(continues(asked));
    });

    it('a wait wake keeps the request of the run that parked, though a follow-up ran since', async () => {
        const root = await walkOf(WAITING);
        const claim = await claimOf(root);
        await store.complete(root, claim.leaseToken, {
            ...OK,
            publication: {
                repo: REPO,
                prNumber: 7,
                prUrl: `https://github.com/${REPO}/pull/7`,
                headBranch: `factory/${root}`,
                baseBranch: 'main',
            },
        });
        await run(await followUp(root), FAILED);
        await prs.recordDelivery({
            deliveryId: randomUUID(),
            event: 'pull_request_review',
            action: 'submitted',
            repo: REPO,
            prNumber: 7,
        });
        await sweepRuntimeWakes({ sql, orgId: ORG, prs });
        expect(await requestOf(await atNode(root, 'react'))).toEqual(continues(root));
    });

    it('a declared review belongs to its caller’s request', async () => {
        const root = await create();
        const first = await claimOf(root);
        expect(await requestOf(await reviewOf(store, first))).toEqual(continues(root));
        await store.stop(root, USER.id);
        await store.complete(root, first.leaseToken, OK);

        const { caller, request } = await continuingCaller();
        expect(await requestOf(await reviewOf(store, caller))).toEqual(continues(request));
    });

    it('writes the same values as the request role', async () => {
        const scopedSql = orgSql(requestPool, ORG);
        const scoped = storeOn(scopedSql);
        const { caller, request } = await continuingCaller();
        expect(await requestOf(await scopedSql.begin(successorOf(caller.id)))).toEqual(continues(request));
        expect(await requestOf(await reviewOf(scoped, caller))).toEqual(continues(request));

        const [target] = await sql<{ id: string }[]>`
            insert into job (org_id, id, root_job_id, command, status, created_by, execution_user_id, finished_at)
            select ${ORG}, x, x, 'finished', 'succeeded', ${USER.id}, ${USER.id}, now()
            from (select gen_random_uuid() as x) s returning id
        `;
        const [asking] = await sql<{ root_job_id: string }[]>`select root_job_id from job where id = ${caller.id}`;
        const claim = { jobId: caller.id, claimSeq: caller.claimSeq };
        const key = randomUUID();
        const asked = idOf(
            await scoped.createFollowUp(
                target!.id,
                'more',
                USER.id,
                { operation: 'follow-up', key, fingerprint: 'fp' },
                undefined,
                false,
                undefined,
                null,
                claim
            )
        );
        expect(await requestOf(asked)).toEqual({ stored: null, request: asked });
        const [row] = await sql`
            select request_parent_root_job_id as asked_by, idempotency_key as key from job where id = ${asked}
        `;
        expect(row).toEqual({ asked_by: asking!.root_job_id, key: `task/${asking!.root_job_id}/${key}` });
    });

    it('never copies from, and inserts nothing for, a run of another organization', async () => {
        const foreign = idOf(
            await jobStoreOf({ sql, orgId: OTHER_ORG }).create('theirs', USER.id, { repo: null, executor: null })
        );
        // A successor of a run its own organization does not have is refused: the request, the skills and the asker of that
        // run are never read as "none", least of all the asker, where none means "a person asked" (204).
        for (const on of [sql, orgSql(requestPool, ORG)]) {
            await expect(on.begin(successorOf(foreign))).rejects.toThrow('was not found');
            const [made] = await sql<{ n: number }[]>`
                select count(*)::int as n from job where parent_job_id = ${foreign}
            `;
            expect(made!.n).toBe(0);
        }
    });
});
