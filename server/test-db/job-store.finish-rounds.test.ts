import { DEFAULT_GATE_FIX_ROUNDS } from '@factory-ai/core/contract';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { insertJobInTx, threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { CreateTarget } from '../src/db/jobs/job-store-action-types.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { useTestDb } from './harness.js';
import { testOrg } from './fixtures-accounts.js';
import { testConnection } from './fixtures-provider-connections.js';
import { expireLease, mustCreate } from './fixtures-jobs.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * The round cap a run's finish pass is held to: the thread root's `gate_fix_rounds`, frozen at create for every
 * mode — the selected profile's value, the default when none resolved, 0 only when the profile says 0 — and carried
 * on every claim of the thread as `finishRounds`: a follow-up and a takeover read the root's value, never their own row's.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const WORKER = 'worker-1';
const db = useTestDb({ orgs: [ORG], max: 8 });

let sql: Sql;
let store: JobSlices;
let prs: ReturnType<typeof createPrLifecycleStore>;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    prs = createPrLifecycleStore({ sql, orgId: ORG });
    store = jobStoreOf({ sql, orgId: ORG, prs });
});

async function profile(name: string, rounds: number): Promise<void> {
    await sql`
        insert into executor_profile (org_id, user_id, name, type, config, gate_fix_rounds, position, provider_connection_id)
        values (${ORG}, null, ${name}, 'claude-code', '{}'::jsonb, ${rounds}, 0, ${await testConnection(sql, ORG)})`;
}

async function create(target: Partial<CreateTarget> = {}): Promise<string> {
    return (await mustCreate(store.create('do the thing', null, { repo: null, executor: null, ...target }))).id;
}

async function claim(): Promise<Claim> {
    const claimed = await store.claim(WORKER, 60);
    expect(claimed).not.toBeNull();
    return claimed!;
}

async function succeed(c: Claim, extra: object = {}): Promise<void> {
    await store.complete(c.id, c.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done', ...extra });
}

describe.skipIf(!enabled)('the finish round cap on the claim', () => {
    it('carries the default on an objective root that resolved no profile', async () => {
        await create();
        expect((await claim()).finishRounds).toBe(DEFAULT_GATE_FIX_ROUNDS);
    });

    it('carries the selected profile’s value, and 0 only when the profile says 0', async () => {
        await profile('five', 5);
        await profile('off', 0);
        await create({ executor: 'five', executorScope: 'org' });
        expect((await claim()).finishRounds).toBe(5);
        await create({ executor: 'off', executorScope: 'org' });
        expect((await claim()).finishRounds).toBe(0);
    });

    it('carries the default when the named profile does not resolve, never 0', async () => {
        await create({ executor: 'gone', executorScope: 'org' });
        expect((await claim()).finishRounds).toBe(DEFAULT_GATE_FIX_ROUNDS);
    });

    it('carries the root’s value on a follow-up and a takeover, whatever a later profile edit says', async () => {
        await profile('four', 4);
        const root = await create({ executor: 'four', executorScope: 'org' });
        await sql`update executor_profile set gate_fix_rounds = 1 where org_id = ${ORG} and name = 'four'`;
        await succeed(await claim());
        const follow = await store.createFollowUp(root, 'and the next step', null);
        if (typeof follow === 'string') throw new Error(follow);
        const first = await claim();
        expect(first.id).toBe(follow.id);
        expect(first.finishRounds).toBe(4);
        await expireLease(sql, first.id);
        const takeover = await claim();
        expect(takeover.id).toBe(first.id);
        expect(takeover.claimSeq).toBeGreaterThan(first.claimSeq);
        expect(takeover.finishRounds).toBe(4);
    });

    it('freezes the cap on a root inserted inside a caller transaction', async () => {
        await sql.begin((tx) =>
            insertJobInTx(
                tx,
                { sql, orgId: ORG },
                { command: 'in-tx task', createdBy: null, target: { repo: null, executor: null } }
            )
        );
        expect((await claim()).finishRounds).toBe(DEFAULT_GATE_FIX_ROUNDS);
    });
});
