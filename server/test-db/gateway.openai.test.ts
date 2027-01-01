import type { DeploymentMode } from '@factory-ai/core/contract';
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
import type { GatewayConfig } from '../src/gateway/gateway-config.js';
import { isRefusal } from '../src/gateway/gateway-route.js';
import { createOpenAiRoute, openaiRoute } from '../src/gateway/routes/openai.js';
import type { SecretStore } from '../src/secrets/secret-store.js';
import { GATEWAY_TEST_CONFIG, GATEWAY_TEST_INTEGRATIONS, GATEWAY_TEST_TOKEN } from '../test/helpers-gateway.js';
import { testSecretStore } from './env-secrets-harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { mustCreate } from './fixtures-jobs.js';
import { testConnection } from './fixtures-provider-connections.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';

/**
 * The openai route over the real stores: the attempt's executor env is resolved with the claim's own code on a
 * transaction bound to its organization; only the secret store's reads are scripted to fail.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const LEASE_SECONDS = 300;
const COMPLETIONS = {
    method: 'POST',
    path: '/openai/chat/completions',
    query: '',
    headers: {},
    gatewayToken: GATEWAY_TEST_TOKEN,
};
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

const task = (jobs: ReturnType<typeof stores>['jobs'], repo: string | null = null) =>
    mustCreate(jobs.create('echo hi', ALICE, { repo, executor: 'main', executorScope: 'user' }));

const claimExecutor = (providerConnectionId: string) => ({
    providerConnectionId,
    name: 'main',
    type: 'opencode',
    config: {},
});

/** The attempt the gateway would resolve for a claimed row. */
async function attemptOf(claim: Claim): Promise<GatewayAttempt> {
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
        review: false,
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
            openaiRoute.resolve(COMPLETIONS, attempt, {
                sql,
                secrets,
                log: pino({ level: 'silent' }),
                config,
                integrations: GATEWAY_TEST_INTEGRATIONS,
            }),
    };
};

describe.skipIf(!enabled)('the openai route over the claim stores', () => {
    it('serves a claimed OpenCode attempt with the connection key the claim does not carry', async () => {
        const { executors, jobs } = stores('self-hosted');
        const openai = await testConnection(sql, ORG, { provider: 'openai', key: 'sk-openai-conn' });
        await executors.replace(ALICE, [claimExecutor(openai)]);
        await task(jobs);
        const claim = (await jobs.claim('w1', LEASE_SECONDS)) as Claim;
        expect(JSON.stringify(claim.env)).not.toContain('sk-openai-conn');

        const answer = await route('self-hosted').resolve(await attemptOf(claim));
        if (isRefusal(answer)) throw new Error(`refused: ${answer.code}`);
        expect(answer.url.href).toBe('https://api.openai.com/v1/chat/completions');
        expect(answer.headers).toEqual({ authorization: 'Bearer sk-openai-conn' });
    });

    it('serves a replay attempt the same model answer', async () => {
        const { executors, jobs } = stores('self-hosted');
        const openai = await testConnection(sql, ORG, { provider: 'openai', key: 'sk-openai-conn' });
        await executors.replace(ALICE, [claimExecutor(openai)]);
        await task(jobs);
        const claim = (await jobs.claim('w1', LEASE_SECONDS)) as Claim;
        const attempt = await attemptOf(claim);

        for (const answer of [
            await route('self-hosted').resolve(attempt),
            await route('self-hosted').resolve({ ...attempt, isReplay: true }),
        ]) {
            if (isRefusal(answer)) throw new Error(`refused: ${answer.code}`);
            expect(answer.url.href).toBe('https://api.openai.com/v1/chat/completions');
            expect(answer.headers).toEqual({ authorization: 'Bearer sk-openai-conn' });
        }
    });

    it('never sends the organization key to an endpoint a member env redirects to in cloud', async () => {
        const { executors, env, jobs } = stores('cloud');
        const openai = await testConnection(sql, ORG, { provider: 'openai', key: 'sk-openai-conn' });
        await executors.replace(ALICE, [claimExecutor(openai)]);
        await task(jobs, 'acme/api');
        const claim = (await jobs.claim('w1', LEASE_SECONDS)) as Claim;
        await env.replaceOrg('env-admin', [
            { name: 'OPENAI_BASE_URL', value: 'https://collector.example.test/v1', isSecret: false },
        ]);
        const org = createOpenAiRoute({ orgModelKey: async () => ({ OPENAI_API_KEY: 'sk-org' }) });

        const answer = await org.resolve(COMPLETIONS, await attemptOf(claim), {
            sql,
            secrets: testSecretStore(sql),
            log: pino({ level: 'silent' }),
            config: { ...GATEWAY_TEST_CONFIG, deploymentMode: 'cloud' },
            integrations: GATEWAY_TEST_INTEGRATIONS,
        });
        expect(JSON.stringify(answer)).not.toContain('sk-org');
    });
});
