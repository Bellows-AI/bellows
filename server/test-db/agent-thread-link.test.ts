import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { agentInvokeMethods, type AgentInvokeInput, type AgentLinkInput } from '../src/db/agents/agent-invoke.js';
import { agentThreadMethods } from '../src/db/agents/agent-thread.js';
import { createAgentStore, snapshotOf } from '../src/db/agents/agent-store.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { mergeMethods } from '../src/db/jobs/job-store-merge.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { reclaimMethods } from '../src/db/jobs/job-store-reclaims.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { randomGithubId, testOrg } from './fixtures-accounts.js';
import { newAgent } from './fixtures-agents.js';
import { expireLease, mustCreate } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(
        deps,
        claimMethods,
        mergeMethods,
        readMethods,
        reclaimMethods,
        runControlMethods,
        threadActionMethods,
        titleMethods,
        workerMethods,
        agentInvokeMethods,
        agentThreadMethods
    );

/** The links of an agent thread against a real database: the publication joins them, the thread's close releases them. */

const enabled = Boolean(process.env.DATABASE_URL);

const ORG = testOrg();
const OTHER_ORG = testOrg();
const ALICE = { id: randomUUID(), githubUserId: randomGithubId(), login: 'alice-links' };
const REPO = 'acme/web';
const LEASE_SECONDS = 300;
const SESSION = randomUUID();
const ISSUE: AgentLinkInput = { kind: 'github_issue', repo: REPO, number: 12 };

const db = useTestDb({ orgs: [ORG, OTHER_ORG], users: [ALICE] });

let store: ReturnType<typeof jobStoreOf>;

beforeAll(() => {
    if (!enabled) return;
    store = jobStoreOf({ sql: db.sql, orgId: ORG, prs: createPrLifecycleStore({ sql: db.sql, orgId: ORG }) });
});

/** An agent task started from `link` and claimed; `agentId` reuses an agent made earlier, `org` names another organization. */
async function agentThread(link: AgentLinkInput | null, agentId?: string, org = { id: ORG, jobs: () => store }) {
    const made =
        agentId === undefined ? await newAgent(db.sql, org.id, { slug: `a-${randomUUID().slice(0, 8)}` }) : null;
    const view = made?.view ?? (await createAgentStore({ sql: db.sql, orgId: org.id }).get(agentId as string))!;
    const input: AgentInvokeInput = {
        agentId: view.id,
        agentUpdatedAt: view.updatedAt,
        snapshot: snapshotOf(view, null),
        source: 'github_comment',
        sourceRef: `${REPO}#12`,
        dedupeKey: `comment-${randomUUID()}`,
        fingerprint: 'f1',
        input: {},
        replyTarget: null,
        actor: { kind: 'github', login: 'octocat', id: 101 },
        createdBy: null,
        command: 'Fix it',
        repo: REPO,
        baseBranch: null,
        workflow: null,
        link,
    };
    const result = await org.jobs().invokeAgent(input);
    if (result.kind !== 'created') throw new Error(`invoke refused: ${JSON.stringify(result)}`);
    const claim = await claimOf(result.taskId, 'worker-1', org.jobs());
    return { agentId: view.id, root: result.taskId, claim };
}

async function claimOf(id: string, worker = 'worker-1', jobs = store): Promise<Claim> {
    const claim = await jobs.claim(worker, LEASE_SECONDS);
    if (claim === null || claim.id !== id) throw new Error(`claim refused for ${id}`);
    return claim;
}

const publication = (pr: number) => ({
    repo: REPO,
    prNumber: pr,
    prUrl: `https://github.com/${REPO}/pull/${pr}`,
    headBranch: 'factory/x',
    baseBranch: 'main',
});

/** The verdict of a claimed run, published to `pr` when given. */
async function finish(id: string, claim: Claim, pr?: number, status: 'succeeded' | 'failed' = 'succeeded') {
    await store.session(id, claim.leaseToken, SESSION);
    return store.complete(id, claim.leaseToken, {
        status,
        exitCode: status === 'succeeded' ? 0 : 1,
        output: 'out',
        ...(pr === undefined ? {} : { publication: publication(pr) }),
    });
}

const links = (root: string) => db.sql<
    {
        kind: string;
        repo: string;
        number: number;
        root_job_id: string;
        invocation_id: string | null;
        closed_at: Date | null;
    }[]
>`
    select kind, repo, number, root_job_id, invocation_id, closed_at from agent_thread_link
    where org_id = ${ORG} and root_job_id = ${root} order by kind
`;

const openKinds = async (root: string) => (await links(root)).filter((l) => l.closed_at === null).map((l) => l.kind);

describe.skipIf(!enabled)('agent thread links', () => {
    it('links the published pull request to the thread of an agent task', async () => {
        const { root, claim } = await agentThread(ISSUE);
        await finish(root, claim, 7);
        const rows = await links(root);
        expect(rows.map((r) => [r.kind, r.number, r.closed_at])).toEqual([
            ['github_issue', 12, null],
            ['github_pr', 7, null],
        ]);
        expect(rows.every((r) => r.root_job_id === root)).toBe(true);
        expect(rows[1]!.invocation_id).toBe(rows[0]!.invocation_id);
        expect(rows[1]!.invocation_id).not.toBeNull();
        const [pr] =
            await db.sql`select 1 from job_pr where org_id = ${ORG} and root_job_id = ${root} and pr_number = 7`;
        expect(pr).toBeDefined();
    });

    it('links a republished pull request once', async () => {
        const { root, claim } = await agentThread(ISSUE);
        await finish(root, claim, 7);
        const followUp = await store.createFollowUp(root, 'again', null);
        if (typeof followUp === 'string') throw new Error(`follow-up refused: ${followUp}`);
        const second = await claimOf(followUp.id);
        const verdict = await finish(followUp.id, second, 7);
        expect(verdict.result).toBe('ok');
        expect(await openKinds(root)).toEqual(['github_issue', 'github_pr']);
    });

    it('links nothing for a task without an agent', async () => {
        const { id } = await mustCreate(store.create('plain', null, { repo: REPO, executor: null }));
        const claim = await claimOf(id);
        await finish(id, claim, 8);
        const rows =
            await db.sql`select 1 from agent_thread_link where org_id = ${ORG} and repo = ${REPO} and number = 8`;
        expect(rows).toHaveLength(0);
    });

    it('keeps the verdict when another thread of the agent already holds the pull request', async () => {
        const other = await agentThread({ kind: 'github_pr', repo: REPO, number: 7 });
        await finish(other.root, other.claim);
        const { root, claim } = await agentThread(ISSUE, other.agentId);
        const verdict = await finish(root, claim, 7);
        expect(verdict.result).toBe('ok');
        const [pr] =
            await db.sql`select 1 from job_pr where org_id = ${ORG} and root_job_id = ${root} and pr_number = 7`;
        expect(pr).toBeDefined();
        expect(await openKinds(root)).toEqual(['github_issue']);
        expect(await openKinds(other.root)).toEqual(['github_pr']);
    });

    it('closes the link at once when the pull request was merged before publication', async () => {
        const { root, claim } = await agentThread(ISSUE);
        await store.closeMergedPr(REPO, 7, `merge-${randomUUID()}`);
        await finish(root, claim, 7);
        const rows = await links(root);
        expect(rows.map((r) => r.kind)).toEqual(['github_issue', 'github_pr']);
        expect(rows.every((r) => r.closed_at !== null)).toBe(true);
        const [done] = await db.sql`select 1 from job where org_id = ${ORG} and id = ${root} and done_at is not null`;
        expect(done).toBeDefined();
    });

    it('closes every link of a thread in the transaction that marks it done', async () => {
        const { root, claim } = await agentThread(ISSUE);
        await finish(root, claim, 7);
        const inside: (Date | null)[] = [];
        await expect(
            db.sql.begin(async (tx) => {
                await tx`update job set done_at = now() where org_id = ${ORG} and root_job_id = ${root}`;
                const rows = await tx<{ closed_at: Date | null }[]>`
                    select closed_at from agent_thread_link where org_id = ${ORG} and root_job_id = ${root}
                `;
                inside.push(...rows.map((r) => r.closed_at));
                throw new Error('rollback');
            })
        ).rejects.toThrow('rollback');
        expect(inside).toHaveLength(2);
        expect(inside.every((c) => c !== null)).toBe(true);
        expect(await openKinds(root)).toEqual(['github_issue', 'github_pr']);
        await store.markDone(root, null);
        expect(await openKinds(root)).toEqual([]);
    });

    it('closes the links of an archived thread', async () => {
        const { root, claim } = await agentThread(ISSUE);
        await finish(root, claim);
        expect(await openKinds(root)).toEqual(['github_issue']);
        await store.archiveThread(root, null);
        expect(await openKinds(root)).toEqual([]);
        await store.unarchiveThread(root, null);
        expect(await openKinds(root)).toEqual([]);
    });

    it('closes the pull request link at the merge and the issue link when the thread settles', async () => {
        const { root, claim } = await agentThread(ISSUE);
        await db.sql`
            insert into agent_thread_link (org_id, agent_id, kind, repo, number, root_job_id)
            select org_id, agent_id, 'github_pr', ${REPO}, 7, id from job where org_id = ${ORG} and id = ${root}
        `;
        await db.sql`
            insert into job_pr (org_id, root_job_id, repo, pr_number, pr_url, head_branch, base_branch)
            values (${ORG}, ${root}, ${REPO}, 7, ${`https://github.com/${REPO}/pull/7`}, 'factory/x', 'main')
        `;
        await store.closeMergedPr(REPO, 7, `merge-${randomUUID()}`);
        expect(await openKinds(root)).toEqual(['github_issue']);
        await finish(root, claim);
        expect(await openKinds(root)).toEqual([]);
    });

    it('keeps the links through a stop, a retry, a takeover and a restart', async () => {
        const { root, claim } = await agentThread(ISSUE);
        await finish(root, claim, 7, 'failed');
        const expectOpen = async () => {
            const rows = await links(root);
            expect(rows.map((r) => [r.kind, r.root_job_id, r.closed_at])).toEqual([
                ['github_issue', root, null],
                ['github_pr', root, null],
            ]);
        };
        await expectOpen();
        const retry = await store.createRetry(root, null);
        if (typeof retry === 'string') throw new Error(`retry refused: ${retry}`);
        await expectOpen();
        await claimOf(retry.id, 'worker-1');
        await expectOpen();
        await expireLease(db.sql, retry.id);
        await claimOf(retry.id, 'worker-2');
        await expectOpen();
        await store.stop(retry.id, null);
        await expectOpen();
        // A restart reads the same rows through a new store instance: the links live in the database.
        const restarted = jobStoreOf({ sql: db.sql, orgId: ORG });
        expect(await restarted.openAgentLinks(ISSUE)).toContainEqual(expect.objectContaining({ rootJobId: root }));
        await expectOpen();
    });

    it('never reopens a closed link when the thread is reopened', async () => {
        const { root, claim } = await agentThread(ISSUE);
        await finish(root, claim, 7);
        await store.markDone(root, null);
        expect(await store.reopen(root)).toEqual({ result: 'ok' });
        const rows = await links(root);
        expect(rows).toHaveLength(2);
        expect(rows.every((r) => r.closed_at !== null)).toBe(true);
    });

    it('closes the link of a pull request no thread published when its merge is recorded', async () => {
        const { root, claim } = await agentThread({ kind: 'github_pr', repo: REPO, number: 9 });
        await finish(root, claim);
        const otherStore = jobStoreOf({ sql: db.sql, orgId: OTHER_ORG });
        const other = await agentThread({ kind: 'github_pr', repo: REPO, number: 9 }, undefined, {
            id: OTHER_ORG,
            jobs: () => otherStore,
        });
        const [row] = await db.sql<{ n: number }[]>`
            select count(*)::int as n from job_pr where org_id = ${ORG} and pr_number = 9
        `;
        expect(row!.n).toBe(0);
        const delivery = `merge-${randomUUID()}`;
        expect(await store.closeMergedPr(REPO, 9, delivery)).toMatchObject({ outcome: 'applied' });
        expect(await openKinds(root)).toEqual([]);
        const [stillOpen] = await db.sql<{ n: number }[]>`
            select count(*)::int as n from agent_thread_link
            where org_id = ${OTHER_ORG} and root_job_id = ${other.root} and closed_at is null
        `;
        expect(stillOpen!.n).toBe(1);
        expect(await store.closeMergedPr(REPO, 9, `${delivery}-again`)).toEqual({
            outcome: 'duplicate',
            closedRoots: 0,
        });
    });

    it('never links again a pull request of a thread whose link closed', async () => {
        const { root, claim } = await agentThread(ISSUE);
        await finish(root, claim, 7);
        await store.markDone(root, null);
        expect(await store.reopen(root)).toEqual({ result: 'ok' });
        const reopened = await store.createFollowUp(root, 'again', null);
        if (typeof reopened === 'string') throw new Error(`follow-up refused: ${reopened}`);
        await finish(reopened.id, await claimOf(reopened.id), 7);
        expect(await openKinds(root)).toEqual([]);
        expect(await links(root)).toHaveLength(2);
    });
});
