import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { ConnectionRefusedError } from '../src/db/connection-bindings.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { executionUserOf, insertJobInTx, threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { newAgent } from './fixtures-agents.js';
import { oauthConnection } from './fixtures-connections.js';
import { expireLease, mustCreate } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const LEASE_SECONDS = 300;
const STARTER = testUser('starter-agent-bot');
const OTHER = testUser('other-agent-bot');
const ADMIN = testUser('admin-agent-bot');
const db = useTestDb({ orgs: [ORG], users: [STARTER, OTHER, ADMIN], max: 8 });

let sql: Sql;
let store: JobSlices;
beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = jobStoreOf({
        sql,
        orgId: ORG,
        prs: createPrLifecycleStore({ sql, orgId: ORG }),
        env: { resolveFor: async () => ({}) },
    });
});

/** Claims until the named job comes up; anything else claimed on the way belongs to an earlier case and is failed. */
const claimOf = async (id: string): Promise<Claim> => {
    for (let i = 0; i < 50; i += 1) {
        const claim = await store.claim(`w-${randomUUID()}`, LEASE_SECONDS);
        if (!claim) break;
        if (claim.id === id) return claim;
        await store.complete(claim.id, claim.leaseToken, { status: 'failed', exitCode: 1, output: 'leftover' });
    }
    throw new Error(`job ${id} was never claimable`);
};

const finish = async (claim: Claim): Promise<void> => {
    await store.session(claim.id, claim.leaseToken, randomUUID());
    await store.complete(claim.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
};

const agentTask = async (starter: string | null) => {
    const agent = await newAgent(sql, ORG);
    const { id } = await mustCreate(
        store.create('agent work', starter, {
            repo: null,
            executor: null,
            agent: { id: agent.id, snapshot: agent.snapshot },
        })
    );
    return { id, agent };
};

const finishedAgentTask = async (starter: string | null = STARTER.id) => {
    const made = await agentTask(starter);
    await finish(await claimOf(made.id));
    return made;
};

const must = <T extends { id: string }>(ref: T | string): T => {
    if (typeof ref === 'string') throw new Error(`refused: ${ref}`);
    return ref;
};

const rowOf = async (id: string) => {
    const [row] = await sql<{ created_by: string | null; execution_user_id: string | null }[]>`
        select created_by, execution_user_id from job where id = ${id}
    `;
    return row!;
};

describe.skipIf(!enabled)('an agent task runs as its bot', () => {
    it('runs an agent task as its bot and records the invoker as the actor', async () => {
        const { id, agent } = await agentTask(STARTER.id);
        expect(await rowOf(id)).toEqual({ created_by: STARTER.id, execution_user_id: agent.botUserId });
        expect((await claimOf(id)).userId).toBe(agent.botUserId);
    });

    it('runs a task with a null actor as the bot', async () => {
        const { id, agent } = await agentTask(null);
        expect(await rowOf(id)).toEqual({ created_by: null, execution_user_id: agent.botUserId });
    });

    it('inserts and claims an agent task with createdBy null and executionUserId the bot', async () => {
        const agent = await newAgent(sql, ORG);
        const target = { repo: null, executor: null, agent: { id: agent.id, snapshot: agent.snapshot } };
        const made = await sql.begin((tx) =>
            insertJobInTx(
                tx,
                { sql, orgId: ORG },
                {
                    command: 'x',
                    createdBy: null,
                    executionUserId: agent.botUserId,
                    target,
                }
            )
        );
        const id = (made as { id: string }).id;
        expect(await rowOf(id)).toEqual({ created_by: null, execution_user_id: agent.botUserId });
        expect((await claimOf(id)).userId).toBe(agent.botUserId);
    });

    it('falls back to the caller when there is no bot or no agent', async () => {
        const agent = await newAgent(sql, ORG);
        const withoutBot = {
            repo: null,
            executor: null,
            agent: { id: agent.id, snapshot: { ...agent.snapshot, botUserId: null } },
        };
        expect(executionUserOf(OTHER.id, withoutBot)).toBe(OTHER.id);
        expect(executionUserOf(OTHER.id, { repo: null, executor: null })).toBe(OTHER.id);
        const real = { repo: null, executor: null, agent: { id: agent.id, snapshot: agent.snapshot } };
        expect(executionUserOf(OTHER.id, real)).toBe(agent.botUserId);
    });

    it('takes an explicit execution user only when it matches the agent bot', async () => {
        const agent = await newAgent(sql, ORG);
        const command = `x-${randomUUID()}`;
        const plain = { repo: null, executor: null };
        const withAgent = { repo: null, executor: null, agent: { id: agent.id, snapshot: agent.snapshot } };
        const insert = (executionUserId: string, target: typeof plain | typeof withAgent) =>
            sql.begin((tx) =>
                insertJobInTx(tx, { sql, orgId: ORG }, { command, createdBy: STARTER.id, executionUserId, target })
            );
        const first = (await insert(STARTER.id, plain)) as { id: string };
        const second = (await insert(agent.botUserId, withAgent)) as { id: string };
        expect(await rowOf(first.id)).toEqual({ created_by: STARTER.id, execution_user_id: STARTER.id });
        expect(await rowOf(second.id)).toEqual({ created_by: STARTER.id, execution_user_id: agent.botUserId });
        await expect(insert(STARTER.id, withAgent)).rejects.toThrow('execution user does not match the agent bot');
        const [count] = await sql<{ n: number }[]>`select count(*)::int as n from job where command = ${command}`;
        expect(count!.n).toBe(2);
    });
});

describe.skipIf(!enabled)('members follow up an agent thread', () => {
    it('lets a member follow up and retry an agent task, still running as the bot', async () => {
        const { id, agent } = await finishedAgentTask();
        const ref = must(await store.createFollowUp(id, 'more', OTHER.id));
        expect((await rowOf(ref.id)).created_by).toBe(OTHER.id);
        expect((await claimOf(ref.id)).userId).toBe(agent.botUserId);

        const failing = await agentTask(STARTER.id);
        const claim = await claimOf(failing.id);
        await store.complete(claim.id, claim.leaseToken, { status: 'failed', exitCode: 1, output: null });
        const retry = must(await store.createRetry(failing.id, OTHER.id));
        expect((await rowOf(retry.id)).created_by).toBe(OTHER.id);
        expect((await claimOf(retry.id)).userId).toBe(failing.agent.botUserId);
    });

    it('refuses a follow-up of a plain task by a member who is not its author', async () => {
        const { id } = await mustCreate(store.create('plain', STARTER.id, { repo: null, executor: null }));
        await finish(await claimOf(id));
        await expect(store.createFollowUp(id, 'more', OTHER.id)).resolves.toBe('forbidden');
    });

    it('refuses a connection added by a member on an agent thread', async () => {
        const conn = await oauthConnection(sql, ORG, OTHER.id);
        const { id } = await finishedAgentTask();
        await expect(store.createFollowUp(id, 'more', OTHER.id, undefined, [conn.id])).rejects.toBeInstanceOf(
            ConnectionRefusedError
        );
        const [count] = await sql<{ n: number }[]>`select count(*)::int as n from job where parent_job_id = ${id}`;
        expect(count!.n).toBe(0);
    });

    it('records no admin-action event for an admin follow-up of an agent task', async () => {
        const { id } = await finishedAgentTask();
        const ref = must(await store.createFollowUp(id, 'more', ADMIN.id, undefined, [], true));
        const [events] = await sql<{ n: number }[]>`
            select count(*)::int as n from notification_event where root_job_id = ${id} and kind = 'task.admin_action'
        `;
        expect(events!.n).toBe(0);
        const [audits] = await sql<{ n: number }[]>`
            select count(*)::int as n from audit_event where action = 'task.admin_action' and target = ${ref.id}
        `;
        expect(audits!.n).toBe(0);
    });

    it('addresses the workspace reclaim of an agent thread to its bot', async () => {
        const a = await finishedAgentTask();
        const b = await finishedAgentTask();
        await store.markDone(a.id, null);
        await store.removeThread(b.id, ADMIN.id);
        for (const task of [a, b]) {
            const rows = await sql<{ workspace_path: string | null }[]>`
                select workspace_path from task_reclaim where org_id = ${ORG} and root_job_id = ${task.id}
            `;
            expect(rows.length).toBeGreaterThan(0);
            for (const row of rows) expect(row.workspace_path).toBe(`${ORG}/${task.agent.botUserId}`);
        }
    });

    it('keeps the bot when an expired lease is taken over', async () => {
        const { id, agent } = await agentTask(STARTER.id);
        await claimOf(id);
        await expireLease(sql, id);
        const taken = await store.claim('worker-2', LEASE_SECONDS);
        expect(taken?.id).toBe(id);
        expect(taken?.userId).toBe(agent.botUserId);
    });
});

describe.skipIf(!enabled)('a disabled agent', () => {
    it('lets a disabled agent task be taken over and keeps running as the bot', async () => {
        const { id, agent } = await agentTask(STARTER.id);
        await claimOf(id);
        await agent.store.setEnabled(agent.id, false);
        await expireLease(sql, id);
        const taken = await store.claim('worker-2', LEASE_SECONDS);
        expect(taken?.id).toBe(id);
        expect(taken?.userId).toBe(agent.botUserId);
    });
});
