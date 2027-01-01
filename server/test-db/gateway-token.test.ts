import { newAgent } from './fixtures-agents.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { useTestDb } from './harness.js';
import { account, randomGithubId, testOrg } from './fixtures-accounts.js';
import { jobSlices } from './job-slices.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';
import { createAttemptOfGatewayToken } from '../src/db/attempt-of-gateway-token.js';
import type { AttemptOfGatewayToken } from '../src/db/attempt-of-gateway-token.js';
import { GATEWAY_TOKEN_PATTERN, hashGatewayToken } from '../src/db/gateway-token.js';

const enabled = Boolean(process.env.DATABASE_URL);

const ORG = testOrg();
/** A lease long enough that nothing in this suite outlives it by accident. */
const LEASE_SECONDS = 300;

const db = useTestDb({ max: 8, orgs: [ORG] });

let store: ReturnType<typeof jobSlices<[typeof claimMethods, typeof workerMethods]>>;
let attemptOfGatewayToken: AttemptOfGatewayToken;

beforeAll(() => {
    if (!enabled) return;
    store = jobSlices({ sql: db.sql, orgId: ORG }, claimMethods, workerMethods);
    attemptOfGatewayToken = createAttemptOfGatewayToken({ sql: db.sql });
});

/** The execution user of each crafted root, a member of the org. */
const executionUsers = new Map<string, string>();

/** Writes a job row in the state the case needs, straight SQL (the shape of `job-store.thread-claim.test.ts`). */
const craft = async (shape: { status?: 'queued' | 'running'; lease?: 'live' | 'expired' } = {}): Promise<string> => {
    const id = randomUUID();
    const login = `gw-${randomUUID()}`;
    const userId = await account(db.sql, randomGithubId(), login);
    await db.sql`insert into org_membership (org_id, github_login, user_id) values (${ORG}, ${login}, ${userId})`;
    await db.sql`
        insert into job (org_id, id, command, status, parent_job_id, root_job_id, created_by, execution_user_id, lease_expires_at)
        values (
            ${ORG}, ${id}, 'crafted', ${shape.status ?? 'queued'}, ${null}, ${id}, ${userId}, ${userId},
            ${shape.lease === 'live' ? db.sql`now() + interval '5 minutes'` : db.sql`now() - interval '1 second'`}
        )
    `;
    executionUsers.set(id, userId);
    return id;
};

const rowsOf = (id: string) =>
    db.sql<
        Record<string, unknown>[]
    >`select * from gateway_token where org_id = ${ORG} and job_id = ${id} order by claim_seq`;

describe.skipIf(!enabled)('gateway token', () => {
    it('creates gateway_token keyed to the org with a unique hash', async () => {
        const columns = await db.sql<{ column_name: string }[]>`
            select column_name from information_schema.columns where table_name = 'gateway_token'
        `;
        expect(columns.map((c) => c.column_name).sort()).toEqual(
            ['claim_seq', 'created_at', 'job_id', 'org_id', 'root_job_id', 'token_hash'].sort()
        );
        const indexes = await db.sql<{ indexname: string }[]>`
            select indexname from pg_indexes where tablename = 'gateway_token' and indexname = 'gateway_token_hash_uk'
        `;
        expect(indexes).toHaveLength(1);
    });

    it('stores the hash of the minted token and never the token', async () => {
        const id = await craft();
        const claim = await store.claim('w1', LEASE_SECONDS);
        expect(typeof claim?.gatewayToken).toBe('string');
        if (!claim) throw new Error('no claim');
        expect(claim.gatewayToken).toMatch(GATEWAY_TOKEN_PATTERN);

        const rows = await rowsOf(id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            claim_seq: String(claim.claimSeq),
            root_job_id: claim.rootJobId,
            token_hash: hashGatewayToken(claim.gatewayToken),
        });
        expect(Object.values(rows[0] ?? {})).not.toContain(claim.gatewayToken);
    });

    it('mints a different token for a takeover claim and keeps one row per claim sequence', async () => {
        const id = await craft({ status: 'running', lease: 'expired' });
        const first = await store.claim('w1', LEASE_SECONDS);
        expect(typeof first?.gatewayToken).toBe('string');
        if (!first) throw new Error('no claim');
        expect(first.gatewayToken).toMatch(GATEWAY_TOKEN_PATTERN);
        await db.sql`update job set lease_expires_at = now() - interval '1 second' where org_id = ${ORG} and id = ${id}`;
        const second = await store.claim('w2', LEASE_SECONDS);
        expect(typeof second?.gatewayToken).toBe('string');
        if (!second) throw new Error('no takeover claim');
        expect(second.gatewayToken).toMatch(GATEWAY_TOKEN_PATTERN);

        expect([first.claimSeq, second.claimSeq]).toEqual([1, 2]);
        expect(second.gatewayToken).not.toBe(first.gatewayToken);
        expect(await rowsOf(id)).toHaveLength(2);
    });

    it('resolves the current claim token to its attempt', async () => {
        const id = await craft();
        const claim = await store.claim('w1', LEASE_SECONDS);
        if (!claim) throw new Error('no claim');
        expect(await attemptOfGatewayToken(claim.gatewayToken)).toEqual({
            ok: true,
            orgId: ORG,
            jobId: id,
            rootJobId: id,
            repo: null,
            rootRepo: null,
            executionUserId: executionUsers.get(id) ?? null,
            claimSeq: claim.claimSeq,
            review: false,
            isReplay: false,
            readOnlyRun: false,
            agent: false,
            subtask: false,
            delegation: true,
        });
    });

    it('says whether the organization allows delegation, read with the attempt', async () => {
        const id = await craft();
        const claim = await store.claim('w1', LEASE_SECONDS);
        if (!claim) throw new Error('no claim');
        await db.sql`update organization set delegation_enabled = false where id = ${ORG}`;
        try {
            expect(await attemptOfGatewayToken(claim.gatewayToken)).toMatchObject({
                ok: true,
                jobId: id,
                delegation: false,
            });
        } finally {
            await db.sql`update organization set delegation_enabled = true where id = ${ORG}`;
        }
        expect(await attemptOfGatewayToken(claim.gatewayToken)).toMatchObject({ ok: true, delegation: true });
    });

    it('says an agent started the thread, on its first run and on a follow-up', async () => {
        const agent = await newAgent(db.sql, ORG);
        const rootId = await craft();
        const snapshot = db.sql.json(agent.snapshot as never);
        await db.sql`
            update job set agent_id = ${agent.id}, agent_snapshot = ${snapshot} where org_id = ${ORG} and id = ${rootId}
        `;
        const first = await store.claim('w1', LEASE_SECONDS);
        if (!first) throw new Error('no claim');
        expect(await attemptOfGatewayToken(first.gatewayToken)).toMatchObject({ jobId: rootId, agent: true });
        await db.sql`
            update job set status = 'succeeded', finished_at = now()
            where org_id = ${ORG} and id = ${rootId}
        `;
        const nextId = randomUUID();
        await db.sql`
            insert into job (org_id, id, command, status, parent_job_id, root_job_id, created_by, execution_user_id)
            select org_id, ${nextId}, 'more', 'queued', id, id, created_by, execution_user_id
            from job where org_id = ${ORG} and id = ${rootId}
        `;
        const next = await store.claim('w1', LEASE_SECONDS);
        if (!next) throw new Error('no claim');
        expect(await attemptOfGatewayToken(next.gatewayToken)).toMatchObject({ jobId: nextId, agent: true });
    });

    it('resolves a replay claim token with the replay scope', async () => {
        const replayId = await craft();
        await db.sql`update job set is_replay = true where org_id = ${ORG} and id = ${replayId}`;
        const replayClaim = await store.claim('w1', LEASE_SECONDS);
        if (!replayClaim) throw new Error('no claim');
        expect(await attemptOfGatewayToken(replayClaim.gatewayToken)).toMatchObject({
            ok: true,
            jobId: replayId,
            isReplay: true,
            readOnlyRun: false,
        });
        const plainId = await craft();
        const plainClaim = await store.claim('w2', LEASE_SECONDS);
        if (!plainClaim) throw new Error('no claim');
        expect(await attemptOfGatewayToken(plainClaim.gatewayToken)).toMatchObject({
            ok: true,
            jobId: plainId,
            isReplay: false,
            readOnlyRun: false,
        });
    });

    it('refuses the superseded token after a takeover and resolves the new one', async () => {
        const id = await craft({ status: 'running', lease: 'expired' });
        const first = await store.claim('w1', LEASE_SECONDS);
        await db.sql`update job set lease_expires_at = now() - interval '1 second' where org_id = ${ORG} and id = ${id}`;
        const second = await store.claim('w2', LEASE_SECONDS);
        if (!first || !second) throw new Error('no claim');
        expect(await attemptOfGatewayToken(first.gatewayToken)).toEqual({ ok: false, pending: false });
        expect(await attemptOfGatewayToken(second.gatewayToken)).toMatchObject({ ok: true, jobId: id });
    });

    it('refuses the token once the attempt settles', async () => {
        const id = await craft();
        const claim = await store.claim('w1', LEASE_SECONDS);
        if (!claim) throw new Error('no claim');
        await store.complete(id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        expect(await attemptOfGatewayToken(claim.gatewayToken)).toEqual({ ok: false, pending: false });
    });

    it('refuses the token of an attempt asked to stop', async () => {
        const id = await craft();
        const claim = await store.claim('w1', LEASE_SECONDS);
        if (!claim) throw new Error('no claim');
        await db.sql`update job set cancel_requested_at = now() where org_id = ${ORG} and id = ${id}`;
        expect(await attemptOfGatewayToken(claim.gatewayToken)).toEqual({ ok: false, pending: false });
    });

    it('answers pending for the current token while the lease has lapsed', async () => {
        const id = await craft();
        const claim = await store.claim('w1', LEASE_SECONDS);
        if (!claim) throw new Error('no claim');
        await db.sql`update job set lease_expires_at = now() - interval '1 second' where org_id = ${ORG} and id = ${id}`;
        expect(await attemptOfGatewayToken(claim.gatewayToken)).toEqual({ ok: false, pending: true });
    });

    it('refuses the token of an attempt whose execution user is no longer a member', async () => {
        const id = await craft();
        const claim = await store.claim('w1', LEASE_SECONDS);
        if (!claim) throw new Error('no claim');
        expect(await attemptOfGatewayToken(claim.gatewayToken)).toMatchObject({ ok: true, jobId: id });
        await db.sql`delete from org_membership where org_id = ${ORG} and user_id = ${executionUsers.get(id) ?? null}`;
        expect(await attemptOfGatewayToken(claim.gatewayToken)).toEqual({ ok: false, pending: false });
    });
});
