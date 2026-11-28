import {
    appliedExecutorConfig,
    type DeploymentMode,
    missingProviderKeyMessage,
    missingProviderSecretMessage,
    resolveConfigReferences,
} from '@factory-ai/core';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createEnvVarStore } from '../src/db/env-var-store.js';
import { createJobStore } from '../src/db/jobs/job-store.js';
import type { Claim, ReviewerSpec } from '../src/db/jobs/job-store-types.js';
import { reviewRefOf } from '../src/db/jobs/job-store-reviews.js';
import { createProviderConnectionStore } from '../src/db/provider-connection-store.js';
import { createUserExecutorStore } from '../src/db/user-executor-store.js';
import { testSecretStore } from './env-secrets-harness.js';
import { mustCreate, testConnection, testOrg, testUser } from './fixtures.js';
import { useTestDb } from './harness.js';

/**
 * `{env:NAME}` in any string value of an executor's config, and `{provider:NAME}`, resolve at claim from the scopes the
 * claim merged and the connection's stored key (docs/env.md). The claim's config is the shared applied configuration
 * (`appliedExecutorConfig`) with those references resolved; nothing resolved is ever persisted.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const LEASE_SECONDS = 300;
const CONNECTION_NAME = 'Anthropic';
const CONNECTION_KEY = 'sk-ant-api03-connection-key';
const FOO_VALUE = 'foo-secret-value';
const REVIEWER: ReviewerSpec = {
    name: 'sec',
    instructions: 'Look.',
    timeoutMinutes: 7,
    connections: ['UNRELATED_NAME'],
};

let sql: Sql;

function stores(orgId: string, deploymentMode: DeploymentMode = 'self-hosted') {
    const secrets = testSecretStore(sql);
    const executors = createUserExecutorStore({ sql, orgId, secrets, secretLog: () => {} });
    const env = createEnvVarStore({ sql, orgId, secrets, secretLog: () => {} });
    const jobs = createJobStore({
        sql,
        orgId,
        deploymentMode,
        env,
        executorConfig: executors,
        providerConnections: createProviderConnectionStore({ sql, orgId, secrets, secretLog: () => {} }),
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

let conn: string;

beforeEach(async () => {
    if (enabled) {
        conn = await testConnection(db.sql, ORG, { name: CONNECTION_NAME, key: CONNECTION_KEY });
    }
});

const task = (jobs: ReturnType<typeof stores>['jobs'], repo: string | null = null) =>
    mustCreate(jobs.create('echo hi', ALICE, { repo, executor: 'main', executorScope: 'user' }));

const claudeConfig = (claim: Claim | null | undefined) =>
    JSON.parse(claim?.env?.CLAUDE_CODE_CONFIG_CONTENT ?? 'null') as {
        model?: string;
        env?: Record<string, string>;
        permissions?: unknown;
    } | null;

const OWN = { model: 'claude-sonnet-5-5', permissions: { allow: ['Bash(ls)'] }, env: { FOO: '{env:FOO_SECRET}' } };

describe.skipIf(!enabled)('config references resolve at claim', () => {
    const setup = async (config: Record<string, unknown> = OWN, mode: DeploymentMode = 'self-hosted') => {
        const made = stores(ORG, mode);
        await made.executors.replace(ALICE, [
            { providerConnectionId: conn, name: 'main', type: 'claude-code', config },
        ]);
        return made;
    };

    it('resolves {env:NAME} in a Claude Code env value from the org secret', async () => {
        const { env, jobs } = await setup();
        await env.replaceOrg('env-admin', [{ name: 'FOO_SECRET', value: FOO_VALUE, isSecret: true }]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBeNull();
        expect(claudeConfig(claim)?.env?.FOO).toBe(FOO_VALUE);
        expect(claim?.env?.CLAUDE_CODE_CONFIG_CONTENT).not.toContain('{env:');
    });

    it('fails the task naming a missing secret, carrying no env', async () => {
        const { jobs } = await setup({ ...OWN, env: { FOO: '{env:MISSING}' } });
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBe(missingProviderSecretMessage(['MISSING']));
        expect(claim?.env).toBeUndefined();
    });

    it('resolves {provider:NAME} to the connection’s key', async () => {
        const { jobs } = await setup({ ...OWN, env: { CUSTOM_KEY: `{provider:${CONNECTION_NAME}}` } });
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBeNull();
        expect(claudeConfig(claim)?.env?.CUSTOM_KEY).toBe(CONNECTION_KEY);
    });

    it('fails the task naming a {provider:NAME} no connection answers', async () => {
        const { jobs } = await setup({ ...OWN, env: { CUSTOM_KEY: '{provider:Nope}' } });
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBe(missingProviderKeyMessage(['Nope']));
        expect(claim?.env).toBeUndefined();
    });

    it('a personal {provider:NAME} resolves the member’s own connection before the organization’s', async () => {
        await testConnection(db.sql, ORG, { owner: ALICE, name: 'Shared', key: 'sk-ant-personal' });
        await testConnection(db.sql, ORG, { name: 'Shared', key: 'sk-ant-org' });
        const { jobs } = await setup({ ...OWN, env: { CUSTOM_KEY: '{provider:Shared}' } });
        await task(jobs);
        expect(claudeConfig(await jobs.claim('w1', LEASE_SECONDS))?.env?.CUSTOM_KEY).toBe('sk-ant-personal');
    });

    it('an organization executor’s {provider:NAME} resolves the organization’s connection only', async () => {
        await testConnection(db.sql, ORG, { owner: ALICE, name: 'Shared', key: 'sk-ant-personal' });
        await testConnection(db.sql, ORG, { name: 'Shared', key: 'sk-ant-org' });
        const { executors, jobs } = stores(ORG);
        await executors.createOrg({
            providerConnectionId: conn,
            name: 'main',
            type: 'claude-code',
            config: { ...OWN, env: { CUSTOM_KEY: '{provider:Shared}' } },
            createdBy: ALICE,
        });
        await mustCreate(jobs.create('echo hi', ALICE, { repo: null, executor: 'main', executorScope: 'org' }));
        expect(claudeConfig(await jobs.claim('w1', LEASE_SECONDS))?.env?.CUSTOM_KEY).toBe('sk-ant-org');
    });

    it('the claim’s config is the applied configuration with its references resolved', async () => {
        const { env, jobs } = await setup();
        await env.replaceOrg('env-admin', [{ name: 'FOO_SECRET', value: FOO_VALUE, isSecret: true }]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        const expected = resolveConfigReferences(
            appliedExecutorConfig({
                type: 'claude-code',
                provider: 'anthropic',
                connectionName: CONNECTION_NAME,
                baseUrl: null,
                model: OWN.model,
                own: OWN,
            }),
            { env: { FOO_SECRET: FOO_VALUE }, providerKey: () => CONNECTION_KEY }
        );
        expect(expected.missing).toEqual([]);
        expect(claudeConfig(claim)).toEqual(expected.config);
    });

    it('never writes a resolved value to the executor row or the job row', async () => {
        const { env, jobs } = await setup();
        await env.replaceOrg('env-admin', [{ name: 'FOO_SECRET', value: FOO_VALUE, isSecret: true }]);
        const { id } = await task(jobs);
        expect((await jobs.claim('w1', LEASE_SECONDS))?.executorRefusal).toBeNull();
        const [executor] = await sql<
            { text: string }[]
        >`select config::text as text from executor_profile where org_id = ${ORG}`;
        const [job] = await sql<{ text: string }[]>`select row_to_json(job)::text as text from job where id = ${id}`;
        for (const text of [executor?.text, job?.text]) {
            expect(text).not.toContain(FOO_VALUE);
            expect(text).not.toContain(CONNECTION_KEY);
        }
        expect(executor?.text).toContain('{env:FOO_SECRET}');
    });

    it('a reviewer claim resolves only granted names; the connection’s key is the executor’s own and travels', async () => {
        const { env, jobs } = await setup(
            { ...OWN, env: { FOO: '{env:FOO_SECRET}', K: '{provider:Anthropic}' } },
            'cloud'
        );
        await env.replaceOrg('env-admin', [{ name: 'FOO_SECRET', value: FOO_VALUE, isSecret: true }]);
        await task(jobs, 'acme/api');
        const caller = (await jobs.claim('w1', LEASE_SECONDS)) as Claim;
        expect(caller.executorRefusal).toBeNull();
        const review = await jobs.requestReview(caller.id, caller.leaseToken, {
            key: 'sec-1',
            profile: 'sec',
            revision: 'h:1',
            ref: reviewRefOf(caller.id, 'sec-1'),
        });
        expect(review.result).toBe('created');
        const reviewer = 'claim' in review ? review.claim : undefined;
        expect(reviewer?.executorRefusal).toBe(missingProviderSecretMessage(['FOO_SECRET']));
        expect(reviewer?.env).toBeUndefined();
        expect(JSON.stringify(reviewer)).not.toContain(FOO_VALUE);
    });
});
