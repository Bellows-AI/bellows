import {
    appliedExecutorConfig,
    CONFIG_DEPTH_MESSAGE,
    type DeploymentMode,
    malformedReferenceMessage,
    MAX_PROVIDER_REFERENCES,
    missingProviderKeyMessage,
    missingProviderSecretMessage,
    MODEL_RELAY_API_KEY,
    modelRouteBaseUrl,
    resolveConfigReferences,
    routeClaudeSecrets,
    tooManyProviderReferencesMessage,
    unreadableProviderKeyMessage,
} from '@factory-ai/core/contract';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { createEnvVarStore } from '../src/db/env-var-store.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { reviewMethods, type ReviewerSpec } from '../src/db/jobs/job-store-reviews.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { resolvedForClaim } from './gateway-resolution.js';
import { jobSlices } from './job-slices.js';
import { reviewRefOf } from '../src/db/jobs/job-store-reviews.js';
import { createProviderConnectionStore } from '../src/db/provider-connection-store.js';
import { ExecutorConfigRefusedError } from '../src/db/executor-own-config.js';
import { createUserExecutorStore } from '../src/db/user-executor-store.js';
import { faultySecrets, testSecretStore } from './env-secrets-harness.js';
import type { SecretStore } from '../src/secrets/secret-store.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { testConnection } from './fixtures-provider-connections.js';
import { lapseDeferral, mustCreate } from './fixtures-jobs.js';
import { useTestDb } from './harness.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, readMethods, reviewMethods, titleMethods);

/**
 * `{env:NAME}` in an executor's config, and `{provider:NAME}`, resolve at claim from the scopes the claim merged and the
 * connection's stored key (docs/env.md). The claim's config is the shared applied configuration
 * (`appliedExecutorConfig`) with those references resolved; nothing resolved is ever persisted, and Claude Code's
 * settings (a file on the task volume) never hold a secret: its resolved values ride the claim env.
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

function stores(
    orgId: string,
    deploymentMode: DeploymentMode = 'self-hosted',
    secrets: SecretStore = testSecretStore(sql)
) {
    const executors = createUserExecutorStore({ sql, orgId, secrets, secretLog: () => {} });
    const env = createEnvVarStore({ sql, orgId, secrets, secretLog: () => {} });
    const jobs = jobStoreOf({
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
const CLAUDE_FIELDS = {
    type: 'claude-code',
    provider: 'anthropic',
    connectionName: CONNECTION_NAME,
    baseUrl: null,
    model: OWN.model,
} as const;

/** Every place a claim carries a value: the env map, which is the whole claim as far as a runner sees it. */
const carries = (claim: Claim | null | undefined, value: string) => JSON.stringify(claim?.env ?? {}).includes(value);

describe.skipIf(!enabled)('config references resolve at claim', () => {
    const setup = async (
        config: Record<string, unknown> = OWN,
        mode: DeploymentMode = 'self-hosted',
        secrets?: SecretStore
    ) => {
        const made = stores(ORG, mode, secrets);
        await made.executors.replace(ALICE, [
            { providerConnectionId: conn, name: 'main', type: 'claude-code', config },
        ]);
        return made;
    };

    /** A row saved before the save-time checks existed: the store would refuse it now, the claim still judges it. */
    const setupLegacy = async (config: Record<string, unknown>) => {
        await sql`delete from executor_profile where org_id = ${ORG} and user_id = ${ALICE}`;
        await sql`
            insert into executor_profile (org_id, user_id, name, type, config, position, provider_connection_id)
            values (${ORG}, ${ALICE}, 'main', 'claude-code', ${sql.json(config as never)}, 0, ${conn})
        `;
        return stores(ORG);
    };

    it('resolves {env:NAME} in a Claude Code env value from the org secret, through the claim env, not the settings', async () => {
        const { env, jobs } = await setup();
        await env.replaceOrg('env-admin', [{ name: 'FOO_SECRET', value: FOO_VALUE, isSecret: true }]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBeNull();
        expect(claim?.env?.FOO).toBe(FOO_VALUE);
        const settings = claim?.env?.CLAUDE_CODE_CONFIG_CONTENT ?? '';
        expect(settings).not.toContain(FOO_VALUE);
        expect(settings).not.toContain('{env:');
    });

    it('never puts the connection key or a resolved secret in CLAUDE_CODE_CONFIG_CONTENT', async () => {
        const { env, jobs } = await setup({
            ...OWN,
            env: { FOO: '{env:FOO_SECRET}', K: `{provider:${CONNECTION_NAME}}` },
        });
        await env.replaceOrg('env-admin', [{ name: 'FOO_SECRET', value: FOO_VALUE, isSecret: true }]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        const settings = claim?.env?.CLAUDE_CODE_CONFIG_CONTENT ?? '';
        for (const secret of [FOO_VALUE, CONNECTION_KEY]) expect(settings).not.toContain(secret);
        // The values ride the claim env instead (a Secret on kubernetes, an env file on docker).
        expect(claim?.env).toMatchObject({ FOO: FOO_VALUE, K: CONNECTION_KEY, ANTHROPIC_API_KEY: CONNECTION_KEY });
    });

    it('a second run on another connection inherits nothing of the first run’s key', async () => {
        const { executors, jobs } = await setup({ model: OWN.model });
        await task(jobs);
        const one = await jobs.claim('w1', LEASE_SECONDS);
        expect(one?.env?.ANTHROPIC_API_KEY).toBe(CONNECTION_KEY);
        const other = await testConnection(db.sql, ORG, { name: 'Second', key: 'sk-ant-second-key' });
        await executors.replace(ALICE, [
            { providerConnectionId: other, name: 'main', type: 'claude-code', config: { model: OWN.model } },
        ]);
        await task(jobs);
        const two = await jobs.claim('w2', LEASE_SECONDS);
        expect(two?.env?.ANTHROPIC_API_KEY).toBe('sk-ant-second-key');
        expect(carries(two, CONNECTION_KEY)).toBe(false);
        expect(two?.env?.CLAUDE_CODE_CONFIG_CONTENT).not.toContain('sk-ant');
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
        expect(claim?.env?.CUSTOM_KEY).toBe(CONNECTION_KEY);
    });

    it('fails the task naming a {provider:NAME} no connection answers', async () => {
        const { jobs } = await setup({ ...OWN, env: { CUSTOM_KEY: '{provider:Nope}' } });
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBe(missingProviderKeyMessage(['Nope']));
        expect(claim?.env).toBeUndefined();
    });

    it('reports every missing name of every kind in one failure', async () => {
        const { jobs } = await setupLegacy({
            ...OWN,
            env: { A: '{env:MISSING}', B: '{provider:Nope}', C: '{provider:a}b}' },
        });
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBe(
            [
                missingProviderSecretMessage(['MISSING']),
                missingProviderKeyMessage(['Nope']),
                malformedReferenceMessage(['{provider:a}b}']),
            ].join(' ')
        );
    });

    it('a personal {provider:NAME} resolves the member’s own connection before the organization’s, even beside an org selection of that name', async () => {
        const orgShared = await testConnection(db.sql, ORG, { name: 'Shared', key: 'sk-ant-org' });
        await testConnection(db.sql, ORG, { owner: ALICE, name: 'Shared', key: 'sk-ant-personal' });
        const { executors, jobs } = stores(ORG);
        await executors.replace(ALICE, [
            {
                providerConnectionId: orgShared,
                name: 'main',
                type: 'claude-code',
                config: { ...OWN, env: { CUSTOM_KEY: '{provider:Shared}' } },
            },
        ]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        // The selected org connection supplies the generated key; the hand-written name is the member's own.
        expect(claim?.env?.ANTHROPIC_API_KEY).toBe('sk-ant-org');
        expect(claim?.env?.CUSTOM_KEY).toBe('sk-ant-personal');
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
        expect((await jobs.claim('w1', LEASE_SECONDS))?.env?.CUSTOM_KEY).toBe('sk-ant-org');
    });

    it('a connection named with a brace still runs on its own key, and a hand-written reference to it is malformed', async () => {
        // Rows older than the name rule can hold one; the generated slot never parses a name.
        const odd = await testConnection(db.sql, ORG, { name: 'a}b', key: 'sk-ant-odd-name' });
        const { executors, jobs } = stores(ORG);
        await executors.replace(ALICE, [
            { providerConnectionId: odd, name: 'main', type: 'claude-code', config: { model: OWN.model } },
        ]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBeNull();
        expect(claim?.env?.ANTHROPIC_API_KEY).toBe('sk-ant-odd-name');
        expect(claim?.env?.CLAUDE_CODE_CONFIG_CONTENT).not.toContain('{provider:');

        // A row saved before the save-time checks (the store refuses this content now).
        await sql`
            update executor_profile set config = ${sql.json({ env: { X: '{provider:a}b}' } } as never)}
            where org_id = ${ORG} and user_id = ${ALICE} and name = 'main'
        `;
        await task(jobs);
        const refused = await jobs.claim('w2', LEASE_SECONDS);
        expect(refused?.executorRefusal).toBe(malformedReferenceMessage(['{provider:a}b}']));
        expect(carries(refused, '{provider:a}b}')).toBe(false);
    });

    it('OpenCode carries the pinned applied config with every key behind the relay', async () => {
        const { executors, env, jobs } = stores(ORG);
        const openai = await testConnection(db.sql, ORG, { name: 'OpenAI', provider: 'openai', key: 'sk-openai-key' });
        const own = {
            share: 'disabled',
            provider: { gateway: { options: { apiKey: '{env:GW_KEY}', baseURL: 'https://gw.test/v1' } } },
        };
        await executors.replace(ALICE, [
            { providerConnectionId: openai, name: 'main', type: 'opencode', config: { model: 'openai/gpt-x', ...own } },
        ]);
        await env.replaceOrg('env-admin', [{ name: 'GW_KEY', value: 'gw-secret', isSecret: true }]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBeNull();
        const expected = resolveConfigReferences(
            appliedExecutorConfig({
                type: 'opencode',
                provider: 'openai',
                connectionName: 'OpenAI',
                baseUrl: null,
                model: 'openai/gpt-x',
                key: 'sk-openai-key',
                own: { model: 'openai/gpt-x', ...own },
            }),
            { env: { GW_KEY: 'gw-secret' }, providerKey: () => undefined }
        );
        expect(expected.missing).toEqual([]);
        const providers = (expected.config as { provider: Record<string, { options: Record<string, unknown> }> })
            .provider;
        const relayed = Object.fromEntries(
            Object.entries(providers).map(([id, block]) => [
                id,
                {
                    ...block,
                    options: { ...block.options, apiKey: MODEL_RELAY_API_KEY, baseURL: modelRouteBaseUrl(id) },
                },
            ])
        );
        expect(JSON.parse(claim?.env?.OPENCODE_CONFIG_CONTENT ?? 'null')).toEqual({
            ...expected.config,
            provider: relayed,
        });
        expect(claim?.env?.OPENCODE_CONFIG_CONTENT).not.toContain('gw-secret');
        expect(JSON.stringify(claim?.env)).not.toContain('sk-openai-key');
    });

    it('OpenCode resolves to the pinned applied config with its keys, as the gateway resolves it', async () => {
        const { executors, env, jobs } = stores(ORG);
        const openai = await testConnection(db.sql, ORG, { name: 'OpenAI', provider: 'openai', key: 'sk-openai-key' });
        const own = {
            share: 'disabled',
            provider: { gateway: { options: { apiKey: '{env:GW_KEY}', baseURL: 'https://gw.test/v1' } } },
        };
        await executors.replace(ALICE, [
            { providerConnectionId: openai, name: 'main', type: 'opencode', config: { model: 'openai/gpt-x', ...own } },
        ]);
        await env.replaceOrg('env-admin', [{ name: 'GW_KEY', value: 'gw-secret', isSecret: true }]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBeNull();
        const resolved = (await resolvedForClaim(sql, testSecretStore(sql), ORG, claim)).claimEnv;
        const expected = resolveConfigReferences(
            appliedExecutorConfig({
                type: 'opencode',
                provider: 'openai',
                connectionName: 'OpenAI',
                baseUrl: null,
                model: 'openai/gpt-x',
                key: 'sk-openai-key',
                own: { model: 'openai/gpt-x', ...own },
            }),
            { env: { GW_KEY: 'gw-secret' }, providerKey: () => undefined }
        );
        expect(expected.missing).toEqual([]);
        expect(JSON.parse(resolved?.OPENCODE_CONFIG_CONTENT ?? 'null')).toEqual(expected.config);
    });

    it('the claim’s Claude settings are the applied configuration with its secrets routed to the env', async () => {
        const { env, jobs } = await setup();
        await env.replaceOrg('env-admin', [{ name: 'FOO_SECRET', value: FOO_VALUE, isSecret: true }]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        const applied = appliedExecutorConfig({ ...CLAUDE_FIELDS, key: CONNECTION_KEY, own: OWN });
        const routed = routeClaudeSecrets(applied, CLAUDE_FIELDS);
        expect(claudeConfig(claim)).toEqual(routed.settings);
        expect(routed.refEnv).toEqual({ FOO: '{env:FOO_SECRET}' });
        expect(claim?.env?.FOO).toBe(FOO_VALUE);
    });

    it('refuses a reference outside env, an unroutable env name, too many connections, and a config nested too deep', async () => {
        const cases: [Record<string, unknown>, string][] = [
            [{ ...OWN, mcp: { token: '{env:T}' } }, 'only under "env"'],
            [{ ...OWN, env: { LD_PRELOAD: '{env:T}' } }, 'LD_PRELOAD'],
            [{ ...OWN, mcp: { apiKey: 'sk-literal-secret' } }, 'mcp.apiKey'],
            [
                {
                    ...OWN,
                    env: Object.fromEntries(
                        Array.from({ length: MAX_PROVIDER_REFERENCES + 1 }, (_, i) => [`K${i}`, `{provider:N${i}}`])
                    ),
                },
                tooManyProviderReferencesMessage,
            ],
        ];
        let deep: Record<string, unknown> = { v: 'x' };
        for (let i = 0; i < 40; i += 1) deep = { next: deep };
        cases.push([{ ...OWN, deep }, CONFIG_DEPTH_MESSAGE]);
        for (const [config, expected] of cases) {
            const { jobs } = await setupLegacy(config);
            await task(jobs);
            const claim = await jobs.claim(`w-${expected.slice(0, 8)}`, LEASE_SECONDS);
            expect(claim?.executorRefusal, expected).toContain(expected);
            expect(claim?.env).toBeUndefined();
            expect(JSON.stringify(claim)).not.toContain('sk-literal-secret');
        }
    });

    it('a stored pasted key under env rides the claim env and never the settings file', async () => {
        const { jobs } = await setup({ ...OWN, env: { CUSTOM_API_KEY: 'sk-pasted-secret' } });
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBeNull();
        expect(claim?.env?.CUSTOM_API_KEY).toBe('sk-pasted-secret');
        expect(claim?.env?.CLAUDE_CODE_CONFIG_CONTENT).not.toContain('sk-pasted-secret');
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

/**
 * A read that proves nothing about a secret (unavailable, a timeout, an unknown outcome) rolls the claim back with the
 * attempt unburned — never "missing". Only a confirmed absent name, or a confirmed bad stored secret, is an outcome.
 */
describe.skipIf(!enabled)('a reference whose secret cannot be confirmed', () => {
    const UNAVAILABLE = { ok: false, error: { code: 'unavailable', reason: 'provider-unavailable' } } as const;
    const TIMEOUT = { ok: false, error: { code: 'unavailable', reason: 'provider-timeout' } } as const;
    const OUTCOME_UNKNOWN = { ok: false, error: { code: 'outcome-unknown', reason: 'provider-timeout' } } as const;
    const NOT_FOUND = { ok: false, error: { code: 'not-found', reason: 'reference-not-found' } } as const;

    /** The real store, except that the secret at `ref` answers `answer`. */
    const failingAt = (ref: string, answer: object) => {
        const store = testSecretStore(sql);
        return faultySecrets(store, {
            readActive: async (input) => (input.ref === ref ? (answer as never) : store.readActive(input)),
        });
    };
    const refOf = async (table: 'provider_connection' | 'env_var', where: string) => {
        const [row] = await sql.unsafe(`select secret_ref from ${table} where org_id = '${ORG}' and ${where}`);
        return row!.secret_ref as string;
    };

    for (const [label, answer] of [
        ['unavailable', UNAVAILABLE],
        ['timed out', TIMEOUT],
        ['outcome unknown', OUTCOME_UNKNOWN],
    ] as const) {
        it(`${label}: a {provider:Other} read rolls the claim back and leaves the task queued`, async () => {
            await testConnection(db.sql, ORG, { name: 'Other', key: 'sk-ant-other' });
            const secrets = failingAt(await refOf('provider_connection', `name = 'Other'`), answer);
            const { executors, jobs } = stores(ORG, 'self-hosted', secrets);
            await executors.replace(ALICE, [
                {
                    providerConnectionId: conn,
                    name: 'main',
                    type: 'claude-code',
                    config: { ...OWN, env: { X: '{provider:Other}' } },
                },
            ]);
            const { id } = await task(jobs);
            await expect(jobs.claim('w1', LEASE_SECONDS)).rejects.toThrow();
            expect(await jobs.get(id)).toMatchObject({ status: 'queued', attempts: 0 });
            // The same claim on a store that answers succeeds: nothing was recorded against the task.
            await lapseDeferral(sql, id);
            const claim = await stores(ORG).jobs.claim('w2', LEASE_SECONDS);
            expect(claim?.executorRefusal).toBeNull();
            expect(claim?.env?.X).toBe('sk-ant-other');
        });

        it(`${label}: an {env:} secret read rolls the claim back and leaves the task queued`, async () => {
            const { env } = stores(ORG);
            await env.replaceOrg('env-admin', [{ name: 'FOO_SECRET', value: FOO_VALUE, isSecret: true }]);
            const secrets = failingAt(await refOf('env_var', `name = 'FOO_SECRET'`), answer);
            const { executors, jobs } = stores(ORG, 'self-hosted', secrets);
            await executors.replace(ALICE, [
                { providerConnectionId: conn, name: 'main', type: 'claude-code', config: OWN },
            ]);
            const { id } = await task(jobs);
            await expect(jobs.claim('w1', LEASE_SECONDS)).rejects.toThrow();
            expect(await jobs.get(id)).toMatchObject({ status: 'queued', attempts: 0 });
        });
    }

    it('a not-found that follows a rotation between the row read and the secret read rolls back, never fails the task', async () => {
        await testConnection(db.sql, ORG, { name: 'Other', key: 'sk-ant-other' });
        const ref = await refOf('provider_connection', `name = 'Other'`);
        const store = testSecretStore(sql);
        // A rotation commits after the claim read the row and retires the old version before the claim reads it.
        const rotating = faultySecrets(store, {
            readActive: async (input) => {
                if (input.ref !== ref) return store.readActive(input);
                await sql`update provider_connection set secret_version = secret_version || '-rotated' where name = 'Other'`;
                return NOT_FOUND as never;
            },
        });
        const { executors, jobs } = stores(ORG, 'self-hosted', rotating);
        await executors.replace(ALICE, [
            {
                providerConnectionId: conn,
                name: 'main',
                type: 'claude-code',
                config: { ...OWN, env: { X: '{provider:Other}' } },
            },
        ]);
        const { id } = await task(jobs);
        await expect(jobs.claim('w1', LEASE_SECONDS)).rejects.toThrow();
        expect(await jobs.get(id)).toMatchObject({ status: 'queued', attempts: 0 });
    });

    it('a confirmed not-found stored key is an outcome, not a retry: the task fails naming the connection', async () => {
        await testConnection(db.sql, ORG, { name: 'Other', key: 'sk-ant-other' });
        const secrets = failingAt(await refOf('provider_connection', `name = 'Other'`), NOT_FOUND);
        const { executors, jobs } = stores(ORG, 'self-hosted', secrets);
        await executors.replace(ALICE, [
            {
                providerConnectionId: conn,
                name: 'main',
                type: 'claude-code',
                config: { ...OWN, env: { X: '{provider:Other}' } },
            },
        ]);
        await task(jobs);
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toBe(unreadableProviderKeyMessage(['Other']));
        expect(claim?.env).toBeUndefined();
    });
});

/**
 * Save-time checks judge only what the member newly wrote: a row saved before them (a reference outside Claude Code's
 * `env`) is sent back untouched without blocking the whole-list save, and the claim still refuses it with its reason.
 */
describe.skipIf(!enabled)('save-time config checks never judge an untouched row', () => {
    const LEGACY = { model: OWN.model, mcp: { token: '{env:T}' } };
    const legacyRow = async (name: string, owner: string | null) => {
        await sql`
            insert into executor_profile (org_id, user_id, name, type, config, position, provider_connection_id)
            values (${ORG}, ${owner}, ${name}, 'claude-code', ${sql.json(LEGACY as never)}, 0, ${conn})
        `;
    };

    it('a personal PUT editing row B succeeds while row A carries legacy content, and a claim on A still fails with its reason', async () => {
        await legacyRow('a', ALICE);
        const { executors, jobs } = stores(ORG);
        const [stored] = await executors.listWithConfigs(ALICE);
        await executors.replace(ALICE, [
            { id: stored!.id, providerConnectionId: conn, name: 'a', type: 'claude-code', config: LEGACY },
            { providerConnectionId: conn, name: 'b', type: 'claude-code', config: { model: 'edited' } },
        ]);
        expect((await executors.configFor(ALICE, 'a', 'user', sql))?.config).toEqual(LEGACY);
        expect((await executors.configFor(ALICE, 'b', 'user', sql))?.config).toEqual({ model: 'edited' });

        await mustCreate(jobs.create('echo hi', ALICE, { repo: null, executor: 'a', executorScope: 'user' }));
        const claim = await jobs.claim('w1', LEASE_SECONDS);
        expect(claim?.executorRefusal).toContain('only under "env"');
        expect(claim?.env).toBeUndefined();
    });

    it('content the member newly writes is refused with the reason, and nothing is stored', async () => {
        const { executors } = stores(ORG);
        const cases: [Record<string, unknown>, string][] = [
            [{ mcp: { token: '{env:T}' } }, 'only under "env"'],
            [{ env: { A: '{provider:a}b}' } }, 'reference'],
            [{ mcp: { apiKey: 'sk-new' } }, 'mcp.apiKey'],
            [
                { env: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`K${i}`, `{provider:N${i}}`])) },
                'more than 16',
            ],
        ];
        for (const [config, reason] of cases) {
            const error = await executors
                .replace(ALICE, [{ providerConnectionId: conn, name: 'new', type: 'claude-code', config }])
                .catch((e: unknown) => e);
            expect(error, reason).toBeInstanceOf(ExecutorConfigRefusedError);
            expect((error as Error).message).toContain(reason);
        }
        // A legacy row edited into something else is newly written content: judged.
        await legacyRow('a', ALICE);
        const [stored] = await executors.listWithConfigs(ALICE);
        const edited = await executors
            .replace(ALICE, [
                {
                    id: stored!.id,
                    providerConnectionId: conn,
                    name: 'a',
                    type: 'claude-code',
                    config: { ...LEGACY, extra: 1 },
                },
            ])
            .catch((e: unknown) => e);
        expect(edited).toBeInstanceOf(ExecutorConfigRefusedError);
        expect(await executors.list(ALICE)).toHaveLength(1);
        await expect(
            executors.createOrg({
                providerConnectionId: conn,
                name: 'org',
                type: 'claude-code',
                config: LEGACY,
                createdBy: ALICE,
            })
        ).rejects.toBeInstanceOf(ExecutorConfigRefusedError);
    });

    it('an organization update that sends the stored config back (a rename) is not refused for legacy content', async () => {
        await legacyRow('team', null);
        const { executors } = stores(ORG);
        const [row] = await executors.listOrgWithConfigs();
        const renamed = await executors.updateOrg(row!.id, { name: 'team-renamed', config: LEGACY });
        expect(renamed).toMatchObject({ name: 'team-renamed' });
        await expect(executors.updateOrg(row!.id, { config: { ...LEGACY, extra: 1 } })).rejects.toBeInstanceOf(
            ExecutorConfigRefusedError
        );
    });
});
