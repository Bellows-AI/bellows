import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import type { Claim } from '../src/db/jobs/job-store-claim-types.js';
import { useTestDb } from './harness.js';
import { requirementsOf } from '../src/db/connection-bindings.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { oauthConnection } from './fixtures-connections.js';
import { expireLease } from './fixtures-jobs.js';
import { createJobStoreContext } from '../src/db/jobs/job-store-context.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

/** One store over one context, with only the slices this suite calls. */
const jobSlices = (deps: CreateJobStoreDeps) => {
    const ctx = createJobStoreContext(deps);
    return { ...claimMethods(ctx), ...threadActionMethods(ctx), ...titleMethods(ctx), ...workerMethods(ctx) };
};
type JobSlices = ReturnType<typeof jobSlices>;

/**
 * Issue 545: a task selects skills at creation; the selection lives on the root row, every claim of
 * the thread (retry, follow-up, reclaim) reads it, and the claim refuses — by name, never by value —
 * a selection whose connection the task does not carry: env names for GitHub, the selected managed
 * connection for Jira (docs/connections.md).
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const WORKER = 'worker-1';
const LEASE_SECONDS = 60;
const USER = testUser('skills-user');
const db = useTestDb({ orgs: [ORG], users: [USER], max: 8 });

const PLAIN_ENV = { PLAIN: 'plain-sentinel' };

let sql: Sql;
let plain: JobSlices;

/**
 * A store whose claim resolves exactly `env` for every job, the board's stacked env in miniature —
 * on an org holding a GitHub App installation (`githubApp`) unless told otherwise.
 */
const storeWithEnv = (env: Record<string, string>, githubApp = true): JobSlices =>
    jobSlices({ sql, orgId: ORG, env: { resolveFor: async () => ({ ...env }) }, githubApp });

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    plain = jobSlices({ sql, orgId: ORG });
});

/** The author's own managed Jira connection (097); its id is the explicit selection: a binding. */
async function jiraConnection(): Promise<string> {
    return (await oauthConnection(sql, ORG, USER.id, { account: 'agent@example.com' })).id;
}

async function queue(
    store: JobSlices,
    skills?: string[],
    connectionId?: string,
    repo: string | null = null
): Promise<string> {
    const created = await store.create('do the work', connectionId ? USER.id : null, {
        repo,
        executor: null,
        ...(skills ? { skills } : {}),
        ...(connectionId ? { connectionIds: [connectionId] } : {}),
    });
    if (typeof created === 'string') throw new Error(created);
    return created.id;
}

async function claim(store: JobSlices): Promise<Claim> {
    const claimed = (await store.claim(WORKER, LEASE_SECONDS)) as Claim | null;
    expect(claimed).not.toBeNull();
    return claimed!;
}

describe.skipIf(!enabled)('skill selection — database', () => {
    it('stores the selection on the root and hands the claim a prompt naming it', async () => {
        const store = storeWithEnv(PLAIN_ENV);
        const id = await queue(store, ['factory-jira', 'factory-gates'], await jiraConnection());
        const [row] = await sql<{ skills: string[] }[]>`select skills from job where id = ${id}`;
        expect(row?.skills).toEqual(['factory-jira', 'factory-gates']);

        const claimed = await claim(store);
        expect(claimed.skillRefusal).toBeNull();
        expect(claimed.masterPrompt).toContain('- Selected skills: factory-jira, factory-gates');
    });

    it('a task with no skills renders no line and has no refusal', async () => {
        await queue(plain);
        const claimed = await claim(plain);
        expect(claimed.skillRefusal).toBeNull();
        expect(claimed.masterPrompt).not.toContain('Selected skills');
    });

    it('a Jira skill with a live binding has no refusal', async () => {
        const store = storeWithEnv({ ATLASSIAN_SITE: 'site-sentinel' });
        await queue(store, ['factory-jira'], await jiraConnection());
        const claimed = await claim(store);
        expect(claimed.skillRefusal).toBeNull();
    });

    it('a Jira skill on a task with no connection is not claimed: a missing requirement, no refusal text', async () => {
        // ATLASSIAN_* env never stands in for a connection: the claim excludes it, spending no attempt).
        const store = storeWithEnv({ ATLASSIAN_SITE: 'site-sentinel' });
        const id = await queue(store, ['factory-jira']);
        expect(await store.claim(WORKER, LEASE_SECONDS)).toBeNull();
        expect((await requirementsOf(sql, ORG, id)).map((r) => [r.provider, r.reason])).toEqual([['jira', 'missing']]);
        const [row] = await sql<{ attempts: number }[]>`select attempts from job where id = ${id}`;
        expect(row?.attempts).toBe(0);
    });

    it('refuses the github connection on an org with no App installation, naming no value', async () => {
        // A member token cannot stand in: GitHub is the App's (docs/connections.md).
        const store = storeWithEnv({ OTHER: 'other-sentinel', GITHUB_TOKEN: 'pat-sentinel' }, false);
        await queue(store, ['factory-github']);

        const claimed = await claim(store);
        expect(claimed.skillRefusal).toContain('install the GitHub App on this organization');
        expect(claimed.skillRefusal).not.toContain('other-sentinel');
        expect(claimed.skillRefusal).not.toContain('pat-sentinel');
    });

    it('refuses the github connection on a board that resolves no environment and holds no App', async () => {
        await queue(plain, ['factory-github']);
        expect((await claim(plain)).skillRefusal).toContain('install the GitHub App');
    });

    it('selecting a skill never changes the claim env', async () => {
        const store = storeWithEnv(PLAIN_ENV);
        await queue(store);
        const without = (await claim(store)).env;
        await sql`delete from job`;
        await queue(store, ['factory-jira', 'factory-github', 'factory-gates'], await jiraConnection());
        const withSkills = (await claim(store)).env;
        expect(withSkills).toEqual(without);
        expect(withSkills).toEqual(PLAIN_ENV);
    });

    it('refuses a stored name the catalog no longer has, listing what is installed', async () => {
        const id = await queue(plain);
        await sql`update job set skills = ${sql.array(['retired-skill'])}::text[] where id = ${id}`;
        const refusal = (await claim(plain)).skillRefusal;
        expect(refusal).toContain('skill "retired-skill" is not installed');
        expect(refusal).toContain('installed: ');
    });

    it('a repo job whose root selected a name outside the board catalog claims with no refusal: the checkout holds it', async () => {
        await queue(plain, ['repo-only-skill'], undefined, 'acme/web');
        const claimed = await claim(plain);
        expect(claimed.skillRefusal).toBeNull();
        expect(claimed.masterPrompt).toContain('- Selected skills: repo-only-skill');
    });

    it('a repo job still refuses a built-in whose connection is missing, beside a repo name', async () => {
        await queue(plain, ['repo-only-skill', 'factory-github'], undefined, 'acme/web');
        const refusal = (await claim(plain)).skillRefusal;
        expect(refusal).toContain('factory-github');
        expect(refusal).not.toContain('repo-only-skill');
    });

    it('a repo-less job naming the same outside name is refused', async () => {
        await queue(plain, ['repo-only-skill']);
        expect((await claim(plain)).skillRefusal).toContain('skill "repo-only-skill" is not installed');
    });

    it('a retry keeps the root selection and sees the same refusal until the App is installed', async () => {
        const broken = storeWithEnv({}, false);
        const root = await queue(broken, ['factory-github']);
        const first = await claim(broken);
        expect(first.skillRefusal).not.toBeNull();
        await broken.complete(first.id, first.leaseToken, {
            status: 'failed',
            exitCode: null,
            output: first.skillRefusal!,
            failureKind: 'config',
        });

        const retry = await broken.createRetry(root, null);
        if (typeof retry === 'string') throw new Error(`retry refused: ${retry}`);
        const [retryRow] = await sql<{ skills: string[] }[]>`select skills from job where id = ${retry.id}`;
        // The root decides: the retry row itself carries the default, and its claim reads the root.
        expect(retryRow?.skills).toEqual([]);

        const stillBroken = await claim(broken);
        expect(stillBroken.id).toBe(retry.id);
        expect(stillBroken.skillRefusal).toContain('install the GitHub App');
        expect(stillBroken.masterPrompt).toContain('- Selected skills: factory-github');

        // The App is installed: a fresh retry now runs, with the same prompt.
        await broken.complete(stillBroken.id, stillBroken.leaseToken, {
            status: 'failed',
            exitCode: null,
            output: 'x',
            failureKind: 'config',
        });
        const fixed = storeWithEnv(PLAIN_ENV);
        const again = await fixed.createRetry(root, null);
        if (typeof again === 'string') throw new Error(`retry refused: ${again}`);
        const ok = await claim(fixed);
        expect(ok.skillRefusal).toBeNull();
        expect(ok.masterPrompt).toBe(first.masterPrompt);
    });

    it('a retry of a Jira task still sees the root’s connection, so its claim passes', async () => {
        const store = plain;
        const root = await queue(store, ['factory-jira'], await jiraConnection());
        const first = await claim(store);
        expect(first.skillRefusal).toBeNull();
        await store.complete(first.id, first.leaseToken, { status: 'failed', exitCode: 1, output: 'red' });

        const retry = await store.createRetry(root, USER.id);
        if (typeof retry === 'string') throw new Error(`retry refused: ${retry}`);
        const [counted] = await sql<{ n: number }[]>`
            select count(*)::int as n from job_connection_binding where root_job_id = ${retry.id}`;
        // Only the root carries the bindings; the retry's claim reads them from there.
        expect(counted?.n).toBe(0);
        expect((await claim(store)).skillRefusal).toBeNull();
    });

    it('a follow-up claims with the root selection', async () => {
        const store = storeWithEnv(PLAIN_ENV);
        const root = await queue(store, ['factory-gates']);
        const first = await claim(store);
        await store.session(first.id, first.leaseToken, randomUUID());
        await store.complete(first.id, first.leaseToken, { status: 'succeeded', exitCode: 0, output: 'ok' });

        const followUp = await store.createFollowUp(root, 'and also this', null);
        if (typeof followUp === 'string') throw new Error(`follow-up refused: ${followUp}`);
        const claimed = await claim(store);
        expect(claimed.id).toBe(followUp.id);
        expect(claimed.masterPrompt).toBe(first.masterPrompt);
        expect(claimed.masterPrompt).toContain('- Selected skills: factory-gates');
    });

    it('an expired-lease reclaim of the same row still carries the selection', async () => {
        const store = storeWithEnv(PLAIN_ENV);
        const id = await queue(store, ['factory-github']);
        const first = await claim(store);
        await expireLease(sql, id);

        const second = await claim(store);
        expect(second.id).toBe(id);
        expect(second.claimSeq).toBe(first.claimSeq + 1);
        expect(second.masterPrompt).toBe(first.masterPrompt);
        expect(second.masterPrompt).toContain('- Selected skills: factory-github');
    });

    it('a claimed job whose command holds a /name token gets the load-skill line, one without does not', async () => {
        const store = storeWithEnv(PLAIN_ENV);
        const withToken = await store.create('/fix the flaky test', null, { repo: null, executor: null });
        if (typeof withToken === 'string') throw new Error(withToken);
        const claimed = await claim(store);
        expect(claimed.id).toBe(withToken.id);
        expect(claimed.masterPrompt).toContain('A `/name` in the task names a skill');

        const without = await store.create('fix the flaky test', null, { repo: null, executor: null });
        if (typeof without === 'string') throw new Error(without);
        const second = await claim(store);
        expect(second.id).toBe(without.id);
        expect(second.masterPrompt).not.toContain('A `/name` in the task names a skill');
    });
});
