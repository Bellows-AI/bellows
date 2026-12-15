import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { agentInvokeMethods, type AgentInvokeInput, type AgentLinkInput } from '../src/db/agents/agent-invoke.js';
import { agentThreadMethods, type AgentFollowUpInput } from '../src/db/agents/agent-thread.js';
import { createAgentStore, snapshotOf } from '../src/db/agents/agent-store.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { mergeMethods } from '../src/db/jobs/job-store-merge.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { reclaimMethods } from '../src/db/jobs/job-store-reclaims.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { randomGithubId, testOrg } from './fixtures-accounts.js';
import { newAgent } from './fixtures-agents.js';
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

/** The follow-up transaction against a real database: link, thread admission, row and invocation in one commit. */

const enabled = Boolean(process.env.DATABASE_URL);

const ORG = testOrg();
const OTHER_ORG = testOrg();
const ALICE = { id: randomUUID(), githubUserId: randomGithubId(), login: 'alice-follow' };
const REPO = 'acme/web';
const LEASE_SECONDS = 300;
const SESSION = randomUUID();
const ISSUE: AgentLinkInput = { kind: 'github_issue', repo: REPO, number: 12 };

const db = useTestDb({ orgs: [ORG, OTHER_ORG], users: [ALICE] });

let store: ReturnType<typeof jobStoreOf>;

beforeAll(() => {
    if (!enabled) return;
    store = jobStoreOf({ sql: db.sql, orgId: ORG });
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
    // Rows other cases left queued in this organization are settled out of the way.
    for (let attempt = 0; attempt < 20; attempt += 1) {
        const claim = await jobs.claim(worker, LEASE_SECONDS);
        if (claim === null) break;
        if (claim.id === id) return claim;
        await jobs.session(claim.id, claim.leaseToken, SESSION);
        await jobs.complete(claim.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'out' });
    }
    throw new Error(`claim refused for ${id}`);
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

/** A settled agent thread (the first run succeeded) linked to `link`. */
async function settledThread(link: AgentLinkInput | null = ISSUE, agentId?: string) {
    const thread = await agentThread(link, agentId);
    await finish(thread.root, thread.claim);
    return thread;
}

const followInput = (
    agentId: string,
    n: number | string,
    over: Partial<AgentFollowUpInput> = {}
): AgentFollowUpInput => ({
    agentId,
    sourceRef: `${REPO}#12`,
    dedupeKey: `comment-${n}`,
    fingerprint: `fp-${n}`,
    input: { comment: 'text', author: 'octocat' },
    replyTarget: { github_issue: `${REPO}#12` },
    actor: { kind: 'github', login: 'octocat', id: 101 },
    command: 'Follow-up text',
    link: ISSUE,
    ...over,
});

const counts = async (root: string) => {
    const [row] = await db.sql<{ jobs: number; invocations: number }[]>`
        select (select count(*)::int from job where org_id = ${ORG} and root_job_id = ${root}) as jobs,
               (select count(*)::int from agent_invocation where org_id = ${ORG} and root_job_id = ${root}) as invocations
    `;
    return row!;
};

describe.skipIf(!enabled)('agent follow-up transaction', () => {
    it('creates a follow-up row and an invocation on the linked thread', async () => {
        const { agentId, root } = await settledThread();
        const before = await counts(root);
        const result = await store.followUpAgent(followInput(agentId, 9001));
        expect(result).toMatchObject({ kind: 'created', taskId: root });
        const after = await counts(root);
        expect(after.jobs).toBe(before.jobs + 1);
        expect(after.invocations).toBe(before.invocations + 1);
        const [row] = await db.sql`
            select * from job where org_id = ${ORG} and root_job_id = ${root} and id <> ${root} order by created_at desc limit 1
        `;
        expect(row).toMatchObject({ command: 'Follow-up text', created_by: null, agent_id: agentId, status: 'queued' });
        expect(row!.agent_snapshot).toMatchObject({ agentId });
        if (result.kind !== 'created') return;
        const [inv] =
            await db.sql`select * from agent_invocation where org_id = ${ORG} and id = ${result.invocationId}`;
        expect(inv).toMatchObject({
            source: 'github_comment',
            dedupe_key: 'comment-9001',
            root_job_id: root,
            actor: { kind: 'github', login: 'octocat', id: 101 },
            reply_target: { github_issue: `${REPO}#12` },
        });
        const open =
            await db.sql`select 1 from agent_thread_link where org_id = ${ORG} and root_job_id = ${root} and closed_at is null`;
        expect(open).toHaveLength(1);
    });

    it('answers busy and writes nothing while the thread runs', async () => {
        const { agentId, root } = await settledThread();
        expect((await store.followUpAgent(followInput(agentId, 9001))).kind).toBe('created');
        const before = await counts(root);
        expect(await store.followUpAgent(followInput(agentId, 9002))).toEqual({ kind: 'busy', taskId: root });
        expect(await counts(root)).toEqual(before);
    });

    it('replays the same comment and refuses a changed payload', async () => {
        const { agentId, root } = await settledThread();
        const first = await store.followUpAgent(followInput(agentId, 9001));
        if (first.kind !== 'created') throw new Error('not created');
        const before = await counts(root);
        expect(await store.followUpAgent(followInput(agentId, 9001))).toEqual({
            kind: 'replayed',
            invocationId: first.invocationId,
            taskId: root,
        });
        expect(await store.followUpAgent(followInput(agentId, 9001, { fingerprint: 'other' }))).toMatchObject({
            kind: 'refused',
            status: 409,
            code: 'DEDUPE_KEY_REUSED',
        });
        expect(await counts(root)).toEqual(before);
    });

    it('answers not_linked for a closed link, a done thread and an archived thread', async () => {
        const closed = await settledThread();
        await db.sql`update agent_thread_link set closed_at = now() where org_id = ${ORG} and root_job_id = ${closed.root}`;
        const done = await settledThread();
        await store.markDone(done.root, null);
        const archived = await settledThread();
        await store.archiveThread(archived.root, null);
        for (const { agentId, root } of [closed, done, archived]) {
            const before = await counts(root);
            expect(await store.followUpAgent(followInput(agentId, `nl-${root}`))).toEqual({ kind: 'not_linked' });
            expect(await counts(root)).toEqual(before);
        }
    });

    it('refuses a disabled agent and an unknown agent', async () => {
        const { agentId, root } = await settledThread();
        const before = await counts(root);
        await db.sql`update agent set enabled = false where org_id = ${ORG} and id = ${agentId}`;
        expect(await store.followUpAgent(followInput(agentId, 'dis'))).toMatchObject({
            kind: 'refused',
            status: 409,
            code: 'AGENT_DISABLED',
        });
        expect(await counts(root)).toEqual(before);
        expect(await store.followUpAgent(followInput(randomUUID(), 'unk'))).toMatchObject({
            kind: 'refused',
            status: 404,
            code: 'UNKNOWN_AGENT',
        });
    });

    it('keeps the threads of two agents on one issue apart', async () => {
        const issue: AgentLinkInput = {
            kind: 'github_issue',
            repo: REPO,
            number: 4000 + Math.floor(Math.random() * 1000),
        };
        const a = await settledThread(issue);
        const b = await settledThread(issue);
        const open = await store.openAgentLinks(issue);
        expect(open).toEqual([
            { agentId: a.agentId, rootJobId: a.root },
            { agentId: b.agentId, rootJobId: b.root },
        ]);
        const beforeB = await counts(b.root);
        expect(await store.followUpAgent(followInput(a.agentId, 'two', { link: issue }))).toMatchObject({
            kind: 'created',
            taskId: a.root,
        });
        expect(await counts(b.root)).toEqual(beforeB);
    });

    it('lets one of two concurrent follow-ups run and answers the other busy', async () => {
        const { agentId, root } = await settledThread();
        const before = await counts(root);
        const answers = await Promise.all([
            store.followUpAgent(followInput(agentId, 1)),
            store.followUpAgent(followInput(agentId, 2)),
        ]);
        expect(answers.map((a) => a.kind).sort()).toEqual(['busy', 'created']);
        const after = await counts(root);
        expect(after.jobs).toBe(before.jobs + 1);
        expect(after.invocations).toBe(before.invocations + 1);
    });

    it('keeps a GitHub-dependent skill on a linked follow-up of an installed org', async () => {
        const hiddenOf = async (id: string) =>
            (
                await db.sql<{ skill_hidden: { name: string }[] }[]>`select skill_hidden from job where id = ${id}`
            )[0]!.skill_hidden
                .map((h) => h.name)
                .sort();
        const follow = async (githubApp: boolean) => {
            const withApp = jobStoreOf({ sql: db.sql, orgId: ORG, githubApp });
            const prior = store;
            store = withApp;
            try {
                const { agentId, root } = await settledThread();
                const made = await store.followUpAgent(followInput(agentId, `skill-${githubApp}-${root}`));
                if (made.kind !== 'created') throw new Error('not created');
                const [row] = await db.sql<{ id: string }[]>`
                    select id from job where org_id = ${ORG} and root_job_id = ${root} and id <> ${root}
                `;
                return { root: await hiddenOf(root), followUp: await hiddenOf(row!.id) };
            } finally {
                store = prior;
            }
        };
        const installed = await follow(true);
        expect(installed.followUp).toEqual(installed.root);
        const absent = await follow(false);
        expect(absent.followUp).toEqual(absent.root);
        expect(installed.root.filter((n) => !absent.root.includes(n))).toEqual([]);
        expect(absent.root.length).toBeGreaterThan(installed.root.length);
    });
});
