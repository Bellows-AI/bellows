import { randomInt, randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAgentTriggerRetry, handleCommentEvent, type CommentPayload } from '../src/agents/comment-trigger.js';
import { agentInvokeMethods } from '../src/db/agents/agent-invoke.js';
import { createAgentStore } from '../src/db/agents/agent-store.js';
import { agentThreadMethods } from '../src/db/agents/agent-thread.js';
import { createAgentTriggerStore } from '../src/db/agents/agent-trigger-store.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { mergeMethods } from '../src/db/jobs/job-store-merge.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { reclaimMethods } from '../src/db/jobs/job-store-reclaims.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import type { CommentTriggerGitHub, PermissionRead } from '../src/github/trigger-client.js';
import { INVOKE_CHECKS } from '../src/routes/agent-invoke.js';
import { testOrg } from './fixtures-accounts.js';
import { newAgent } from './fixtures-agents.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

/** Comments on linked threads end to end over the real tables: the webhook entry, the pending queue, the job store. */
const enabled = Boolean(process.env.DATABASE_URL);
const ORGS = Array.from({ length: 6 }, () => testOrg());
const REPO = 'acme/web';
const PR = 7;
const ISSUE = 12;
const LEASE_SECONDS = 300;
const BACKOFF_PLUS_MS = 31_000;
const db = useTestDb({ max: 4, orgs: ORGS });

let sql: Sql;
const clock = { t: Date.now() };

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
});

beforeEach(() => {
    clock.t = Date.now();
});

const commentId = () => randomInt(1, 2_000_000_000);

const PARAMS = ['title', 'body', 'labels', 'comment', 'pr', 'issue', 'head', 'base', 'author'].map((name) => ({
    name,
    type: 'string' as const,
    required: false,
    untrusted: ['title', 'body', 'labels', 'comment'].includes(name),
}));

/** One organization's world: a real agent with a `triage` trigger, the real job store and a GitHub stub fed by a queue. */
async function arena(index: number) {
    const org = ORGS[index] as string;
    const made = await newAgent(sql, org, {
        slug: 'triage',
        repos: [REPO],
        repo: REPO,
        promptTemplate: 'Handle {{param.comment}}',
        params: PARAMS,
    });
    const triggers = createAgentTriggerStore({ sql, orgId: org, now: () => new Date(clock.t) });
    const created = await triggers.create(
        made.id,
        { kind: 'github_comment', on: 'both', repos: [REPO], command: 'triage', minPermission: 'write', enabled: true },
        null
    );
    if (!('id' in created)) throw new Error('trigger was refused');
    const store = jobSlices(
        { sql, orgId: org, prs: createPrLifecycleStore({ sql, orgId: org }) },
        claimMethods,
        mergeMethods,
        readMethods,
        reclaimMethods,
        threadActionMethods,
        titleMethods,
        workerMethods,
        agentInvokeMethods,
        agentThreadMethods
    );
    const github = {
        queue: [] as PermissionRead[],
        reactions: [] as number[],
        async permissionOf(): Promise<PermissionRead> {
            return github.queue.shift() ?? { kind: 'known', permission: 'write' };
        },
        async pullOf() {
            return { kind: 'known' as const, head: 'feature', base: 'main' };
        },
        async acknowledge(_repo: string, id: number) {
            github.reactions.push(id);
            return true;
        },
    } satisfies CommentTriggerGitHub & Record<string, unknown>;
    const runtime = {
        agents: createAgentStore({ sql, orgId: org }),
        agentTriggers: triggers,
        agentTriggerGitHub: github,
        jobs: store,
    };
    const orgs = { list: async () => [{ id: org }], for: async () => runtime } as never;
    const payloadOf = (id: number, target: 'pr' | 'issue', body: string): CommentPayload => {
        const number = target === 'pr' ? PR : ISSUE;
        return {
            action: 'created',
            installation: { id: Number(org) },
            repository: { full_name: REPO },
            issue: {
                number,
                title: 'Fix login',
                body: 'The body',
                labels: [],
                ...(target === 'pr' ? { pull_request: {} } : {}),
            },
            comment: {
                id,
                html_url: `https://github.com/${REPO}/${target === 'pr' ? 'pull' : 'issues'}/${number}#issuecomment-${id}`,
                body,
                user: { login: 'octocat', id: 101, type: 'User' },
            },
        };
    };
    const post = (target: 'pr' | 'issue', body: string, id = commentId()) =>
        handleCommentEvent({ orgs, payload: payloadOf(id, target, body), checks: INVOKE_CHECKS }).then(() => id);
    const pass = () =>
        createAgentTriggerRetry({
            orgs,
            checks: INVOKE_CHECKS,
            now: () => clock.t,
            passBudgetMs: 60_000,
            itemTimeoutMs: 1_000,
        })();
    const rootOfComment = async (id: number) =>
        (
            await sql<{ root_job_id: string }[]>`
                select root_job_id from agent_invocation where org_id = ${org} and dedupe_key = ${`comment-${id}`}
            `
        )[0]?.root_job_id;
    const finish = async (claim: Claim, pr?: number) => {
        await store.session(claim.id, claim.leaseToken, randomUUID());
        await store.complete(claim.id, claim.leaseToken, {
            status: 'succeeded',
            exitCode: 0,
            output: 'done',
            ...(pr === undefined
                ? {}
                : {
                      publication: {
                          repo: REPO,
                          prNumber: pr,
                          prUrl: `https://github.com/${REPO}/pull/${pr}`,
                          headBranch: 'factory/x',
                          baseBranch: 'main',
                      },
                  }),
        });
    };
    const claimNext = async () => {
        const claim = await store.claim('worker-1', LEASE_SECONDS);
        if (claim === null) throw new Error('nothing to claim');
        return claim;
    };
    /** A task started by a comment on the issue, claimed; its verdict is not sent yet. */
    const startFromIssue = async () => {
        const id = await post('issue', '@bellows triage go');
        const root = await rootOfComment(id);
        if (root === undefined) throw new Error('the comment started no task');
        return { root, claim: await claimNext() };
    };
    /** A task started from the issue and settled with pull request 7 published. */
    const settledThread = async () => {
        const { root, claim } = await startFromIssue();
        await finish(claim, PR);
        return root;
    };
    const settleFollowUp = async () => finish(await claimNext());
    const roots = async () =>
        (
            await sql<{ n: number }[]>`
                select count(*)::int as n from job where org_id = ${org} and id = root_job_id and agent_id is not null
            `
        )[0]!.n;
    const threadJobs = async (root: string) =>
        (
            await sql<
                { n: number }[]
            >`select count(*)::int as n from job where org_id = ${org} and root_job_id = ${root}`
        )[0]!.n;
    const invocationKeys = async (root: string) =>
        (
            await sql<{ dedupe_key: string }[]>`
                select dedupe_key from agent_invocation where org_id = ${org} and root_job_id = ${root}
                order by created_at, id
            `
        ).map((r) => r.dedupe_key);
    const openLinks = (root: string) =>
        sql<{ kind: string; number: number }[]>`
            select kind, number from agent_thread_link
            where org_id = ${org} and root_job_id = ${root} and closed_at is null order by kind
        `;
    const pendingRows = (id: number) =>
        sql<
            { attempts: number }[]
        >`select attempts from agent_trigger_pending where org_id = ${org} and comment_id = ${id}`;
    return {
        org,
        store,
        github,
        post,
        pass,
        startFromIssue,
        settledThread,
        settleFollowUp,
        finish,
        roots,
        threadJobs,
        invocationKeys,
        openLinks,
        pendingRows,
        rootOfComment,
    };
}

describe.skipIf(!enabled)('linked follow-ups flow', () => {
    it('lands comments from the pull request and from the issue on one thread', async () => {
        const a = await arena(0);
        const root = await a.settledThread();
        const first = await a.post('pr', '@bellows triage first');
        await a.settleFollowUp();
        const second = await a.post('issue', '@bellows triage second');
        expect(await a.threadJobs(root)).toBe(3);
        expect((await a.invocationKeys(root)).slice(1)).toEqual([`comment-${first}`, `comment-${second}`]);
        expect(await a.rootOfComment(first)).toBe(root);
        expect(await a.rootOfComment(second)).toBe(root);
        expect(await a.roots()).toBe(1);
    });

    it('follows up once for a comment delivered twice', async () => {
        const a = await arena(1);
        const root = await a.settledThread();
        const id = commentId();
        await Promise.all([a.post('pr', '@bellows triage once', id), a.post('pr', '@bellows triage once', id)]);
        await a.post('pr', '@bellows triage once', id);
        expect(await a.threadJobs(root)).toBe(2);
        expect((await a.invocationKeys(root)).filter((k) => k === `comment-${id}`)).toHaveLength(1);
        expect(a.github.reactions.filter((r) => r === id)).toHaveLength(1);
    });

    it('retries an unconfirmed permission read and then follows up once', async () => {
        const a = await arena(2);
        const root = await a.settledThread();
        a.github.queue.push(
            { kind: 'unconfirmed', reason: 'upstream-error', retryAfterMs: null },
            { kind: 'known', permission: 'write' }
        );
        const id = await a.post('pr', '@bellows triage again');
        expect(await a.pendingRows(id)).toMatchObject([{ attempts: 1 }]);
        expect(await a.threadJobs(root)).toBe(1);
        clock.t += BACKOFF_PLUS_MS;
        await a.pass();
        expect(await a.threadJobs(root)).toBe(2);
        expect((await a.invocationKeys(root)).filter((k) => k === `comment-${id}`)).toHaveLength(1);
        expect(await a.pendingRows(id)).toEqual([]);
    });

    it('treats a comment before the link commit as a comment on an unlinked pull request', async () => {
        const a = await arena(3);
        const { root, claim } = await a.startFromIssue();
        const id = await a.post('pr', '@bellows triage go');
        const own = await a.rootOfComment(id);
        expect(own).toBeDefined();
        expect(own).not.toBe(root);
        expect(await a.openLinks(own as string)).toEqual([{ kind: 'github_pr', number: PR }]);
        await a.finish(claim, PR);
        const prLinks = await sql<{ root_job_id: string }[]>`
            select root_job_id from agent_thread_link
            where org_id = ${a.org} and kind = 'github_pr' and number = ${PR} and closed_at is null
        `;
        expect(prLinks.map((l) => l.root_job_id)).toEqual([own]);
        expect(await a.roots()).toBe(2);
    });

    it('treats a comment after the link commit as a follow-up', async () => {
        const a = await arena(4);
        const root = await a.settledThread();
        const id = await a.post('pr', '@bellows triage go');
        expect(await a.rootOfComment(id)).toBe(root);
        expect(await a.threadJobs(root)).toBe(2);
        expect(await a.roots()).toBe(1);
    });

    it('starts a new task after the merge released the link', async () => {
        const a = await arena(5);
        const root = await a.settledThread();
        await a.post('pr', '@bellows triage first');
        await a.settleFollowUp();
        const before = await a.threadJobs(root);
        await a.store.closeMergedPr(REPO, PR, `merge-${randomUUID()}`);
        expect(await a.openLinks(root)).toEqual([]);
        const id = await a.post('pr', '@bellows triage start over');
        const fresh = await a.rootOfComment(id);
        expect(fresh).toBeDefined();
        expect(fresh).not.toBe(root);
        expect(await a.openLinks(fresh as string)).toEqual([{ kind: 'github_pr', number: PR }]);
        expect(await a.threadJobs(root)).toBe(before);
    });
});
