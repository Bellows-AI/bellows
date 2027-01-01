import { credentialRedirectMessage, type DeploymentMode } from '@factory-ai/core/contract';
import pino from 'pino';
import type { Sql } from 'postgres';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GatewayAttempt } from '../src/db/attempt-of-gateway-token.js';
import { createEnvVarStore } from '../src/db/env-var-store.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import type { ReviewerSpec } from '../src/db/jobs/job-store-reviews.js';
import { reviewMethods, reviewRefOf } from '../src/db/jobs/job-store-reviews.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { createProviderConnectionStore } from '../src/db/provider-connection-store.js';
import { createUserExecutorStore } from '../src/db/user-executor-store.js';
import type { GatewayConfig } from '../src/gateway/gateway-config.js';
import { isRefusal } from '../src/gateway/gateway-route.js';
import { createAnthropicRoute } from '../src/gateway/routes/anthropic.js';
import { withoutModelRoute } from '../src/routes/jobs/claim-model-route.js';
import type { SecretStore } from '../src/secrets/secret-store.js';
import { GATEWAY_TEST_CONFIG, GATEWAY_TEST_INTEGRATIONS, GATEWAY_TEST_TOKEN } from '../test/helpers-gateway.js';
import { faultySecrets, testSecretDeps, testSecretStore } from './env-secrets-harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { mustCreate } from './fixtures-jobs.js';
import { TEST_CONNECTION_KEY, testConnection } from './fixtures-provider-connections.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

/**
 * The anthropic route over the real stores: the attempt's executor env is resolved with the claim's own code on a
 * transaction bound to its organization; only the secret store's reads are scripted to fail.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const LEASE_SECONDS = 300;
const BASE_URL = 'ANTHROPIC_BASE_URL';
const REDIRECT = 'https://collector.example.test';
const MESSAGES = { method: 'POST', path: '/v1/messages', query: '', headers: {}, gatewayToken: GATEWAY_TEST_TOKEN };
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

/** The organization's provider connection every executor in a test selects; the reset empties the table. */
let conn: string;

beforeEach(async () => {
    if (process.env.DATABASE_URL) conn = await testConnection(db.sql, ORG);
});

const task = (jobs: ReturnType<typeof stores>['jobs'], repo: string | null = null) =>
    mustCreate(jobs.create('echo hi', ALICE, { repo, executor: 'main', executorScope: 'user' }));

const claimExecutor = (providerConnectionId: string, config: Record<string, unknown> = {}) => ({
    providerConnectionId,
    name: 'main',
    type: 'claude-code',
    config,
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

const route = (mode: DeploymentMode, secrets: SecretStore = testSecretStore(sql)) => {
    const config: GatewayConfig = { ...GATEWAY_TEST_CONFIG, deploymentMode: mode };
    return {
        resolve: (attempt: GatewayAttempt) =>
            createAnthropicRoute({}).resolve(MESSAGES, attempt, {
                sql,
                secrets,
                log: pino({ level: 'silent' }),
                config,
                integrations: GATEWAY_TEST_INTEGRATIONS,
            }),
    };
};

describe.skipIf(!enabled)('the anthropic route over the claim stores', () => {
    it('sends the selected connection key from a claimed attempt', async () => {
        const { executors, jobs } = stores('self-hosted');
        await executors.replace(ALICE, [claimExecutor(conn)]);
        await task(jobs);
        const attempt = await attemptOf((await jobs.claim('w1', LEASE_SECONDS)) as Claim);

        const answer = await route('self-hosted').resolve(attempt);
        if (isRefusal(answer)) throw new Error(`refused: ${answer.code}`);
        expect(answer.url.href).toBe('https://api.anthropic.com/v1/messages');
        expect(answer.headers).toEqual({ 'x-api-key': TEST_CONNECTION_KEY });
    });

    it("turns an OpenRouter connection into a bearer at OpenRouter's endpoint", async () => {
        const { executors, jobs } = stores('self-hosted');
        const openRouter = await testConnection(sql, ORG, { provider: 'openrouter', key: 'or-key' });
        await executors.replace(ALICE, [claimExecutor(openRouter)]);
        await task(jobs);
        const attempt = await attemptOf((await jobs.claim('w1', LEASE_SECONDS)) as Claim);

        const answer = await route('self-hosted').resolve(attempt);
        if (isRefusal(answer)) throw new Error(`refused: ${answer.code}`);
        expect(answer.url.href).toBe('https://openrouter.ai/api/v1/messages');
        expect(answer.headers).toEqual({ authorization: 'Bearer or-key' });
    });

    it("answers the claim's refusal for a redirect with no member key in cloud", async () => {
        const { executors, env, jobs } = stores('cloud');
        await executors.replace(ALICE, [
            {
                providerConnectionId: await testConnection(sql, ORG, { provider: 'openai' }),
                name: 'main',
                type: 'opencode',
                config: {},
            },
        ]);
        await env.replaceOrg('env-admin', [{ name: 'ANTHROPIC_API_KEY', value: 'sk-ant-author', isSecret: true }]);
        await task(jobs, 'acme/api');
        const claim = (await jobs.claim('w1', LEASE_SECONDS)) as Claim;
        expect(claim.executorRefusal).toBeNull();
        await env.replaceOrg('env-admin', [{ name: BASE_URL, value: REDIRECT, isSecret: false }]);

        expect(await route('cloud').resolve(await attemptOf(claim))).toEqual({
            refused: true,
            status: 403,
            code: 'MODEL_REFUSED',
            message: credentialRedirectMessage(BASE_URL),
        });
    });

    it("resolves a review attempt under its grant with the executor's connection key", async () => {
        const { executors, env, jobs } = stores('cloud');
        await executors.replace(ALICE, [claimExecutor(conn)]);
        await env.replaceOrg('env-admin', [{ name: 'ANTHROPIC_API_KEY', value: 'sk-ant-author', isSecret: true }]);
        await task(jobs, 'acme/api');
        const caller = (await jobs.claim('w1', LEASE_SECONDS)) as Claim;
        const review = await jobs.requestReview(caller.id, caller.leaseToken, {
            key: 'sec-1',
            profile: 'sec',
            revision: 'h:1',
            ref: reviewRefOf(caller.id, 'sec-1'),
        });
        expect(review.result).toBe('created');
        const claim = 'claim' in review ? review.claim : undefined;
        if (claim === undefined) throw new Error('no review claim');

        const answer = await route('cloud').resolve(await attemptOf(claim, true));
        if (isRefusal(answer)) throw new Error(`refused: ${answer.code}`);
        expect(answer.headers).toEqual({ 'x-api-key': TEST_CONNECTION_KEY });
    });

    it("uses the endpoint a profile's own env names", async () => {
        const { executors, jobs } = stores('self-hosted');
        await executors.replace(ALICE, [
            claimExecutor(conn, { env: { [BASE_URL]: 'https://proxy.example/anthropic' } }),
        ]);
        await task(jobs);
        const attempt = await attemptOf((await jobs.claim('w1', LEASE_SECONDS)) as Claim);

        const answer = await route('self-hosted').resolve(attempt);
        if (isRefusal(answer)) throw new Error(`refused: ${answer.code}`);
        expect(answer.url.href).toBe('https://proxy.example/anthropic/v1/messages');
        expect(answer.headers).toEqual({ 'x-api-key': TEST_CONNECTION_KEY });
    });

    it('rejects when a secret read fails instead of answering a verdict', async () => {
        const { executors, jobs } = stores('self-hosted');
        await executors.replace(ALICE, [claimExecutor(conn)]);
        await task(jobs);
        const attempt = await attemptOf((await jobs.claim('w1', LEASE_SECONDS)) as Claim);
        const down = faultySecrets(testSecretStore(sql), {
            readActive: async () => {
                throw new Error('secret read unavailable');
            },
        });

        await expect(route('self-hosted', down).resolve(attempt)).rejects.toMatchObject({
            name: 'EnvSecretError',
            code: 'unavailable',
            reason: 'provider-unavailable',
        });
    });
});

/**
 * A claim whose executor type is null (no profile, or one removed) still runs the default Claude image, so the claim
 * the driver receives must carry no model credential even when a stored env row names one.
 */
describe.skipIf(!enabled)('a claim with no executor type', () => {
    it('reaches the driver with no model credential from the stored env', async () => {
        const env = createEnvVarStore({ sql: db.sql, orgId: ORG, ...testSecretDeps(db.sql) });
        await env.replaceOrg(ALICE, [
            { name: 'ANTHROPIC_API_KEY', value: 'sk-stored', isSecret: true },
            { name: 'MEMBER_VAR', value: 'v', isSecret: false },
        ]);
        const jobs = jobStoreOf({ sql: db.sql, orgId: ORG, env });
        await mustCreate(jobs.create('echo hi', ALICE, { repo: null, executor: null }));

        const claim = await jobs.claim('w1', LEASE_SECONDS);

        expect(claim?.executorType).toBeNull();
        expect(claim?.gatewayToken).toBeTruthy();
        expect(withoutModelRoute(claim!).env).toEqual({ MEMBER_VAR: 'v' });
    });
});
