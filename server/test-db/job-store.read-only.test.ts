import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import pino from 'pino';
import type { Sql } from 'postgres';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentWrite } from '@factory-ai/core/contract';
import { runJob } from '../../driver/src/loop/loop-run.js';
import type { StepSink } from '../../driver/src/step-control.js';
import { SUPERVISOR_ENV } from '../../driver/src/supervisor-contract.js';
import { runSyncStep } from '../../driver/src/supervisor/supervised-steps.js';
import type { VerdictBody } from '../../driver/src/loop/loop-types.js';
import { git, hasGit, runScript, setupWorktreeFixture } from '../../driver/test/fixtures/git-worktree-support.js';
import { config, ok, stubBoard, stubRunner, stubRuntime } from '../../driver/test/fixtures/loop-stubs.js';
import { readOnlyClaim } from '../../driver/test/fixtures/read-only-claim.js';
import { createAttemptOfGatewayToken } from '../src/db/attempt-of-gateway-token.js';
import { ConnectionRefusedError } from '../src/db/connection-bindings.js';
import { createEnvVarStore } from '../src/db/env-var-store.js';
import { reclaimSourceIfFree } from '../src/db/jobs/job-store-reclaim-queue.js';
import { INTERRUPTION_BUDGET } from '../src/db/jobs/job-store-interruption-budget.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { prOperationMethods } from '../src/db/jobs/job-store-pr-operations.js';
import { READ_ONLY_CONFIG_REFUSED_MESSAGE, threadAccess } from '../src/db/jobs/job-store-read-only.js';
import { readMethods } from '../src/db/jobs/job-store-reads.js';
import { replayMethods } from '../src/db/jobs/job-store-replays.js';
import { type ReviewerSpec, reviewMethods } from '../src/db/jobs/job-store-reviews.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { sourceMethods } from '../src/db/jobs/job-store-source.js';
import { startRevisionMethods } from '../src/db/jobs/job-store-start-revision.js';
import { subtaskMethods } from '../src/db/jobs/job-store-subtasks.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { createPrLifecycleStore } from '../src/db/pr-lifecycle-store.js';
import { createProviderConnectionStore } from '../src/db/provider-connection-store.js';
import { createUserExecutorStore } from '../src/db/user-executor-store.js';
import { isRefusal } from '../src/gateway/gateway-route.js';
import { anthropicRoute } from '../src/gateway/routes/anthropic.js';
import { openaiRoute } from '../src/gateway/routes/openai.js';
import { withoutModelRoute } from '../src/routes/jobs/claim-model-route.js';
import { GATEWAY_TEST_CONFIG, GATEWAY_TEST_INTEGRATIONS } from '../test/helpers-gateway.js';
import { testSecretStore } from './env-secrets-harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { newAgent } from './fixtures-agents.js';
import { oauthConnection } from './fixtures-connections.js';
import { expireLease, lapseDeferral } from './fixtures-jobs.js';
import { testConnection } from './fixtures-provider-connections.js';
import { useTestDb } from './harness.js';
import { jobSlices } from './job-slices.js';
import { readersAnswering } from './replay-fixtures.js';

/**
 * Read-only runs (199, docs/agents.md) over the real stores: who is read-only, what their claim carries, what the board
 * refuses them, and which boards and drivers may claim them. Only the executor read is a stand-in, so a case may hold a
 * configuration no save would accept.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const LEASE_SECONDS = 300;
const NEW_DRIVER = { readOnlyRuns: true } as const;
const SUBTASK_DRIVER = { readOnlyRuns: true, subtasks: true } as const;
const ORG = testOrg();
const ALICE = testUser('alice');
const REPO = 'acme/web';
const CONNECTION = 'Planted';
const PLANTED = 'planted';
const PLANTED_KEY = `sk-${PLANTED}-connection-key`;
const REVIEWER: ReviewerSpec = { name: 'security', instructions: 'Look.', timeoutMinutes: 7, connections: [] };
const SHA = 'a'.repeat(40);

/** The columns a reviewer row of `caller` must hold. */
const REVIEW_OF = (caller: string) => ({
    review_of: caller,
    review_key: 'k',
    review_profile: 'p',
    review_spec: {},
    review_revision: 'h:1',
    review_ref: 'refs/factory/reviews/k',
    review_caller_seq: 1,
});

const db = useTestDb({ orgs: [ORG], users: [ALICE], max: 8 });
let sql: Sql;

type Executor = {
    type: string;
    config: Record<string, unknown>;
    connection?: string | undefined;
    storedPaths?: readonly (readonly string[])[];
    suspended?: boolean;
};
/** The executor every task of this suite names. */
let executor: Executor = { type: 'claude-code', config: {} };

const stores = (over: Partial<CreateJobStoreDeps> = {}) => {
    const secrets = testSecretStore(sql);
    return jobSlices(
        {
            sql,
            orgId: ORG,
            deploymentMode: 'self-hosted',
            env: createEnvVarStore({ sql, orgId: ORG, secrets, secretLog: () => {} }),
            executorConfig: {
                claimConfigFor: async () => ({
                    type: executor.type,
                    config: structuredClone(executor.config),
                    suspended: executor.suspended ?? false,
                    runnerClass: null,
                    ...(executor.connection ? { providerConnectionId: executor.connection } : {}),
                    storedPaths: executor.storedPaths ?? [],
                }),
            },
            providerConnections: createProviderConnectionStore({ sql, orgId: ORG, secrets, secretLog: () => {} }),
            prs: createPrLifecycleStore({ sql, orgId: ORG }),
            githubApp: true,
            plan: {
                readFor: async () => ({
                    config: { gates: { test: { run: 'npm test' } } } as never,
                    services: [{ name: 'postgres' }] as never,
                    revision: SHA,
                    error: null,
                    policy: { gates: ['test'], review: true } as never,
                    reviewers: [REVIEWER],
                }),
            },
            ...over,
        },
        claimMethods,
        readMethods,
        workerMethods,
        threadActionMethods,
        titleMethods,
        prOperationMethods,
        reviewMethods,
        replayMethods,
        startRevisionMethods,
        subtaskMethods,
        sourceMethods,
        runControlMethods
    );
};
type Store = ReturnType<typeof stores>;
let store: Store;

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    store = stores();
});

beforeEach(async () => {
    executor = { type: 'claude-code', config: {} };
    if (!enabled) return;
    // The gateway answers a token only while its execution user is a member.
    await sql`insert into org_membership (org_id, github_login, user_id) values (${ORG}, ${ALICE.login}, ${ALICE.id})
              on conflict do nothing`;
});

afterEach(async () => {
    if (!enabled) return;
    // Whatever a case left claimable would be the next case's first claim.
    await sql`delete from job where org_id = ${ORG}`;
});

/** An agent, read-only unless named otherwise, and one task of it (run as Alice, a member of the organization). */
async function agentTask(
    { access = 'read', ...over }: Partial<AgentWrite> & { access?: string; command?: string } = {},
    on: Store = store
): Promise<{ id: string; agentId: string }> {
    const { command = 'look at it', ...write } = over;
    const agent = await newAgent(sql, ORG, write);
    await sql`update agent set access = ${access} where org_id = ${ORG} and id = ${agent.id}`;
    const made = await on.create(command, ALICE.id, {
        repo: REPO,
        executor: 'main',
        executorScope: 'user',
        skills: write.skills ?? [],
        ...(write.model ? { agentModel: write.model } : {}),
        agent: { id: agent.id, snapshot: { ...agent.snapshot, botUserId: null } },
    });
    return { id: made.id, agentId: agent.id };
}

const claimOf = async (on: Store = store): Promise<Claim> => {
    const claim = await on.claim('w-new', LEASE_SECONDS, NEW_DRIVER);
    if (!claim) throw new Error('nothing was claimable');
    return claim;
};
const finish = (claim: Claim, over: object = {}) =>
    store.complete(claim.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done', ...over });
const accessOf = async (id: string) => {
    const [row] = await sql<{ access: string }[]>`select access from job where org_id = ${ORG} and id = ${id}`;
    return row?.access;
};
const refOf = (made: object | string): string => {
    if (typeof made === 'string' || !('id' in made)) throw new Error(`refused: ${JSON.stringify(made)}`);
    return (made as { id: string }).id;
};

describe.skipIf(!enabled)('the access of a run', () => {
    it('is its agent’s on a new task, and write for a task no agent started', async () => {
        expect(await accessOf((await agentTask()).id)).toBe('read');
        expect(await accessOf((await agentTask({ access: 'write' })).id)).toBe('write');
        const plain = await store.create('hi', ALICE.id, { repo: REPO, executor: 'main', executorScope: 'user' });
        expect(await accessOf(plain.id)).toBe('write');
    });

    it('is kept by a follow-up, a retry, a replay and a replay’s follow-up', async () => {
        const root = await agentTask();
        await finish(await claimOf());
        const followUp = refOf(await store.createFollowUp(root.id, 'and this', ALICE.id));
        const claimed = await claimOf();
        expect([claimed.id, claimed.access]).toEqual([followUp, 'read']);
        await finish(claimed, { status: 'failed', exitCode: 1 });
        const retry = refOf(await store.createRetry(root.id, ALICE.id));
        const again = await claimOf();
        expect([again.id, again.access]).toEqual([retry, 'read']);
        await finish(again);
        await sql`update job set start_revision = ${SHA} where org_id = ${ORG} and id = ${root.id}`;
        const replayed = await store.createReplay(
            { source: root.id, requesterId: ALICE.id, overrides: {} },
            readersAnswering(null, null)
        );
        if (replayed.result !== 'created') throw new Error(`not created: ${JSON.stringify(replayed)}`);
        const replay = await claimOf();
        expect([replay.id, replay.access, replay.publish]).toEqual([replayed.id, 'read', false]);
        for (const id of [followUp, retry, replay.id]) expect(await accessOf(id)).toBe('read');
    });

    it('is the root’s on every other inserting path, whatever the insert says', async () => {
        const root = await agentTask();
        const insert = async (over: Record<string, unknown>) => {
            const id = randomUUID();
            const row = { org_id: ORG, id, root_job_id: id, command: 'x', access: 'write', ...over };
            await sql`insert into job ${sql(row)}`;
            return accessOf(id);
        };
        // A workflow successor, a wake and any later member path name the root; a reviewer is its own root and names its caller.
        expect(await insert({ root_job_id: root.id })).toBe('read');
        expect(await insert(REVIEW_OF(root.id))).toBe('read');
        expect(await insert({ replay_of: root.id, is_replay: true })).toBe('read');
        // The replay's source decides, not the agent as it stands now.
        await sql`update agent set access = 'write' where org_id = ${ORG} and id = ${root.agentId}`;
        expect(await insert({ replay_of: root.id, is_replay: true, agent_id: root.agentId, agent_snapshot: {} })).toBe(
            'read'
        );
        const writable = await agentTask({ access: 'write' });
        expect(await insert({ root_job_id: writable.id, access: 'read' })).toBe('write');
    });

    it('is read, never write, where the source of an insert is not there', async () => {
        for (const over of [{ root_job_id: randomUUID() }, REVIEW_OF(randomUUID())]) {
            const id = randomUUID();
            await sql`insert into job ${sql({ org_id: ORG, id, root_job_id: id, command: 'x', ...over })}`;
            expect(await accessOf(id)).toBe('read');
        }
        // Read back from a root that is not there, the access is an error, and no driver is offered the row.
        await expect(threadAccess(sql, ORG, randomUUID())).rejects.toThrow('could not be read');
    });

    it('cannot be changed on a job, and a later agent edit changes no existing task', async () => {
        const read = await agentTask();
        const write = await agentTask({ access: 'write' });
        for (const [id, access] of [
            [read.id, 'write'],
            [write.id, 'read'],
        ] as const) {
            await expect(sql`update job set access = ${access} where id = ${id}`).rejects.toThrow('cannot change');
        }
        await sql`update agent set access = 'write' where org_id = ${ORG} and id = ${read.agentId}`;
        await sql`update agent set access = 'read' where org_id = ${ORG} and id = ${write.agentId}`;
        expect([await accessOf(read.id), await accessOf(write.id)]).toEqual(['read', 'write']);
    });

    it('refuses an unknown access, and a read-only agent with a workflow', async () => {
        const agent = await newAgent(sql, ORG);
        await expect(sql`update agent set access = 'all' where id = ${agent.id}`).rejects.toThrow('agent_access_ck');
        await expect(
            sql`update agent set access = 'read', workflow_id = ${randomUUID()}, param_map = '{}' where id = ${agent.id}`
        ).rejects.toThrow('agent_access_ck');
    });
});

describe.skipIf(!enabled)('the claim of a read-only run', () => {
    it('carries no publish, helpers, gates, services, policy, reviewers, bindings or environment variables', async () => {
        const env = createEnvVarStore({ sql, orgId: ORG, secrets: testSecretStore(sql), secretLog: () => {} });
        const vars = [
            { name: 'PLAIN_VAR', value: `${PLANTED}-plain`, isSecret: false },
            { name: 'SECRET_VAR', value: `${PLANTED}-secret`, isSecret: true },
        ];
        await env.replaceOrg('admin', vars);
        await env.replaceWorkspace(ALICE.id, vars);
        await env.replaceRepo('admin', 'acme', 'web', vars);
        executor.config = { model: 'claude-x-1', env: { OWN: `${PLANTED}-own` }, permissions: { allow: ['Bash'] } };
        const { id } = await agentTask();
        const claim = await claimOf();
        expect(claim).toMatchObject({
            id,
            access: 'read',
            startRevision: null,
            publish: false,
            env: { ANTHROPIC_MODEL: 'claude-x-1' },
            executorRefusal: null,
            skillRefusal: null,
            planRefusal: null,
        });
        expect(Object.keys(claim.env ?? {})).toEqual(['ANTHROPIC_MODEL']);
        for (const absent of [
            'helperPlans',
            'gates',
            'services',
            'planRevision',
            'policy',
            'review',
            'reviewerProfiles',
            'connectionOutcomes',
        ]) {
            expect([absent, absent in claim]).toEqual([absent, false]);
        }
        expect(JSON.stringify(claim)).not.toContain(PLANTED);
        expect(claim.masterPrompt).toContain('This is a read-only run');
        expect(claim.turnContext).toContain('(none declared for this run)');
        // Nothing of the plan is stamped on the row either, so no completion rule or review request reads one.
        const [row] = await sql`select policy, reviewers from job where id = ${id}`;
        expect(row).toEqual({ policy: null, reviewers: null });
        await env.replaceOrg('admin', []);
        await env.replaceWorkspace(ALICE.id, []);
        await env.replaceRepo('admin', 'acme', 'web', []);
    });

    it('leaves a writable agent’s claim as it was', async () => {
        await agentTask({ access: 'write' });
        const claim = await claimOf();
        expect(claim).toMatchObject({
            gates: { gates: { test: { run: 'npm test' } } },
            reviewerProfiles: ['security'],
        });
        expect('access' in claim || 'startRevision' in claim || 'publish' in claim).toBe(false);
        expect(claim.gatewayToken).toMatch(/^gwt_[A-Za-z0-9_-]{43}$/);
        expect(claim.masterPrompt).not.toContain('read-only run');
    });

    it('reports the recorded commit of the thread root', async () => {
        const root = await agentTask();
        await sql`update job set start_revision = ${SHA} where id = ${root.id}`;
        expect((await claimOf()).startRevision).toBe(SHA);
    });

    it('holds a token the gateway answers as read-only, on the root and on a follow-up', async () => {
        const attemptOf = createAttemptOfGatewayToken({ sql });
        const root = await agentTask();
        const first = await claimOf();
        expect(first.gatewayToken).toMatch(/^gwt_ro_/);
        expect(await attemptOf(first.gatewayToken)).toMatchObject({ ok: true, readOnlyRun: true, agent: true });
        await finish(first);
        refOf(await store.createFollowUp(root.id, 'more', ALICE.id));
        const second = await claimOf();
        expect(await attemptOf(second.gatewayToken)).toMatchObject({ ok: true, readOnlyRun: true, rootJobId: root.id });
    });

    it('refuses a skill that needs a connection instead of waiting for one', async () => {
        const { id } = await agentTask({ skills: ['factory-jira'] });
        const [waits] = await sql`select count(*)::int as n from job_integration_requirement where root_job_id = ${id}`;
        expect(waits).toEqual({ n: 0 });
        const claim = await claimOf();
        expect(claim.id).toBe(id);
        expect(claim.skillRefusal).toContain('factory-jira');
    });

    it('with no model starts Claude Code on its default and refuses OpenCode, run_model null in both', async () => {
        const openai = await testConnection(sql, ORG, { provider: 'openai', key: PLANTED_KEY });
        for (const [type, connection] of [
            ['claude-code', undefined],
            ['opencode', openai],
        ] as const) {
            executor = { type, config: {}, connection };
            const { id } = await agentTask();
            const claim = await claimOf();
            if (type === 'claude-code') expect([claim.executorRefusal, claim.env]).toEqual([null, {}]);
            else expect(claim.executorRefusal).toContain('needs a model');
            const [row] = await sql`select run_model from job where id = ${id}`;
            expect(row).toEqual({ run_model: null });
            await finish(claim);
        }
    });

    it('still refuses a broken executor, and says nothing of its configuration', async () => {
        executor = { type: 'claude-code', config: { env: { X: `{env:NOT_${PLANTED}}` } } };
        await agentTask();
        const unresolved = await claimOf();
        expect([unresolved.executorRefusal, unresolved.env]).toEqual([READ_ONLY_CONFIG_REFUSED_MESSAGE, undefined]);
        await finish(unresolved);
        executor = { type: 'claude-code', config: {}, connection: randomUUID() };
        await agentTask();
        const missing = await claimOf();
        expect(missing.executorRefusal).toMatch(/connection/i);
        await finish(missing);
        executor = { type: 'claude-code', config: {}, suspended: true };
        await agentTask();
        expect((await claimOf()).executorRefusal).toContain('suspended');
    });

    it('takes a model the board resolved from a stored credential for no model name', async () => {
        const connection = await testConnection(sql, ORG, { provider: 'openai', key: PLANTED_KEY });
        executor = { type: 'opencode', config: { model: 'plain-looking' }, storedPaths: [['model']], connection };
        await agentTask();
        const claim = await claimOf();
        expect(claim.executorRefusal).toContain('must be a plain model name');
        expect(JSON.stringify(claim)).not.toContain('plain-looking');
    });

    it('declares the executor’s own limits for the model, and the defaults for any other', async () => {
        const openai = await testConnection(sql, ORG, { provider: 'openai', key: PLANTED_KEY });
        const models = { 'gpt-x': { limit: { context: 9000, output: '1' } }, 'gpt-y': { limit: { context: 1 } } };
        executor = {
            type: 'opencode',
            config: { model: 'openai/gpt-x', provider: { openai: { models } } },
            connection: openai,
        };
        await agentTask();
        const config = JSON.parse((await claimOf()).env?.OPENCODE_CONFIG_CONTENT ?? '{}');
        expect(config.provider.openai.models).toEqual({
            'gpt-x': { name: 'gpt-x', tool_call: true, limit: { context: 9000, output: 32_000 } },
        });
    });
});

/** Every string of a value, keys included, as a function that returns the value with that one replaced. */
function plantings(value: unknown): { at: string; plant: (text: string) => unknown }[] {
    if (typeof value === 'string') return [{ at: '', plant: (text) => text }];
    if (Array.isArray(value)) {
        return value.flatMap((entry, index) =>
            plantings(entry).map(({ at, plant }) => ({
                at: `[${index}]${at}`,
                plant: (text: string) => value.map((other, i) => (i === index ? plant(text) : other)),
            }))
        );
    }
    if (typeof value !== 'object' || value === null) return [];
    const record = value as Record<string, unknown>;
    return Object.keys(record).flatMap((key) => {
        const swap = (name: string, entry: unknown) =>
            Object.fromEntries(Object.entries(record).map(([k, v]) => (k === key ? [name, entry] : [k, v])));
        return [
            { at: `.${key}(key)`, plant: (text: string) => swap(text, record[key]) },
            ...plantings(record[key]).map(({ at, plant }) => ({
                at: `.${key}${at}`,
                plant: (text: string) => swap(key, plant(text)),
            })),
        ];
    });
}

const FULL_CONFIG: Record<string, Record<string, unknown>> = {
    'claude-code': {
        model: 'claude-x-1',
        env: { ANTHROPIC_MODEL: 'claude-x-2', ANTHROPIC_BASE_URL: 'https://models.example.test', OWN: 'value' },
        permissions: { allow: ['Bash(ls:*)'], defaultMode: 'default' },
        apiKeyHelper: '/bin/helper',
        mcpServers: { tracker: { type: 'http', url: 'https://mcp.example.test', headers: { Authorization: 'x' } } },
        statusLine: { type: 'command', command: 'status' },
    },
    opencode: {
        $schema: 'https://opencode.example.test/config.json',
        model: 'openai/gpt-x',
        small_model: 'openai/gpt-small',
        provider: {
            openai: {
                name: 'OpenAI',
                npm: '@example/sdk',
                options: { baseURL: 'https://models.example.test/v1', headers: { 'X-Team': 'team' } },
                models: { 'gpt-x': { name: 'X', limit: { context: 9000 }, options: { effort: 'high' } } },
            },
        },
        mcp: {
            tracker: { type: 'remote', url: 'https://mcp.example.test', headers: { Authorization: 'x' } },
            local: { type: 'local', command: ['run', 'server'], environment: { TOKEN: 'x' } },
        },
        agent: { build: { prompt: 'Be brief', model: 'openai/gpt-y' } },
        command: { review: { template: 'Review it', description: 'A review' } },
        plugin: ['@example/plugin'],
    },
};
/** What is planted: a secret typed in place, both references with a value behind them, and a malformed one. */
const PLANTS = [
    `sk-${PLANTED}-literal`,
    `{env:${PLANTED.toUpperCase()}}`,
    `{provider:${CONNECTION}}`,
    `{env:${PLANTED}`,
];

describe.skipIf(!enabled)('nothing planted in an executor configuration appears in the claim', () => {
    let connection: string;
    beforeEach(async () => {
        connection = await testConnection(sql, ORG, { provider: 'openai', key: PLANTED_KEY });
        await testConnection(sql, ORG, { provider: 'openai', key: PLANTED_KEY, name: CONNECTION });
    });
    afterEach(async () => {
        await sql`delete from provider_connection where org_id = ${ORG}`;
    });

    it.each(
        (['self-hosted', 'cloud'] as const).flatMap((mode) =>
            PLANTS.flatMap((plant) => Object.keys(FULL_CONFIG).map((type) => [mode, type, plant] as const))
        )
    )(
        '%s, %s, %s in every string field, keys included',
        async (mode, type, planted) => {
            const env = createEnvVarStore({ sql, orgId: ORG, secrets: testSecretStore(sql), secretLog: () => {} });
            await env.replaceOrg('admin', [
                { name: PLANTED.toUpperCase(), value: `resolved-${PLANTED}-value`, isSecret: true },
                { name: 'ANTHROPIC_API_KEY', value: `sk-${PLANTED}-member`, isSecret: true },
            ]);
            const on = stores({ deploymentMode: mode });
            const verdicts = { ran: 0, refused: 0 };
            for (const { at, plant } of plantings(FULL_CONFIG[type])) {
                executor = {
                    type,
                    config: plant(planted) as Record<string, unknown>,
                    connection: type === 'opencode' ? connection : undefined,
                };
                const { id } = await agentTask({}, on);
                const claim = await claimOf(on);
                expect(claim.id).toBe(id);
                if (claim.executorRefusal === null) verdicts.ran += 1;
                else verdicts.refused += 1;
                const [row] = await sql`select run_model from job where id = ${id}`;
                const seen = JSON.stringify([withoutModelRoute(claim), row, await on.get(id)]).toLowerCase();
                expect([at, seen.includes(PLANTED)]).toEqual([at, false]);
                await finish(claim);
            }
            expect(verdicts.ran + verdicts.refused).toBeGreaterThan(10);
            // A walk that only ever refused would prove nothing about the claims that run.
            if (mode === 'self-hosted') expect(verdicts.ran).toBeGreaterThan(0);
            await env.replaceOrg('admin', []);
        },
        60_000
    );
});

describe.skipIf(!enabled)('the gateway still serves the model of a read-only run', () => {
    it.each([
        ['openai', 'opencode', 'openai/gpt-x', ['/openai/responses', 'https://api.openai.com/v1/responses']],
        ['anthropic', 'claude-code', 'claude-x-1', ['/v1/messages', 'https://api.anthropic.com/v1/messages']],
    ] as const)('%s on %s', async (provider, type, model, [path, upstream]) => {
        const connection = await testConnection(sql, ORG, { provider, key: PLANTED_KEY });
        // The gateway reads the stored executor itself, so this one is stored.
        const executorConfig = createUserExecutorStore({
            sql,
            orgId: ORG,
            secrets: testSecretStore(sql),
            secretLog: () => {},
        });
        await executorConfig.replace(ALICE.id, [
            { providerConnectionId: connection, name: 'main', type, config: { model } },
        ]);
        const on = stores({ executorConfig });
        await agentTask({}, on);
        const claim = await claimOf(on);
        expect(claim.executorRefusal).toBeNull();
        const attempt = await createAttemptOfGatewayToken({ sql })(claim.gatewayToken);
        if (!attempt.ok) throw new Error('the token did not resolve');
        const answer = await (type === 'opencode' ? openaiRoute : anthropicRoute).resolve(
            { method: 'POST', path, query: '', headers: {}, gatewayToken: claim.gatewayToken },
            attempt,
            {
                sql,
                secrets: testSecretStore(sql),
                log: pino({ level: 'silent' }),
                config: { ...GATEWAY_TEST_CONFIG, deploymentMode: 'self-hosted' },
                integrations: GATEWAY_TEST_INTEGRATIONS,
            }
        );
        if (isRefusal(answer)) throw new Error(`refused: ${answer.code}`);
        expect(answer.url.href).toBe(upstream);
        expect(JSON.stringify(answer.headers)).toContain(PLANTED_KEY);
    });
});

describe.skipIf(!enabled)('what the board refuses a read-only run', () => {
    const PUBLICATION = {
        repo: REPO,
        prNumber: 7,
        prUrl: 'https://github.com/acme/web/pull/7',
        headBranch: 'factory/x',
        baseBranch: 'main',
    };

    it('records no PR operation, connection request or review of it', async () => {
        const { id } = await agentTask();
        const claim = await claimOf();
        const operation = {
            operationId: randomUUID(),
            operation: 'created' as const,
            repo: REPO,
            prNumber: 7,
            prUrl: PUBLICATION.prUrl,
            branch: 'factory/x',
        };
        expect(await store.writePrOperation(id, claim.leaseToken, operation)).toEqual({ result: 'read_only' });
        expect(await sql`select 1 from job_pr_operation where job_id = ${id}`).toHaveLength(0);
        expect(await store.requireConnection(id, claim.leaseToken, 'jira')).toEqual({ result: 'read_only' });
        const review = { key: 'k', profile: 'security', revision: 'h:1', ref: 'refs/factory/reviews/k' };
        expect((await store.requestReview(id, claim.leaseToken, review)).result).not.toBe('ok');
        expect(await sql`select 1 from job where review_of = ${id}`).toHaveLength(0);
    });

    it('does not record the publication its verdict reports, and settles the verdict', async () => {
        const { id } = await agentTask();
        expect(await finish(await claimOf(), { publication: PUBLICATION })).toMatchObject({ result: 'ok' });
        expect((await store.get(id))?.status).toBe('succeeded');
        expect((await store.get(id))?.publication).toBeNull();
        const writable = await agentTask({ access: 'write' }, stores({ plan: undefined as never }));
        const claim = await claimOf(stores({ plan: undefined as never }));
        await finish(claim, { publication: PUBLICATION });
        expect((await store.get(writable.id))?.publication).toMatchObject({ prNumber: 7 });
    });

    it('binds no connection a follow-up names, while a writable thread binds the same one', async () => {
        const followUp = (root: string, connection: string) =>
            store.createFollowUp(root, 'more', ALICE.id, undefined, [connection]);
        const bindings = (root: string) => sql`select 1 from job_connection_binding where root_job_id = ${root}`;
        const planless = stores({ plan: undefined as never });
        const read = await agentTask();
        await finish(await claimOf());
        const write = await agentTask({ access: 'write' }, planless);
        await finish(await claimOf(planless));
        // Made after both threads, so neither bound it when it was created.
        const { id: connection } = await oauthConnection(sql, ORG, ALICE.id);
        const before = (await bindings(write.id)).length;
        await expect(followUp(read.id, connection)).rejects.toThrow(ConnectionRefusedError);
        expect(await sql`select 1 from job where parent_job_id = ${read.id}`).toHaveLength(0);
        expect(await bindings(read.id)).toHaveLength(0);
        refOf(await followUp(write.id, connection));
        expect(await bindings(write.id)).toHaveLength(before + 1);
    });
});

describe.skipIf(!enabled)('the start commit of a read-only thread', () => {
    const [A, B, BASE] = ['a', 'b', 'c'].map((digit) => digit.repeat(40)) as [string, string, string];
    const record = (claim: Claim, head: string) =>
        store.recordStartRevision(claim.id, claim.leaseToken, { head, base: BASE });
    const storedOn = async (id: string) => {
        const [row] = await sql<{ start_revision: string | null }[]>`select start_revision from job where id = ${id}`;
        return row?.start_revision;
    };
    /** Every way a thread is claimed again: each ends with a fresh claim of the thread. */
    const again: [string, (rootId: string, held: Claim) => Promise<Claim>][] = [
        [
            'a re-claim after an expired lease',
            async (_root, held) => {
                await expireLease(sql, held.id);
                return claimOf();
            },
        ],
        [
            'a takeover of a handed-over row',
            async (_root, held) => {
                await store.interrupt(held.id, held.leaseToken, { reason: 'the driver was drained', release: true });
                return claimOf();
            },
        ],
        [
            'a retry',
            async (root, held) => {
                await finish(held, { status: 'failed', exitCode: 1 });
                refOf(await store.createRetry(root, ALICE.id));
                return claimOf();
            },
        ],
        [
            'a follow-up',
            async (root, held) => {
                await finish(held);
                refOf(await store.createFollowUp(root, 'and this', ALICE.id));
                return claimOf();
            },
        ],
    ];

    it('given at creation is the root’s, and no sync overwrites it', async () => {
        const root = await agentTask();
        await sql`update job set start_revision = ${A} where id = ${root.id}`;
        const claim = await claimOf();
        expect(claim.startRevision).toBe(A);
        expect(await record(claim, B)).toEqual({ result: 'kept', startRevision: A });
        expect(await storedOn(root.id)).toBe(A);
    });

    it.each(again)('and the access are kept by %s', async (_name, next) => {
        const root = await agentTask();
        const first = await claimOf();
        expect(first.startRevision).toBeNull();
        expect(await record(first, A)).toEqual({ result: 'ok', startRevision: A });
        const claim = await next(root.id, first);
        expect([claim.access, claim.startRevision, claim.rootJobId]).toEqual(['read', A, root.id]);
        // The branch moved on: what this claim's checkout may report changes nothing.
        expect(await record(claim, B)).toEqual({ result: 'kept', startRevision: A });
    });

    it.each(again)(
        'never recorded before a loss, is recorded on the root by %s and used by every later run',
        async (_name, next) => {
            const root = await agentTask();
            const second = await next(root.id, await claimOf());
            expect(second.startRevision).toBeNull();
            expect(await record(second, A)).toEqual({ result: 'ok', startRevision: A });
            expect(await storedOn(root.id)).toBe(A);
            let held = second;
            for (const [, later] of again) {
                held = await later(root.id, held);
                expect(held.startRevision).toBe(A);
                expect(await record(held, B)).toEqual({ result: 'kept', startRevision: A });
            }
        }
    );

    describe.skipIf(!hasGit())('with the real checkout script and driver loop', () => {
        const fx = setupWorktreeFixture();
        const headOf = (dir: string) => git(dir, 'rev-parse', 'HEAD');
        const moveTip = () => fx.pushToOrigin(`${randomUUID()}.md`, 'x\n', 'main moves on');

        /** One claim from its checkout to its end: every answer about its lease and its commit is the store's. */
        async function run(
            claim: Claim,
            { remote = `file://${fx.bare()}`, cutBeforeRecord = false, boardDown = false } = {}
        ) {
            const launched: string[] = [];
            const { board } = stubBoard([]);
            board.confirmStartRevision = async (_job, revisions) => {
                if (cutBeforeRecord) return { state: 'lost' };
                if (boardDown) return { state: 'unconfirmed', reason: 'HTTP 503' };
                const answer = await store.recordStartRevision(claim.id, claim.leaseToken, revisions);
                return answer.startRevision === undefined
                    ? { state: 'lost' }
                    : { state: 'stored', revision: answer.startRevision };
            };
            board.interrupt = async (_job, interruption) => {
                const { result } = await store.interrupt(claim.id, claim.leaseToken, interruption);
                if (result === 'ok') return 'held';
                return result === 'exhausted' ? 'exhausted' : 'lost';
            };
            board.complete = async (_job, verdict) => {
                verdicts.push(verdict);
                return { state: 'held', reclaimId: null };
            };
            const runner = stubRunner(async () => {
                launched.push(headOf(fx.checkout()));
                return ok();
            });
            const place = { CHECKOUT: fx.checkout(), REMOTE: remote };
            const supervisorEnv = { [SUPERVISOR_ENV.controlToken]: 'tok' };
            const sink = {
                submit: async (_token, step) => {
                    const verdict = runScript({ ...step.env, ...place });
                    return { exitCode: 0, stdout: JSON.stringify(verdict), stderr: '', timedOut: false };
                },
            } satisfies Partial<StepSink> as unknown as StepSink;
            runner.syncCheckout = (job) => runSyncStep({ config: config(), sink }, { ...job, supervisorEnv });
            const { leaseToken, claimSeq, startRevision, attempts, maxAttempts, lastAttempt } = claim;
            const tries = { attempts, maxAttempts, lastAttempt };
            const job = readOnlyClaim({ leaseToken, claimSeq, ...tries, ...(startRevision ? { startRevision } : {}) });
            // A short lease bounds the wait for the board's confirmation.
            await runJob(stubRuntime(board, runner, { config: { ...config(), leaseSeconds: 6 } }), job);
            return launched;
        }
        /** Every verdict the runs of a case reported. */
        const verdicts: VerdictBody[] = [];
        beforeEach(() => {
            verdicts.length = 0;
        });
        const UNREACHABLE = { remote: 'file:///nonexistent/remote.git' };
        /** The row's one pause: nobody may claim it now, and it ends within a minute. Waits it out. */
        const waitOut = async (id: string) => {
            expect(await store.claim('w', LEASE_SECONDS, NEW_DRIVER)).toBeNull();
            const [row] = await sql<{ secs: number }[]>`
                select extract(epoch from claim_deferred_until - now())::float as secs from job where id = ${id}`;
            expect(row!.secs).toBeGreaterThan(50);
            expect(row!.secs).toBeLessThanOrEqual(60);
            await lapseDeferral(sql, id);
        };
        const losses = again.flatMap(([name, next]) =>
            [true, false].flatMap((recorded) => [true, false].map((kept) => ({ name, next, recorded, kept })))
        );

        it.each(losses)(
            'survives a loss (recorded: $recorded, volume kept: $kept) followed by $name',
            async ({ next, recorded, kept }) => {
                const root = await agentTask();
                const start = headOf(fx.work());
                const first = await claimOf();
                // The driver is lost on either side of the record, with the tree made and nothing reported.
                await run(first, { cutBeforeRecord: !recorded });
                expect(await storedOn(root.id)).toBe(recorded ? start : null);
                moveTip();
                if (!kept) rmSync(fx.checkout(), { recursive: true });
                const second = await next(root.id, first);
                // Only a commit nobody recorded, whose tree is gone too, is chosen again.
                const expected = recorded || kept ? start : headOf(fx.work());
                expect([await run(second), await storedOn(root.id)]).toEqual([[expected], expected]);
                moveTip();
                rmSync(fx.checkout(), { recursive: true });
                await expireLease(sql, second.id);
                expect(await run(await claimOf())).toEqual([expected]);
            }
        );

        it.each([true, false])('is reached by the claim after a fetch that failed (recorded: %s)', async (recorded) => {
            const root = await agentTask();
            const start = headOf(fx.work());
            if (recorded) await sql`update job set start_revision = ${start} where id = ${root.id}`;
            const first = await claimOf();
            expect(await run(first, UNREACHABLE)).toEqual([]);
            const [row] = await sql<{ status: string; attempts: number; interruptions: { reason: string }[] }[]>`
                select status, attempts, interruptions from job where id = ${root.id}`;
            expect(row).toMatchObject({ status: 'queued', attempts: 0 });
            expect(row?.interruptions).toHaveLength(1);
            expect(row?.interruptions[0]?.reason).toMatch(/checkout.*nonexistent/s);
            if (recorded) moveTip();
            await waitOut(root.id);
            expect(await run(await claimOf())).toEqual([start]);
            expect(await storedOn(root.id)).toBe(start);
        });

        it('waits before the claim after a commit the board did not confirm, and keeps that commit', async () => {
            const root = await agentTask();
            const start = headOf(fx.work());
            expect(await run(await claimOf(), { boardDown: true })).toEqual([]);
            moveTip();
            await waitOut(root.id);
            expect([await run(await claimOf()), await storedOn(root.id)]).toEqual([[start], start]);
        });

        it('starts on its commit after an outage of ten minutes', async () => {
            const root = await agentTask();
            const start = headOf(fx.work());
            await sql`update job set start_revision = ${start} where id = ${root.id}`;
            moveTip();
            // Ten pauses of a minute each, before the time any try itself takes.
            for (let attempt = 0; attempt < INTERRUPTION_BUDGET; attempt += 1) {
                expect(await run(await claimOf(), UNREACHABLE)).toEqual([]);
                await waitOut(root.id);
            }
            expect(verdicts).toEqual([]);
            expect(await run(await claimOf())).toEqual([start]);
            expect(verdicts).toMatchObject([{ status: 'succeeded' }]);
        });

        it.each([
            ['at once', 1],
            ['after the whole step deadline', 11],
        ])('ends naming the checkout once an outage whose tries fail %s outlasts the bound', async (_name, minutes) => {
            const root = await agentTask();
            let tries = 0;
            while (verdicts.length === 0 && tries < 20) {
                tries += 1;
                const claim = await claimOf();
                expect(await run(claim, UNREACHABLE)).toEqual([]);
                await sql`
                    update job set interruptions = (
                        select jsonb_agg(entry || jsonb_build_object('at',
                            to_char((entry ->> 'at')::timestamptz at time zone 'utc' - make_interval(mins => ${minutes}),
                                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by n)
                        from jsonb_array_elements(interruptions) with ordinality as entries(entry, n)
                    ) where id = ${root.id}`;
                const [row] = await sql<{ status: string }[]>`select status from job where id = ${root.id}`;
                // Handed back, the row waits; past the bound the attempt is left to its lease.
                await (row!.status === 'queued' ? waitOut(root.id) : expireLease(sql, root.id));
            }
            expect(verdicts).toMatchObject([
                {
                    status: 'failed',
                    failureKind: 'runner_error',
                    output: expect.stringMatching(/checkout.*nonexistent/s),
                },
            ]);
            expect(tries).toBeGreaterThan(INTERRUPTION_BUDGET);
        });
    });

    it('cannot be recorded twice by two claims, nor under a lease that was superseded', async () => {
        const root = await agentTask();
        const first = await claimOf();
        await expireLease(sql, root.id);
        const second = await claimOf();
        const answers = await Promise.all([record(second, A), record(first, B), record(second, B)]);
        expect(answers[1]).toEqual({ result: 'lost' });
        const stored = await storedOn(root.id);
        for (const answer of [answers[0], answers[2]]) expect(answer).toMatchObject({ startRevision: stored });
        expect([answers[0], answers[2]].filter((answer) => answer.result === 'ok')).toHaveLength(1);
    });

    it('is recorded by a follow-up beside a concurrent thread writer without a deadlock', async () => {
        const root = await agentTask();
        await finish(await claimOf());
        const child = refOf(await store.createFollowUp(root.id, 'one', ALICE.id));
        const claim = await claimOf();
        expect(claim.id).toBe(child);
        const [recorded, refused] = await Promise.all([
            record(claim, A),
            store.createFollowUp(root.id, 'two', ALICE.id),
            store.createRetry(root.id, ALICE.id),
        ]);
        expect(recorded).toEqual({ result: 'ok', startRevision: A });
        expect(typeof refused).toBe('string');
        expect(await storedOn(root.id)).toBe(A);
    });

    it('is where a replay starts, exactly, with no checkpoint and no pull request', async () => {
        const root = await agentTask();
        await sql`update job set start_revision = ${A} where id = ${root.id}`;
        await finish(await claimOf());
        const made = await store.createReplay(
            { source: root.id, requesterId: ALICE.id, overrides: {} },
            readersAnswering(null, null)
        );
        if (made.result !== 'created') throw new Error(JSON.stringify(made));
        const claim = await claimOf();
        expect([claim.id, claim.access, claim.replayStartRevision]).toEqual([made.id, 'read', A]);
        const [row] = await sql`select replay_start_exact from job where id = ${made.id}`;
        expect(row).toEqual({ replay_start_exact: true });
    });
});

describe.skipIf(!enabled)('a deferred hand-back', () => {
    const deferred = { reason: 'the checkout got no answer', release: true, refused: true, deferred: true };
    const rowOf = async (id: string) => {
        const [row] = await sql<{ status: string; waits: boolean; interruptions: Record<string, unknown>[] }[]>`
            select status, coalesce(claim_deferred_until > now(), false) as waits, interruptions from job where id = ${id}`;
        return row!;
    };

    it('is an ordinary release of a writable run: no pause, no mark, the budget it always had', async () => {
        const { id } = await agentTask({ access: 'write' });
        const followUp = async (claim: Claim) => {
            expect(await store.interrupt(claim.id, claim.leaseToken, deferred)).toMatchObject({ result: 'ok' });
            const row = await rowOf(id);
            expect([row.status, row.waits, row.interruptions.at(-1)?.deferred]).toEqual(['queued', false, undefined]);
        };
        for (let n = 0; n < INTERRUPTION_BUDGET; n += 1) await followUp(await claimOf());
        const spent = await claimOf();
        expect(await store.interrupt(id, spent.leaseToken, deferred)).toEqual({ result: 'exhausted' });
        // Out of the hour the budget looks at, as any other of its entries: the longer window is a read-only run's.
        await sql`update job set interruptions = (select jsonb_agg(entry || jsonb_build_object('at', ${new Date(Date.now() - 7_200_000).toISOString()}::text))
                  from jsonb_array_elements(interruptions) as entry) where id = ${id}`;
        await followUp(spent);
    });

    it('of a run whose access could not be read changes nothing', async () => {
        const { id } = await agentTask();
        const claim = await claimOf();
        const blind = <T extends object>(on: T): T =>
            new Proxy(on, {
                apply: (target, self, args: unknown[]) =>
                    Array.isArray(args[0]) && String(args[0][0]).includes('select access from job')
                        ? Promise.resolve([])
                        : Reflect.apply(target as never, self, args),
                get: (target, key) =>
                    key === 'begin'
                        ? (work: (tx: object) => unknown) => sql.begin((tx) => work(blind(tx)) as never)
                        : Reflect.get(target, key),
            });
        const before = await rowOf(id);
        await expect(stores({ sql: blind(sql) }).interrupt(id, claim.leaseToken, deferred)).rejects.toThrow(/access/);
        expect(await rowOf(id)).toEqual(before);
    });
});

describe.skipIf(!enabled)('the files of a read-only run', () => {
    it('are its own thread’s only, and a stale lease reads none', async () => {
        const file = async (rootJobId: string, name: string) => {
            const id = randomUUID();
            await sql`
                insert into input_attachment (org_id, id, uploader_id, name, media_type, size_bytes, sha256, object_key, state)
                values (${ORG}, ${id}, ${ALICE.id}, ${name}, 'text/plain', 1, ${'0'.repeat(64)}, ${`k/${id}`}, 'ready')
            `;
            const made = await store.create('carry', ALICE.id, {
                repo: REPO,
                executor: 'main',
                executorScope: 'user',
                attachmentIds: [id],
                ...(rootJobId === '' ? {} : { agent: { id: rootJobId, snapshot: {} as never } }),
            });
            return { id, taskId: made.id };
        };
        const { agentId } = await agentTask();
        await sql`delete from job where org_id = ${ORG}`;
        const own = await file(agentId, 'own.txt');
        const other = await file('', 'other.txt');
        const claim = await claimOf();
        expect([claim.id, claim.access]).toEqual([own.taskId, 'read']);
        expect(claim.attachments.map((entry) => entry.id)).toEqual([own.id]);
        const set = await store.attachmentSet(claim.id, claim.leaseToken);
        expect(set).toMatchObject({ result: 'ok', attachments: [{ id: own.id }] });
        expect(JSON.stringify(set)).not.toContain(other.id);
        // Its lease opens no other task's set, and a superseded lease opens none.
        expect((await store.attachmentSet(other.taskId, claim.leaseToken)).result).toBe('lost');
        await expireLease(sql, claim.id);
        await claimOf();
        expect((await store.attachmentSet(claim.id, claim.leaseToken)).result).toBe('lost');
    });
});

describe.skipIf(!enabled)('a driver and a board of the release before', () => {
    it('a driver that announces nothing is offered no read-only row, takeover included, and gets the write row behind it', async () => {
        const read = await agentTask();
        const write = await agentTask({ access: 'write' });
        const old = await store.claim('w-old', LEASE_SECONDS);
        expect(old?.id).toBe(write.id);
        expect(await store.claim('w-old', LEASE_SECONDS, { readOnlyRuns: false })).toBeNull();

        expect((await claimOf()).id).toBe(read.id);
        await expireLease(sql, read.id);
        expect(await store.claim('w-old', LEASE_SECONDS)).toBeNull();
        const [row] = await sql`select status, attempts, claim_seq from job where id = ${read.id}`;
        expect(row).toEqual({ status: 'running', attempts: 1, claim_seq: '1' });
        await lapseDeferral(sql, read.id);
        const taken = await claimOf();
        expect([taken.id, taken.claimSeq]).toEqual([read.id, 2]);
    });

    /** The claim of the release before, reduced to what it writes: it names no access and sets nothing first. */
    const oldClaim = (id: string) => sql`
        update job set status = 'running', claimed_by = 'old', lease_token = gen_random_uuid(),
                       attempts = attempts + 1, claim_seq = claim_seq + 1, started_at = now(),
                       lease_expires_at = clock_timestamp() + interval '5 minutes'
        where org_id = ${ORG} and id = ${id} and status in ('queued', 'running') and lease_expires_at <= now()
    `;

    it('its claim is refused on a read-only root, follow-up, retry and expired running row', async () => {
        const root = await agentTask();
        await expect(oldClaim(root.id)).rejects.toThrow('read-only run');
        const running = await claimOf();
        await expireLease(sql, root.id);
        await expect(oldClaim(root.id)).rejects.toThrow('read-only run');
        await sql`update job set lease_expires_at = now() + interval '5 minutes' where id = ${root.id}`;
        await finish(running);
        const followUp = refOf(await store.createFollowUp(root.id, 'more', ALICE.id));
        await expect(oldClaim(followUp)).rejects.toThrow('read-only run');
        await finish(await claimOf(), { status: 'failed', exitCode: 1 });
        const retry = refOf(await store.createRetry(root.id, ALICE.id));
        await expect(oldClaim(retry)).rejects.toThrow('read-only run');
        // The name of another row opens nothing.
        await expect(
            sql.begin(async (tx) => {
                await tx`select set_config('factory.read_only_claim', ${root.id}, true)`;
                await tx`update job set claim_seq = claim_seq + 1 where id = ${retry}`;
            })
        ).rejects.toThrow('read-only run');
        const writable = await agentTask({ access: 'write' });
        expect((await oldClaim(writable.id)).count).toBe(1);
    });

    it('its insert for a read-only agent yields a read-only root', async () => {
        const { agentId } = await agentTask();
        const id = randomUUID();
        await sql`
            insert into job (org_id, id, root_job_id, command, repo, agent_id, agent_snapshot)
            values (${ORG}, ${id}, ${id}, 'look', ${REPO}, ${agentId}, '{}')
        `;
        expect(await accessOf(id)).toBe('read');
    });
});

/**
 * A subtask (204) over the real stores: what the database makes of it, who is offered it, what its claim carries and
 * what the driver reports about its source volume.
 */
describe.skipIf(!enabled)('a subtask', () => {
    const IDENTITY = 'claim-uid-1';
    const OTHER_IDENTITY = 'claim-uid-2';

    /** A task of Alice's with a repository, claimed and running: the run that asks. */
    async function runningCaller() {
        const made = await store.create('change it', ALICE.id, { repo: REPO, executor: 'main', executorScope: 'user' });
        const claim = await store.claim('w-caller', LEASE_SECONDS);
        if (claim?.id !== made.id) throw new Error('the caller was not claimed');
        return claim;
    }
    const subtaskOf = async (caller: Claim, command = 'review it') =>
        (
            await store.createSubtask(command, ALICE.id, {
                repo: REPO,
                executor: 'main',
                executorScope: 'user',
                agentModel: null,
                callerClaim: { jobId: caller.id, claimSeq: caller.claimSeq },
            })
        ).id;
    const claimSubtask = async (): Promise<Claim> => {
        const claim = await store.claim('w-new', LEASE_SECONDS, SUBTASK_DRIVER);
        if (!claim) throw new Error('no subtask was claimable');
        return claim;
    };
    const row = async (id: string) => {
        const [found] = await sql<Record<string, unknown>[]>`select * from job where org_id = ${ORG} and id = ${id}`;
        return found!;
    };
    const scene = async () => {
        const caller = await runningCaller();
        const sub = await subtaskOf(caller);
        return { caller, sub };
    };

    it('is read-only whatever the insert says', async () => {
        const { caller, sub } = await scene();
        expect(await accessOf(sub)).toBe('read');
        expect(await row(sub)).toMatchObject({
            source_root_job_id: caller.id,
            asked_by_job_id: caller.id,
            orchestrator_root_job_id: caller.id,
        });
        const id = randomUUID();
        await sql`insert into job ${sql({ org_id: ORG, id, root_job_id: id, command: 'x', access: 'write', source_root_job_id: caller.id })}`;
        expect(await accessOf(id)).toBe('read');
        // Neither the source nor the asker can change.
        for (const column of ['source_root_job_id', 'asked_by_job_id']) {
            await expect(sql`update job set ${sql(column)} = ${randomUUID()} where id = ${sub}`).rejects.toThrow(
                'cannot change'
            );
        }
    });

    it('keeps the subagent a subtask was started as on its thread', async () => {
        const caller = await runningCaller();
        const subagent = {
            name: 'reviewer',
            source: 'repo',
            path: '.opencode/agents/reviewer.md',
            revision: 'c1',
            description: null,
            model: 'acme/large',
        } as const;
        const { id } = await store.createSubtask('review it', ALICE.id, {
            repo: REPO,
            executor: 'main',
            executorScope: 'user',
            agentModel: null,
            subagent,
            callerClaim: { jobId: caller.id, claimSeq: caller.claimSeq },
        });
        expect(await store.get(id)).toMatchObject({ subagent, agent: null });
        const claim = await claimSubtask();
        await store.complete(id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        refOf(await store.createFollowUp(id, 'more', ALICE.id));
        const thread = await store.thread(id);
        expect(thread).toHaveLength(2);
        for (const row of thread!) expect(row).toMatchObject({ subagent, agent: null });
        expect((await store.get(await subtaskOf(caller)))?.subagent).toBeNull();
    });

    it('keeps its source through a follow-up and a retry, and a claim carries it', async () => {
        const { caller, sub } = await scene();
        const first = await claimSubtask();
        expect(first.sourceVolume).toEqual({ rootJobId: caller.id, identity: null, repo: REPO });
        await finish(first, { status: 'failed', exitCode: 1 });
        const followUp = refOf(await store.createFollowUp(sub, 'and this', ALICE.id));
        const claimed = await claimSubtask();
        expect([claimed.id, claimed.access, claimed.sourceVolume?.rootJobId]).toEqual([followUp, 'read', caller.id]);
        await finish(claimed, { status: 'failed', exitCode: 1 });
        const retry = refOf(await store.createRetry(sub, ALICE.id));
        const again = await claimSubtask();
        expect([again.id, again.access, again.sourceVolume?.rootJobId]).toEqual([retry, 'read', caller.id]);
    });

    it("the claim names the source's repository, or null for a coordinator", async () => {
        await scene();
        const claimed = await claimSubtask();
        expect(claimed.sourceVolume?.repo).toBe(REPO);
        // Its rules say where the files are: the source has a repository, and so has the subtask.
        expect(claimed.masterPrompt).toContain('This is a subtask');
        expect(claimed.masterPrompt).toContain('/source/<name>');
        // A coordinator has no repository: a source row written directly, as a null repo.
        const coordinator = randomUUID();
        await sql`insert into job ${sql({ org_id: ORG, id: coordinator, root_job_id: coordinator, command: 'plan', repo: null, status: 'succeeded', finished_at: new Date() })}`;
        const child = randomUUID();
        await sql`insert into job ${sql({ org_id: ORG, id: child, root_job_id: child, command: 'look', repo: null, source_root_job_id: coordinator })}`;
        const claim = await claimSubtask();
        expect([claim.id, claim.sourceVolume]).toEqual([child, { rootJobId: coordinator, identity: null, repo: null }]);
        expect(claim.masterPrompt).toContain('The files of the task that started you are in /source,');
    });

    it('a source row that is not found fails the claim', async () => {
        const lost = randomUUID();
        const child = randomUUID();
        await sql`insert into job ${sql({ org_id: ORG, id: child, root_job_id: child, command: 'look', repo: null, source_root_job_id: lost })}`;
        await expect(store.claim('w-new', LEASE_SECONDS, SUBTASK_DRIVER)).rejects.toThrow('source');
        expect(await row(child)).toMatchObject({ status: 'queued', attempts: 0 });
    });

    it('is offered only to a driver that can mount a source', async () => {
        const { sub } = await scene();
        expect(await store.claim('w', LEASE_SECONDS)).toBeNull();
        expect(await store.claim('w', LEASE_SECONDS, NEW_DRIVER)).toBeNull();
        expect(await store.claim('w', LEASE_SECONDS, { subtasks: true })).toBeNull();
        expect(await row(sub)).toMatchObject({ status: 'queued', attempts: 0, claim_seq: '0' });
        expect((await claimSubtask()).id).toBe(sub);
    });

    it('boardTools per kind of run: true for a coordinator and a repository task, false for a subtask and a saved agent’s run', async () => {
        const coordinator = await store.create('plan', ALICE.id, {
            repo: null,
            executor: 'main',
            executorScope: 'user',
        });
        const first = await claimOf();
        expect([first.id, first.boardTools]).toEqual([coordinator.id, true]);

        const caller = await runningCaller();
        expect(caller.boardTools).toBe(true);

        const sub = await subtaskOf(caller);
        const subtask = await claimSubtask();
        expect([subtask.id, subtask.boardTools]).toEqual([sub, false]);

        for (const access of ['read', 'write'] as const) {
            const agent = await agentTask({ access });
            const claim = await claimOf();
            expect([claim.id, claim.boardTools]).toEqual([agent.id, false]);
        }
    });

    it('does not make a read-only task that is no subtask carry a source', async () => {
        await agentTask();
        const claim = await claimOf();
        expect(claim.access).toBe('read');
        expect('sourceVolume' in claim).toBe(false);
        expect((await claimOfWith(SUBTASK_DRIVER)) ?? null).toBeNull();
    });

    async function claimOfWith(options: { readOnlyRuns: boolean; subtasks: boolean }) {
        return store.claim('w-x', LEASE_SECONDS, options);
    }

    it('is refused to a claim an older board makes, with only the read-only marker', async () => {
        const { sub } = await scene();
        await expect(
            sql.begin(async (tx) => {
                await tx`select set_config('factory.read_only_claim', ${sub}, true)`;
                await tx`update job set claim_seq = claim_seq + 1 where org_id = ${ORG} and id = ${sub}`;
            })
        ).rejects.toThrow('claimed only by a board that knows its source');
        // The rollback left the row queued with its attempts.
        expect(await row(sub)).toMatchObject({ status: 'queued', attempts: 0, claim_seq: '0' });
        // The one marker alone is no more than what 199 refuses; both open it.
        await sql.begin(async (tx) => {
            await tx`select set_config('factory.read_only_claim', ${sub}, true)`;
            await tx`select set_config('factory.subtask_claim', ${sub}, true)`;
            await tx`update job set claim_seq = claim_seq + 1 where org_id = ${ORG} and id = ${sub}`;
        });
    });

    it('needs the marker for a takeover too', async () => {
        const { sub } = await scene();
        await claimSubtask();
        await expireLease(sql, sub);
        await expect(
            sql.begin(async (tx) => {
                await tx`select set_config('factory.read_only_claim', ${sub}, true)`;
                await tx`update job set claim_seq = claim_seq + 1 where org_id = ${ORG} and id = ${sub}`;
            })
        ).rejects.toThrow('claimed only by a board that knows its source');
        await lapseDeferral(sql, sub);
        const taken = await claimSubtask();
        expect([taken.id, taken.claimSeq]).toEqual([sub, 2]);
    });

    describe('the identity of its source', () => {
        const report = (claim: Claim, identity: string, leaseToken = claim.leaseToken) =>
            store.recordSourceVolume(claim.id, leaseToken, identity);

        it('is recorded once, and the same one again is recorded', async () => {
            await scene();
            const claim = await claimSubtask();
            expect(await report(claim, IDENTITY)).toEqual({ result: 'ok', state: 'recorded' });
            expect(await report(claim, IDENTITY)).toEqual({ result: 'ok', state: 'recorded' });
        });

        it('changes nothing on a stale lease, a missing run or a run that is no subtask', async () => {
            const { caller, sub } = await scene();
            const claim = await claimSubtask();
            expect(await report(claim, IDENTITY, randomUUID())).toEqual({ result: 'lost' });
            expect(await store.recordSourceVolume(randomUUID(), randomUUID(), IDENTITY)).toEqual({ result: 'missing' });
            expect(await store.recordSourceVolume(caller.id, caller.leaseToken, IDENTITY)).toEqual({
                result: 'missing',
            });
            expect((await row(sub)).source_identity).toBeNull();
        });

        it('answers replaced to the attempt that replaced it, every time, and the next claim starts fresh', async () => {
            const { sub } = await scene();
            const first = await claimSubtask();
            await report(first, IDENTITY);
            await sql`update job set session_id = 'old-session' where id = ${sub}`;
            await expireLease(sql, sub);
            await lapseDeferral(sql, sub);
            const second = await claimSubtask();
            expect(await report(second, OTHER_IDENTITY)).toEqual({ result: 'ok', state: 'replaced' });
            // The answer may have been lost: the repeat must not hide it.
            expect(await report(second, OTHER_IDENTITY)).toEqual({ result: 'ok', state: 'replaced' });
            expect(await row(sub)).toMatchObject({ session_id: null, source_fingerprint: null });
            expect((await sql`select source_identity from job where id = ${sub}`)[0]).toEqual({
                source_identity: OTHER_IDENTITY,
            });
            // The driver hands the claim back; the next claim carries the new identity and no session.
            await sql`update job set status = 'queued', lease_expires_at = now(), lease_token = null where id = ${sub}`;
            await lapseDeferral(sql, sub);
            const third = await claimSubtask();
            expect(third.sourceVolume?.identity).toBe(OTHER_IDENTITY);
            expect(third.resumeSessionId).toBeNull();
            expect(await report(third, OTHER_IDENTITY)).toEqual({ result: 'ok', state: 'recorded' });
        });
    });

    describe('the fingerprint of its source', () => {
        const fingerprint = (claim: Claim, value: string) =>
            store.recordSourceFingerprint(claim.id, claim.leaseToken, value);

        it('keeps the first value of the run, a later attempt included', async () => {
            const { sub } = await scene();
            const first = await claimSubtask();
            expect(await fingerprint(first, 'a'.repeat(64))).toEqual({ result: 'ok', fingerprint: 'a'.repeat(64) });
            expect(await fingerprint(first, 'b'.repeat(64))).toEqual({ result: 'ok', fingerprint: 'a'.repeat(64) });
            await expireLease(sql, sub);
            await lapseDeferral(sql, sub);
            const second = await claimSubtask();
            expect(await fingerprint(second, 'c'.repeat(64))).toEqual({ result: 'ok', fingerprint: 'a'.repeat(64) });
        });

        it('keeps failed like any other value', async () => {
            await scene();
            const claim = await claimSubtask();
            expect(await fingerprint(claim, 'failed')).toEqual({ result: 'ok', fingerprint: 'failed' });
            expect(await fingerprint(claim, 'a'.repeat(64))).toEqual({ result: 'ok', fingerprint: 'failed' });
        });

        it('shows no field on a task that is no subtask, and unknown on a subtask that answered none', async () => {
            const { caller, sub } = await scene();
            const claim = await claimSubtask();
            await finish(claim);
            const readSub = await store.get(sub);
            expect(readSub?.sourceChanged).toBe('unknown');
            await finish(caller, { sourceChanged: 'yes' });
            const readCaller = await store.get(caller.id);
            expect(readCaller && 'sourceChanged' in readCaller).toBe(false);
        });

        it('shows what the verdict answered', async () => {
            const { sub } = await scene();
            await finish(await claimSubtask(), { sourceChanged: 'yes' });
            expect((await store.get(sub))?.sourceChanged).toBe('yes');
        });
    });

    describe('a follow-up or a retry of a subtask whose source may be gone', () => {
        const SOURCE_GONE = { name: 'SubtaskSourceGoneError' };
        /** A caller (a task, running) and its subtask, whose one run has ended. */
        async function endedSubtask() {
            const caller = await runningCaller();
            const sub = await subtaskOf(caller);
            await finish(await claimSubtask());
            const claim = { jobId: caller.id, claimSeq: caller.claimSeq };
            return { caller, sub, claim };
        }
        type Who = 'a person' | 'a task';
        const ACTS: [string, Who, (sub: string, claim: { jobId: string; claimSeq: number }) => Promise<unknown>][] = [
            ['a follow-up', 'a person', (sub) => store.createFollowUp(sub, 'more', ALICE.id)],
            [
                'a follow-up',
                'a task',
                (sub, claim) =>
                    store.createFollowUp(sub, 'more', ALICE.id, undefined, undefined, false, undefined, null, claim),
            ],
            ['a retry', 'a person', (sub) => store.createRetry(sub, ALICE.id)],
            ['a retry', 'a task', (sub, claim) => store.createRetry(sub, ALICE.id, undefined, false, claim)],
        ];
        const GONE: [string, (source: string) => Promise<unknown>][] = [
            [
                'reclaimed',
                (source) => sql`update job set worktree_reclaimed_at = now() where org_id = ${ORG} and id = ${source}`,
            ],
            [
                'a reclaim is ordered',
                (source) => sql`insert into task_reclaim (org_id, root_job_id) values (${ORG}, ${source})`,
            ],
            [
                'stamped for expiry',
                (source) =>
                    sql`insert into thread_expiry (org_id, root_job_id, unit) values (${ORG}, ${source}, 'task')`,
            ],
        ];

        it.each(ACTS)('%s by %s is accepted while the source’s files are there', async (_what, _who, act) => {
            const { sub, claim } = await endedSubtask();
            expect(await act(sub, claim)).toMatchObject({ id: expect.any(String) });
        });

        for (const [what, who, act] of ACTS) {
            it.each(GONE)(`${what} by ${who} is refused when the source’s files are %s`, async (_state, gone) => {
                const { caller, sub, claim } = await endedSubtask();
                await gone(caller.id);
                await expect(act(sub, claim)).rejects.toMatchObject(SOURCE_GONE);
                // Nothing was queued.
                expect(
                    (await sql`select 1 from job where org_id = ${ORG} and root_job_id = ${sub} and status = 'queued'`)
                        .length
                ).toBe(0);
            });
        }

        it.each(['a follow-up', 'a retry'])(
            '%s by a person takes the source root without waiting: it is tried again, then answers retryable',
            async (what) => {
                const { caller, sub } = await endedSubtask();
                let release: () => void = () => undefined;
                const held = new Promise<void>((resolve) => {
                    release = resolve;
                });
                let locked: () => void = () => undefined;
                const holding = new Promise<void>((resolve) => {
                    locked = resolve;
                });
                // A retention pass: the source's root, held while the call is made.
                const holder = sql.begin(async (tx) => {
                    await tx`select 1 from job where org_id = ${ORG} and id = ${caller.id} for update`;
                    locked();
                    await held;
                });
                await holding;
                try {
                    const act =
                        what === 'a retry'
                            ? store.createRetry(sub, ALICE.id)
                            : store.createFollowUp(sub, 'more', ALICE.id);
                    const began = Date.now();
                    const timeout = new Promise((resolve) => setTimeout(() => resolve('waited'), 6000));
                    const outcome = await Promise.race([act.catch((e: unknown) => e), timeout]);
                    expect(outcome).not.toBe('waited');
                    expect(outcome).toMatchObject({ name: 'CallerClaimError', retryable: true });
                    // A person's write is tried for about two seconds (`PERSON_TRIES`), not the few tries of a task caller.
                    expect(Date.now() - began).toBeGreaterThan(1500);
                } finally {
                    release();
                    await holder;
                }
            }
        );

        it('a follow-up and a reclaim of the source at once: the run is refused, or the files stay', async () => {
            const { caller, sub } = await endedSubtask();
            await finish(caller);
            await store.markDone(caller.id, null);
            for (let round = 0; round < 3; round += 1) {
                const [followed, reclaimed] = await Promise.allSettled([
                    store.createFollowUp(sub, 'more', ALICE.id),
                    sql.begin((tx) => reclaimSourceIfFree(tx, ORG, caller.id)),
                ]);
                const ordered = (
                    await sql`select 1 from task_reclaim where org_id = ${ORG} and root_job_id = ${caller.id}`
                ).length;
                expect(reclaimed.status).toBe('fulfilled');
                if (followed.status === 'fulfilled') {
                    // Accepted: its queued run protects the files, so no reclaim was ordered (this round or ever).
                    expect(ordered).toBe(0);
                    await sql`update job set status = 'stopped', finished_at = now() where org_id = ${ORG} and root_job_id = ${sub} and status = 'queued'`;
                } else {
                    expect((followed.reason as { name?: string }).name).toBe('SubtaskSourceGoneError');
                    expect(ordered).toBe(1);
                    break;
                }
            }
        });
    });
});
