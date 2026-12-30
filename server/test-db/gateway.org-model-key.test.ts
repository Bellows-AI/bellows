import { type DeploymentMode, noExecutorMessage } from '@factory-ai/core/contract';
import pino from 'pino';
import type { Sql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import type { GatewayAttempt } from '../src/db/attempt-of-gateway-token.js';
import { createEnvVarStore } from '../src/db/env-var-store.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import type { ReviewerSpec } from '../src/db/jobs/job-store-reviews.js';
import { reviewMethods } from '../src/db/jobs/job-store-reviews.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { createProviderConnectionStore } from '../src/db/provider-connection-store.js';
import { createUserExecutorStore } from '../src/db/user-executor-store.js';
import { isRefusal } from '../src/gateway/gateway-route.js';
import { anthropicRoute } from '../src/gateway/routes/anthropic.js';
import { GATEWAY_TEST_CONFIG, GATEWAY_TEST_INTEGRATIONS, GATEWAY_TEST_TOKEN } from '../test/helpers-gateway.js';
import { testSecretStore } from './env-secrets-harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { mustCreate } from './fixtures-jobs.js';
import { testConnection } from './fixtures-provider-connections.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

/** Which key the anthropic route sends for a task: the member's, the organization's, never the platform's in cloud. */
const enabled = Boolean(process.env.DATABASE_URL);
const LEASE_SECONDS = 300;
const REVIEWER: ReviewerSpec = { name: 'sec', instructions: 'Look.', timeoutMinutes: 7, connections: [] };

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, reviewMethods, titleMethods);

let sql: Sql;

function stores(deploymentMode: DeploymentMode) {
    const secrets = testSecretStore(sql);
    const executors = createUserExecutorStore({ sql, orgId: ORG, secrets, secretLog: () => {} });
    const env = createEnvVarStore({ sql, orgId: ORG, secrets, secretLog: () => {} });
    const jobs = jobStoreOf({
        sql,
        orgId: ORG,
        deploymentMode,
        env,
        executorConfig: executors,
        providerConnections: createProviderConnectionStore({ sql, orgId: ORG, secrets, secretLog: () => {} }),
        githubApp: true,
        plan: {
            readFor: async () => ({ config: null, error: null, services: [], revision: null, reviewers: [REVIEWER] }),
        },
    });
    return { executors, env, jobs };
}

const ORG = testOrg();
const ALICE_USER = testUser('alice');
const ALICE = ALICE_USER.id;
const db = useTestDb({ orgs: [ORG], users: [ALICE_USER] });

beforeAll(() => {
    if (enabled) sql = db.sql;
});

/** The attempt the gateway would resolve for a claimed row. */
async function attemptOf(claim: Claim, review = false): Promise<GatewayAttempt> {
    const [row] = await sql<
        { root_job_id: string; claim_seq: string; execution_user_id: string | null; repo: string | null }[]
    >`
        select root_job_id, claim_seq, execution_user_id, repo from job where org_id = ${ORG} and id = ${claim.id}
    `;
    if (row === undefined) throw new Error('no claimed row');
    return {
        ok: true,
        orgId: ORG,
        jobId: claim.id,
        rootJobId: row.root_job_id,
        repo: row.repo,
        rootRepo: row.repo,
        executionUserId: row.execution_user_id,
        claimSeq: Number(row.claim_seq),
        review,
        isReplay: false,
        readOnlyRun: false,
        delegation: true,
        agent: false,
        subtask: false,
    };
}

const CLOUD_CONFIG = {
    ...GATEWAY_TEST_CONFIG,
    deploymentMode: 'cloud' as const,
    platformCredentials: { ANTHROPIC_API_KEY: 'sk-platform' },
};
const REQUEST = { method: 'POST', path: '/v1/messages', query: '', headers: {}, gatewayToken: GATEWAY_TEST_TOKEN };

const resolveFor = (attempt: GatewayAttempt) =>
    anthropicRoute.resolve(REQUEST, attempt, {
        sql,
        secrets: testSecretStore(sql),
        log: pino({ level: 'silent' }),
        config: CLOUD_CONFIG,
        integrations: GATEWAY_TEST_INTEGRATIONS,
    });

/** The upstream a request resolves to; a refusal fails the test. */
async function upstreamFor(attempt: GatewayAttempt) {
    const answer = await resolveFor(attempt);
    if (isRefusal(answer)) throw new Error(`refused: ${answer.code}`);
    return answer;
}

/** An organization executor `shared` on a fresh organization connection holding `sk-org`, and a claimed task on it. */
async function orgExecutorTask() {
    const { executors, jobs } = stores('cloud');
    const orgConnection = await testConnection(sql, ORG, { key: 'sk-org' });
    await executors.createOrg({
        name: 'shared',
        type: 'claude-code',
        config: {},
        createdBy: ALICE,
        providerConnectionId: orgConnection,
    });
    await mustCreate(jobs.create('echo hi', ALICE, { repo: null, executor: 'shared', executorScope: 'org' }));
    const claim = await jobs.claim('w1', LEASE_SECONDS);
    return { orgConnection, attempt: await attemptOf(claim as Claim) };
}

/** A personal executor `name` on `providerConnectionId`, and a claimed task selecting it. */
async function personalExecutorTask(name: string, providerConnectionId: string) {
    const { executors, jobs } = stores('cloud');
    await executors.replace(ALICE, [{ providerConnectionId, name, type: 'claude-code', config: {} }]);
    await mustCreate(jobs.create('echo hi', ALICE, { repo: null, executor: name, executorScope: 'user' }));
    return attemptOf((await jobs.claim('w1', LEASE_SECONDS)) as Claim);
}

describe.skipIf(!enabled)('the model key the anthropic route resolves for a task', () => {
    it('sends the organization connection key for an organization executor', async () => {
        const { attempt } = await orgExecutorTask();

        const answer = await upstreamFor(attempt);
        expect(answer.url.href).toBe('https://api.anthropic.com/v1/messages');
        expect(answer.headers).toEqual({ 'x-api-key': 'sk-org' });
        expect(JSON.stringify(answer)).not.toContain('sk-platform');
    });

    it("sends the member key when the member's executor selects the member connection", async () => {
        await testConnection(sql, ORG, { key: 'sk-org' });
        const member = await testConnection(sql, ORG, { owner: ALICE, key: 'sk-member' });

        const answer = await upstreamFor(await personalExecutorTask('mine', member));
        expect(answer.headers).toEqual({ 'x-api-key': 'sk-member' });
    });

    it('sends the organization key when a personal executor selects the organization connection', async () => {
        const org = await testConnection(sql, ORG, { key: 'sk-org' });
        await testConnection(sql, ORG, { owner: ALICE, key: 'sk-member' });

        const answer = await upstreamFor(await personalExecutorTask('borrowed', org));
        expect(answer.headers).toEqual({ 'x-api-key': 'sk-org' });
    });

    it('applies a replaced organization key to the next request of a running task', async () => {
        const { orgConnection, attempt } = await orgExecutorTask();
        expect((await upstreamFor(attempt)).headers).toEqual({ 'x-api-key': 'sk-org' });

        await createProviderConnectionStore({
            sql,
            orgId: ORG,
            secrets: testSecretStore(sql),
            secretLog: () => {},
        }).update(null, orgConnection, { key: 'sk-org-2' });

        expect((await upstreamFor(attempt)).headers).toEqual({ 'x-api-key': 'sk-org-2' });
    });

    it('refuses a task whose organization has no executor and no key, never using the platform credential', async () => {
        const { jobs } = stores('cloud');
        await mustCreate(jobs.create('echo hi', ALICE, { repo: null, executor: null }));
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBe(noExecutorMessage);

        const answer = await resolveFor(await attemptOf(claim as Claim));
        expect(answer).toEqual({ refused: true, status: 403, code: 'MODEL_REFUSED', message: noExecutorMessage });
        expect(JSON.stringify(answer)).not.toContain('sk-platform');
    });
});
