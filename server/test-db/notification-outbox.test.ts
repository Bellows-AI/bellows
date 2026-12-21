import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sql } from 'postgres';
import { RETRY_CAP_MS } from '../src/db/outbox-backoff.js';
import { createConnectorRegistry } from '../src/notifications/connector.js';
import { createWebhookConnector, type Post } from '../src/notifications/webhook.js';
import { createNotificationDeliverer, LEASE_MS } from '../src/notifications/delivery-loop.js';
import { createNotificationOutboxStore, type NotificationOutboxStore } from '../src/notifications/outbox-store.js';
import {
    createNotificationSubscriptionStore,
    type NotificationSubscriptionStore,
    type SubscriptionFields,
} from '../src/notifications/subscription-store.js';
import type { OrgRegistry, OrgRuntime } from '../src/orgs.js';
import { fakeConnector, type FakeScript } from '../test/notifications-fake-connector.js';
import type { SecretStore } from '../src/secrets/secret-store.js';
import { subscriptionSecretIdentity } from '../src/notifications/subscription-credential.js';
import { faultySecrets } from './env-secrets-harness.js';
import { createPostgresHarness } from './secrets-postgres-harness.js';
import { ORG_OWNER } from '../src/notifications/subscription-store.js';
import { useTestDb } from './harness.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { startRow } from './fixtures-jobs.js';
import { createBatchStore } from '../src/db/batches/batch-store.js';
import { batchPlan, headOf, rootOf, startBatch } from './batch-fixtures.js';
import { captureLogs } from '../test/helpers-log.js';
import { jobSlices } from './job-slices.js';
import type { CreateJobStoreDeps } from '../src/db/jobs/job-store-context.js';
import { claimMethods } from '../src/db/jobs/job-store-claim.js';
import { runControlMethods } from '../src/db/jobs/job-store-run-control.js';
import { threadActionMethods } from '../src/db/jobs/job-store-thread-actions.js';
import { titleMethods } from '../src/db/jobs/job-store-title.js';
import { workerMethods } from '../src/db/jobs/job-store-worker.js';

const jobStoreOf = (deps: CreateJobStoreDeps) =>
    jobSlices(deps, claimMethods, runControlMethods, threadActionMethods, titleMethods, workerMethods);
type JobSlices = ReturnType<typeof jobStoreOf>;

/**
 * the durable notification outbox. The settle's own transaction fans an event out to the
 * subscriptions that match it at that moment (104); a replica-safe deliverer leases the rows, sends through the
 * connector registry and settles each one on the store's injected clock.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const OTHER = testOrg();
const WORKER = 'worker-1';
const PUBLIC_URL = 'https://board.example.test';
const T0 = Date.now();
const ALICE_USER = testUser('alice');
const BOB_USER = testUser('bob');
const db = useTestDb({ max: 4, orgs: [ORG, OTHER], users: [ALICE_USER, BOB_USER] });

let sql: Sql;
let secrets: SecretStore;
let jobs: JobSlices;
let otherJobs: JobSlices;
let subs: NotificationSubscriptionStore;
let otherSubs: NotificationSubscriptionStore;
const clock = { t: T0 };

beforeAll(() => {
    if (!enabled) return;
    sql = db.sql;
    jobs = jobStoreOf({ sql, orgId: ORG });
    otherJobs = jobStoreOf({ sql, orgId: OTHER });
    secrets = onFakeStoreClock(createPostgresHarness(sql).openControlled());
    subs = createNotificationSubscriptionStore({ sql, orgId: ORG, secrets, secretLog: () => {} });
    otherSubs = createNotificationSubscriptionStore({ sql, orgId: OTHER, secrets, secretLog: () => {} });
});

beforeEach(() => {
    clock.t = T0;
});

afterEach(() => {
    vi.restoreAllMocks();
});

/**
 * The real store at its 3 s deadline with nothing real bounding it: the store's deadline timers and Date are faked
 * for exactly the span of each call (so a slow read cannot hit it), and the harness's repo withholds the
 * server-side statement_timeout (`statementBoundary`). Code outside a store call keeps its real timers.
 */
function onFakeStoreClock(store: SecretStore): SecretStore {
    let active = 0;
    const scoped =
        <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
        async (...args: A): Promise<R> => {
            if (active++ === 0) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            try {
                return await call(...args);
            } finally {
                if (--active === 0) vi.useRealTimers();
            }
        };
    return {
        issueOperationId: scoped((...args: Parameters<SecretStore['issueOperationId']>) =>
            store.issueOperationId(...args)
        ),
        create: scoped((...args: Parameters<SecretStore['create']>) => store.create(...args)),
        readActive: scoped((...args: Parameters<SecretStore['readActive']>) => store.readActive(...args)),
        replace: scoped((...args: Parameters<SecretStore['replace']>) => store.replace(...args)),
        delete: scoped((...args: Parameters<SecretStore['delete']>) => store.delete(...args)),
        reconcileOperation: scoped((...args: Parameters<SecretStore['reconcileOperation']>) =>
            store.reconcileOperation(...args)
        ),
    };
}

const outboxFor = (org = ORG): NotificationOutboxStore =>
    createNotificationOutboxStore({ sql, orgId: org, secrets, now: () => new Date(clock.t) });

const orgsOf = (stores: Record<string, NotificationOutboxStore>): Pick<OrgRegistry, 'list' | 'for'> => ({
    list: async () => Object.keys(stores).map((id) => ({ id, name: id, installationId: null })),
    for: async (id) => ({ orgId: id, notificationOutbox: stores[id] }) as unknown as OrgRuntime,
});

interface PassOptions {
    outbox?: NotificationOutboxStore;
    passBudgetMs?: number;
    sendTimeoutMs?: number;
}

/** One delivery pass for ORG on the shared test clock. */
const pass = (fake: ReturnType<typeof fakeConnector>, o: PassOptions = {}) =>
    createNotificationDeliverer({
        orgs: orgsOf({ [ORG]: o.outbox ?? outboxFor() }),
        connectors: createConnectorRegistry([fake]),
        publicUrl: PUBLIC_URL,
        now: () => clock.t,
        ...(o.passBudgetMs === undefined ? {} : { passBudgetMs: o.passBudgetMs }),
        ...(o.sendTimeoutMs === undefined ? {} : { sendTimeoutMs: o.sendTimeoutMs }),
    })();

const credential = () => `https://hook.example.test/${randomUUID()}`;

const fields = (over: Partial<SubscriptionFields> = {}): SubscriptionFields => ({
    connectorKind: 'fake',
    connectorConfig: { target: `room-${randomUUID()}` },
    eventKinds: ['task.ready', 'task.blocked', 'task.question'],
    repos: [],
    enabled: true,
    ...over,
});

interface Emit {
    store?: JobSlices;
    org?: string;
    command?: string;
    repo?: string | null;
    workflow?: string | null;
    /** The task starter (the thread root's execution_user_id). */
    user?: string | null;
}

/** Queues, claims and settles one task through the real job store; returns the job id. */
async function emit({
    store = jobs,
    org = ORG,
    command = 'ship the thing',
    repo = null,
    workflow = null,
    user = null,
}: Emit = {}): Promise<string> {
    const created = await store.create(command, user, { repo, executor: null });
    if (typeof created === 'string') throw new Error(created);
    if (workflow !== null) {
        await sql`update job set workflow_name = ${workflow} where org_id = ${org} and id = ${created.id}`;
    }
    const claim = await store.claim(WORKER, 300);
    if (claim?.id !== created.id) throw new Error('the task was not the one claimed');
    await store.complete(created.id, claim.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
    return created.id;
}

interface OutboxRow {
    event_id: string;
    subscription_id: string;
    attempts: number;
    next_attempt_at: Date | null;
    claim_token: string | null;
    claimed_until: Date | null;
    delivered_at: Date | null;
    parked_at: Date | null;
    last_error: string | null;
}

const rows = (org = ORG) =>
    sql<OutboxRow[]>`
        select event_id, subscription_id, attempts, next_attempt_at, claim_token, claimed_until, delivered_at,
               parked_at, last_error
        from notification_outbox where org_id = ${org} order by subscription_id, event_id
    `;

const rowOf = async (subscriptionId: string): Promise<OutboxRow> => {
    const found = (await rows()).filter((r) => r.subscription_id === subscriptionId);
    expect(found).toHaveLength(1);
    return found[0]!;
};

const verdict =
    (...results: unknown[]): FakeScript =>
    async () =>
        results.shift() ?? { status: 'delivered' };

describe.skipIf(!enabled)('notification outbox — fan-out at emission', () => {
    it('fans an event out to each matching enabled subscription', async () => {
        const a = await subs.create(ORG_OWNER, fields(), credential());
        const b = await subs.create(
            ORG_OWNER,
            fields({ eventKinds: ['task.ready'], repos: ['acme/api'] }),
            credential()
        );
        await emit({ repo: 'acme/api' });

        const found = await rows();

        expect(found.map((r) => r.subscription_id).sort()).toEqual([a.id, b.id].sort());
        for (const row of found) {
            expect(row).toMatchObject({
                attempts: 0,
                next_attempt_at: null,
                claim_token: null,
                claimed_until: null,
                delivered_at: null,
                parked_at: null,
                last_error: null,
            });
        }
    });

    it('does not fan out to a non-matching kind or repo, or to a null repo under a filter', async () => {
        const open = await subs.create(ORG_OWNER, fields(), credential());
        await subs.create(ORG_OWNER, fields({ eventKinds: ['task.blocked'] }), credential());
        await subs.create(ORG_OWNER, fields({ repos: ['acme/api'] }), credential());

        await emit({ repo: null, workflow: null });
        await emit({ repo: 'acme/web', workflow: 'review' });

        const found = await rows();
        expect(found).toHaveLength(2);
        expect(new Set(found.map((r) => r.subscription_id))).toEqual(new Set([open.id]));
    });

    it('fans out on the repo a filter names', async () => {
        const filtered = await subs.create(ORG_OWNER, fields({ repos: ['acme/api'] }), credential());
        await emit({ repo: 'acme/api', workflow: 'build' });
        expect((await rows()).map((r) => r.subscription_id)).toEqual([filtered.id]);
    });

    it('ignores a workflows value an older build stored: the row matches every workflow', async () => {
        const stale = await subs.create(ORG_OWNER, fields(), credential());
        await sql`update notification_subscription set workflows = '{build}' where id = ${stale.id}`;
        await emit({ repo: 'acme/web', workflow: 'review' });
        await emit({ repo: null, workflow: null });
        const found = await rows();
        expect(found).toHaveLength(2);
        expect(new Set(found.map((r) => r.subscription_id))).toEqual(new Set([stale.id]));
    });

    it('does not fan out to a disabled subscription', async () => {
        await subs.create(ORG_OWNER, fields({ enabled: false }), credential());
        await emit();
        expect(await rows()).toHaveLength(0);
    });

    it('does not fan out to another org’s subscription', async () => {
        const theirs = await otherSubs.create(ORG_OWNER, fields(), credential());
        const mine = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        expect((await rows()).map((r) => r.subscription_id)).toEqual([mine.id]);
        expect(await rows(OTHER)).toHaveLength(0);
        expect(theirs.id).not.toBe(mine.id);
    });

    it('a subscription created after the event receives nothing', async () => {
        await emit();
        await subs.create(ORG_OWNER, fields(), credential());
        const fake = fakeConnector('fake');

        await pass(fake);

        expect(await rows()).toHaveLength(0);
        expect(fake.sent).toHaveLength(0);
    });

    it('a duplicate event id fans out once', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        const gated = jobStoreOf({
            sql,
            orgId: ORG,
            plan: {
                readFor: async () => ({
                    config: null,
                    services: [],
                    revision: null,
                    error: null,
                    policy: { gates: true },
                }),
            },
        });
        const created = await gated.create('ship it', null, { repo: 'acme/web', executor: null });
        if (typeof created === 'string') throw new Error(created);
        const claim = await gated.claim(WORKER, 300);
        await gated.complete(created.id, claim!.leaseToken, {
            status: 'succeeded',
            exitCode: 0,
            output: 'ok',
            evidence: null,
        });
        const fake = fakeConnector('fake');

        await pass(fake);

        expect((await rows()).map((r) => r.subscription_id)).toEqual([sub.id]);
        expect(fake.sent.map((s) => s.event.kind)).toEqual(['task.blocked']);
    });

    it('a batch task.blocked fans out to a matching subscription in the reconcile’s transaction', async () => {
        const sub = await subs.create(ORG_OWNER, fields({ eventKinds: ['task.blocked'] }), credential());
        const batches = createBatchStore({
            sql,
            orgId: ORG,
            stop: (id, by) => jobs.stop(id, by),
            close: (id, by) => jobs.markDone(id, by),
        });
        const task = {
            key: 'a',
            objective: 'do a',
            acceptance: 'a works',
            verification: 'npm test',
            completion: { kind: 'accepted', condition: 'reviewed' },
        };
        const id = await startBatch(
            batches,
            batchPlan('Fan out', [{ key: 'one', tasks: [task] }], { infraRetries: 0 }),
            ALICE_USER.id
        );
        await batches.reconcile(id);
        const root = await rootOf(batches, id, 'a');
        const head = await headOf(sql, root);
        await startRow(sql, head.id);
        await sql`update job set status = 'dead', finished_at = now(), lease_token = null where id = ${head.id}`;
        expect(await rows()).toHaveLength(0);

        await batches.reconcile(id);
        const [event] = await sql<{ id: string }[]>`
            select id from notification_event where org_id = ${ORG} and root_job_id = ${root} and kind = 'task.blocked'
        `;
        expect(event).toBeDefined();
        expect(await rows()).toMatchObject([{ event_id: event!.id, subscription_id: sub.id }]);
    });

    it('deleting a subscription removes its pending rows', async () => {
        const gone = await subs.create(ORG_OWNER, fields(), credential());
        const kept = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        expect(await rows()).toHaveLength(2);

        expect(await subs.remove(ORG_OWNER, gone.id)).toBe(true);

        expect((await rows()).map((r) => r.subscription_id)).toEqual([kept.id]);
    });
});

describe.skipIf(!enabled)('notification outbox — delivery', () => {
    it('delivers a settled task’s event through the fake connector to a matching enabled subscription only', async () => {
        const target = `room-${randomUUID()}`;
        const match = await subs.create(
            ORG_OWNER,
            fields({ connectorConfig: { target }, eventKinds: ['task.ready'] }),
            credential()
        );
        await subs.create(ORG_OWNER, fields({ eventKinds: ['task.blocked'] }), credential());
        await subs.create(ORG_OWNER, fields({ enabled: false }), credential());
        const id = await emit({ command: 'ship the thing\nmore detail' });
        const fake = fakeConnector('fake');

        await pass(fake);

        expect(fake.sent).toHaveLength(1);
        expect(fake.sent[0]).toMatchObject({
            config: { target },
            event: {
                kind: 'task.ready',
                orgId: ORG,
                jobId: id,
                title: 'ship the thing',
                prUrl: null,
                link: new URL(`/tasks/${id}`, PUBLIC_URL).toString(),
            },
        });
        const row = await rowOf(match.id);
        expect(row.delivered_at).toEqual(new Date(clock.t));
        expect(row).toMatchObject({ claim_token: null, claimed_until: null, last_error: null });
    });

    it('a delivered row is not sent again', async () => {
        await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        const fake = fakeConnector('fake');
        await pass(fake);
        clock.t += LEASE_MS * 2;
        await pass(fake);
        expect(fake.sent).toHaveLength(1);
    });

    it('a trigger-inserted row is due on the store’s clock', async () => {
        await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        const epoch = createNotificationOutboxStore({ sql, orgId: ORG, secrets, now: () => new Date(0) });

        const lease = await epoch.lease(10, LEASE_MS);

        expect(lease?.items).toHaveLength(1);
    });

    it('two replicas lease disjoint rows', async () => {
        await subs.create(ORG_OWNER, fields(), credential());
        for (let i = 0; i < 4; i++) await emit({ command: `task ${i}` });

        const [a, b] = await Promise.all([outboxFor().lease(2, LEASE_MS), outboxFor().lease(2, LEASE_MS)]);

        const ids = [...(a?.items ?? []), ...(b?.items ?? [])].map((i) => `${i.eventId}/${i.subscriptionId}`);
        expect(ids).toHaveLength(4);
        expect(new Set(ids).size).toBe(4);
        expect(a?.token).not.toBe(b?.token);
    });

    it('two concurrent delivery passes post each row once', async () => {
        await subs.create(ORG_OWNER, fields(), credential());
        for (let i = 0; i < 4; i++) await emit({ command: `task ${i}` });
        // Barrier, not a delay: no send starts until both passes have taken their first lease.
        let leased = 0;
        let bothLeased!: () => void;
        const barrier = new Promise<void>((resolve) => {
            bothLeased = resolve;
        });
        const watched = (): NotificationOutboxStore => {
            const store = outboxFor();
            return {
                ...store,
                lease: async (...args) => {
                    const got = await store.lease(...args);
                    if (++leased === 2) bothLeased();
                    return got;
                },
            };
        };
        const fake = fakeConnector('fake', async (event) => {
            await barrier;
            return { status: 'delivered', externalId: event.id };
        });

        await Promise.all([pass(fake, { outbox: watched() }), pass(fake, { outbox: watched() })]);

        expect(fake.sent.map((s) => s.event.id).sort()).toEqual([...new Set(fake.sent.map((s) => s.event.id))].sort());
        expect(fake.sent).toHaveLength(4);
        expect((await rows()).every((r) => r.delivered_at !== null)).toBe(true);
    });

    it('a row leased by a lost replica resumes after its lease lapses', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        const lost = outboxFor();
        const lease = await lost.lease(10, LEASE_MS);
        expect(lease?.items).toHaveLength(1);
        const fake = fakeConnector('fake');

        clock.t = T0 + 1000;
        await pass(fake);
        expect(fake.sent).toHaveLength(0);

        clock.t = T0 + LEASE_MS + 1;
        await pass(fake);
        expect(fake.sent).toHaveLength(1);
        expect((await rowOf(sub.id)).delivered_at).not.toBeNull();
    });

    it('a lapsed replica’s late settle changes nothing', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        const lost = outboxFor();
        const lease = await lost.lease(10, LEASE_MS);
        const item = lease!.items[0]!;
        const key = { eventId: item.eventId, subscriptionId: item.subscriptionId };
        clock.t = T0 + LEASE_MS + 1;
        await pass(fakeConnector('fake'));
        const before = await rowOf(sub.id);

        await lost.settle(lease!.token, key, { status: 'retryable', reason: 'transport' });
        await lost.settle(lease!.token, key, { status: 'permanent', reason: 'destination-refused' });
        await lost.release(lease!.token);

        expect(await rowOf(sub.id)).toEqual(before);
        expect(before.delivered_at).not.toBeNull();
    });
});

describe.skipIf(!enabled)('notification outbox — retry and park', () => {
    it('a retryable send backs off and then delivers', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        const fake = fakeConnector('fake', verdict({ status: 'retryable', reason: 'transport' }));

        await pass(fake);
        expect(await rowOf(sub.id)).toMatchObject({ attempts: 1, last_error: 'transport', delivered_at: null });
        expect((await rowOf(sub.id)).next_attempt_at).toEqual(new Date(T0 + 30_000));

        clock.t = T0 + 29_000;
        await pass(fake);
        expect(fake.sent).toHaveLength(1);

        clock.t = T0 + 30_000;
        await pass(fake);
        expect(fake.sent).toHaveLength(2);
        expect(await rowOf(sub.id)).toMatchObject({ attempts: 1, last_error: null });
        expect((await rowOf(sub.id)).delivered_at).toEqual(new Date(clock.t));
    });

    it('retryAfterMs beyond the backoff is honoured and capped', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        const fake = fakeConnector(
            'fake',
            verdict(
                { status: 'retryable', reason: 'rate-limited', retryAfterMs: 120_000 },
                { status: 'retryable', reason: 'rate-limited', retryAfterMs: 10 * RETRY_CAP_MS }
            )
        );

        await pass(fake);
        expect((await rowOf(sub.id)).next_attempt_at).toEqual(new Date(T0 + 120_000));

        clock.t = T0 + 120_000;
        await pass(fake);
        expect((await rowOf(sub.id)).next_attempt_at).toEqual(new Date(clock.t + RETRY_CAP_MS));
    });

    it('a timed-out send is retryable, never delivered or parked', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        // The send deadline is a controlled signal, not a clock: the pass derives it from `AbortSignal.timeout(n)`, and
        // only the sentinel `n` is intercepted (below the pass budget, which clamps it). The connector aborts it once
        // the send is entered, so the credential read, which shares that signal, can never lose a race to it.
        const SENTINEL_MS = 7_777;
        const sendDeadline = new AbortController();
        const realTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeouts: number[] = [];
        vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
            timeouts.push(ms);
            return ms === SENTINEL_MS ? sendDeadline.signal : realTimeout(ms);
        });
        const fake = fakeConnector(
            'fake',
            (_event, _config, signal) =>
                new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', reject);
                    sendDeadline.abort();
                })
        );

        await pass(fake, { sendTimeoutMs: SENTINEL_MS });

        expect(timeouts).toContain(SENTINEL_MS);

        expect(await rowOf(sub.id)).toMatchObject({
            attempts: 1,
            last_error: 'aborted',
            delivered_at: null,
            parked_at: null,
        });
    });

    it('a throwing connector retries', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        const fake = fakeConnector('fake', async () => {
            throw new Error('boom');
        });

        await pass(fake);

        expect(await rowOf(sub.id)).toMatchObject({ attempts: 1, last_error: 'connector-threw', parked_at: null });
    });

    it('a permanent verdict parks the row and logs it without the config', async () => {
        const target = `room-${randomUUID()}`;
        const sub = await subs.create(ORG_OWNER, fields({ connectorConfig: { target } }), credential());
        await emit();
        const captured = captureLogs();
        const fake = fakeConnector('fake', verdict({ status: 'permanent', reason: 'destination-refused' }));

        await pass(fake);

        const row = await rowOf(sub.id);
        expect(row).toMatchObject({ attempts: 1, last_error: 'destination-refused', claim_token: null });
        expect(row.parked_at).toEqual(new Date(T0));
        clock.t = T0 + RETRY_CAP_MS;
        await pass(fake);
        expect(fake.sent).toHaveLength(1);
        expect(captured.of('notifications')).toHaveLength(1);
        const line = JSON.stringify(captured.emitted());
        captured.stop();
        for (const part of [ORG, row.event_id, sub.id, 'destination-refused']) expect(line).toContain(part);
        expect(line).not.toContain(target);
    });

    it('a subscription disabled after enqueue is parked, not sent, and not replayed on re-enable', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        await subs.update(ORG_OWNER, sub.id, fields({ enabled: false }), null);
        const fake = fakeConnector('fake');

        await pass(fake);

        expect(fake.sent).toHaveLength(0);
        expect(await rowOf(sub.id)).toMatchObject({ last_error: 'subscription-disabled', claim_token: null });
        expect((await rowOf(sub.id)).parked_at).toEqual(new Date(T0));

        await subs.update(ORG_OWNER, sub.id, fields({ enabled: true }), null);
        clock.t = T0 + RETRY_CAP_MS;
        await pass(fake);
        expect(fake.sent).toHaveLength(0);
    });

    it('a disabled subscription’s rows do not stop other subscriptions’ rows in the same lease', async () => {
        const off = await subs.create(ORG_OWNER, fields(), credential());
        const on = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        await subs.update(ORG_OWNER, off.id, fields({ enabled: false }), null);
        const store = outboxFor();

        const lease = await store.lease(1, LEASE_MS);

        expect(lease).not.toBeNull();
        const second = await store.lease(10, LEASE_MS);
        const sent = [...(lease?.items ?? []), ...(second?.items ?? [])].map((i) => i.subscriptionId);
        expect(sent).toEqual([on.id]);
    });

    it('a subscription’s config edited after enqueue is sent with the new config', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        const target = `room-${randomUUID()}`;
        await subs.update(ORG_OWNER, sub.id, fields({ connectorConfig: { target } }), null);
        const fake = fakeConnector('fake');

        await pass(fake);

        expect(fake.sent.map((s) => s.config)).toEqual([{ target }]);
    });
});

describe.skipIf(!enabled)('notification outbox — pass bounds and scope', () => {
    it('a pass past its deadline releases the leased rows it did not send', async () => {
        await subs.create(ORG_OWNER, fields(), credential());
        for (let i = 0; i < 3; i++) await emit({ command: `task ${i}` });
        let slow = true;
        const fake = fakeConnector('fake', async (event) => {
            if (slow) clock.t += 31_000;
            slow = false;
            return { status: 'delivered', externalId: event.id };
        });

        await pass(fake, { passBudgetMs: 30_000 });

        expect(fake.sent).toHaveLength(1);
        const found = await rows();
        expect(found.filter((r) => r.delivered_at !== null)).toHaveLength(1);
        const unsent = found.filter((r) => r.delivered_at === null);
        expect(unsent).toHaveLength(2);
        for (const row of unsent) expect(row).toMatchObject({ claim_token: null, claimed_until: null, attempts: 0 });

        await pass(fake);
        expect(fake.sent).toHaveLength(3);
    });

    it('an org’s store never leases another org’s rows', async () => {
        await subs.create(ORG_OWNER, fields(), credential());
        await otherSubs.create(ORG_OWNER, fields(), credential());
        await emit();
        await emit({ store: otherJobs, org: OTHER });

        const mine = await outboxFor(ORG).lease(10, LEASE_MS);
        const theirs = await outboxFor(OTHER).lease(10, LEASE_MS);

        expect(mine?.items.map((i) => i.event.orgId)).toEqual([ORG]);
        expect(theirs?.items.map((i) => i.event.orgId)).toEqual([OTHER]);
    });

    it('a lease with nothing due answers null', async () => {
        expect(await outboxFor().lease(10, LEASE_MS)).toBeNull();
    });
});

describe.skipIf(!enabled)('notification outbox — credential', () => {
    /** A subscription, one emitted event and its leased item. */
    async function leased(value = credential()) {
        const sub = await subs.create(ORG_OWNER, fields(), value);
        await emit();
        const outbox = outboxFor();
        const lease = await outbox.lease(10, LEASE_MS);
        const item = lease?.items.find((i) => i.subscriptionId === sub.id);
        if (!item) throw new Error('the subscription was not leased');
        const [row] = await sql<{ secret_ref: string; secret_version: string }[]>`
            select secret_ref, secret_version from notification_subscription where org_id = ${ORG} and id = ${sub.id}
        `;
        return { sub, outbox, lease: lease!, item, row: row!, value };
    }
    const live = () => new AbortController().signal;

    it('lease carries the subscription’s ref and version', async () => {
        const { item, row } = await leased();

        expect(item.target.credential).toEqual({ ref: row.secret_ref, version: row.secret_version });
    });

    it('credentialOf returns the value', async () => {
        const { outbox, item, value } = await leased();

        expect(await outbox.credentialOf(item, live())).toBe(value);
    });

    it('credentialOf returns null on not-found, identity-mismatch, version-mismatch, a throw, and a hang past the signal', async () => {
        const { sub, outbox, item, row } = await leased();
        const cases: Array<[string, NotificationOutboxStore, typeof item]> = [
            ['identity-mismatch', outbox, { ...item, subscriptionId: randomUUID() }],
            [
                'version-mismatch',
                outbox,
                { ...item, target: { ...item.target, credential: { ref: row.secret_ref, version: 'other-version' } } },
            ],
            [
                'throw',
                createNotificationOutboxStore({
                    sql,
                    orgId: ORG,
                    secrets: faultySecrets(secrets, {
                        readActive: async () => {
                            throw new Error('secret store down');
                        },
                    }),
                }),
                item,
            ],
            ['wrong org', outboxFor(OTHER), item],
        ];
        for (const [label, store, target] of cases) {
            expect(await store.credentialOf(target, live()), label).toBeNull();
        }

        // The read really hangs until the signal cuts it: pending after the hung read is entered, null once aborted.
        const cut = new AbortController();
        let entered!: () => void;
        const readEntered = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const hanging = createNotificationOutboxStore({
            sql,
            orgId: ORG,
            secrets: faultySecrets(secrets, {
                readActive: () => {
                    entered();
                    return new Promise(() => {});
                },
            }),
        });
        const pending = hanging.credentialOf(item, cut.signal);
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await readEntered;
        await new Promise((resolve) => setImmediate(resolve));
        expect(settled, 'the read returned before the signal was aborted').toBe(false);
        cut.abort();
        let guard: NodeJS.Timeout | undefined;
        const result = await Promise.race([
            pending,
            new Promise<never>((_resolve, reject) => {
                guard = setTimeout(() => reject(new Error('hanging read was not cut by the signal')), 15_000);
            }),
        ]).finally(() => clearTimeout(guard));
        expect(result).toBeNull();

        // not-found: the record is deleted behind the row's back.
        const deleted = await secrets.delete({
            identity: subscriptionSecretIdentity(ORG, sub.id, null),
            ref: row.secret_ref as never,
            expectedVersion: row.secret_version as never,
            operationId: await secrets.issueOperationId(),
        });
        expect(deleted.ok).toBe(true);
        expect(await outbox.credentialOf(item, live())).toBeNull();
    });

    it('a delivery whose credential is unavailable is retryable, never parked, never sent', async () => {
        const sub = await subs.create(ORG_OWNER, fields(), credential());
        await emit();
        const [row] = await sql<{ secret_ref: string; secret_version: string }[]>`
            select secret_ref, secret_version from notification_subscription where org_id = ${ORG} and id = ${sub.id}
        `;
        await secrets.delete({
            identity: subscriptionSecretIdentity(ORG, sub.id, null),
            ref: row!.secret_ref as never,
            expectedVersion: row!.secret_version as never,
            operationId: await secrets.issueOperationId(),
        });
        const fake = fakeConnector('fake');

        await pass(fake);

        expect(fake.sent).toEqual([]);
        expect(await rowOf(sub.id)).toMatchObject({
            parked_at: null,
            delivered_at: null,
            attempts: 1,
            last_error: 'credential-unavailable',
            claim_token: null,
        });
    });

    it('the credential the subscription holds reaches the connector, and a rotation applies to the next send', async () => {
        const first = credential();
        const sub = await subs.create(ORG_OWNER, fields(), first);
        await emit();
        const fake = fakeConnector('fake');
        await pass(fake);
        expect(fake.sent.map((s) => s.credential)).toEqual([first]);

        const second = credential();
        await subs.update(ORG_OWNER, sub.id, fields(), second);
        await emit({ command: 'another one' });
        await pass(fake);
        expect(fake.sent.map((s) => s.credential)).toEqual([first, second]);
    });
});

const ALICE = ALICE_USER.id;
const BOB = BOB_USER.id;
const owner = (userId: string) => ({ kind: 'user', userId }) as const;

describe.skipIf(!enabled)('notification outbox — personal subscriptions', () => {
    beforeEach(async () => {
        if (!enabled) return;
        await sql`delete from notification_subscription where org_id = ${ORG}`;
        for (const user of [ALICE, BOB]) {
            await sql`
                insert into org_membership (org_id, github_login, user_id, claimed_at)
                values (${ORG}, ${`m-${user.slice(0, 8)}`}, ${user}, now())
                on conflict do nothing
            `;
        }
    });

    const targets = async () => (await rows()).map((r) => r.subscription_id).sort();

    it('a personal subscription receives task.ready of a task its user started', async () => {
        const mine = await subs.create(owner(ALICE), fields({ eventKinds: ['task.ready'] }), credential());
        await emit({ user: ALICE });
        expect(await targets()).toEqual([mine.id]);
    });

    it('a personal subscription receives task.blocked and task.question of its user’s task', async () => {
        const mine = await subs.create(
            owner(ALICE),
            fields({ eventKinds: ['task.blocked', 'task.question'] }),
            credential()
        );
        const root = await emit({ user: ALICE });
        for (const kind of ['task.blocked', 'task.question']) {
            const [event] = await sql<{ id: string }[]>`
                insert into notification_event (org_id, id, kind, job_id, root_job_id, command, occurred_at)
                values (${ORG}, ${randomUUID()}, ${kind}, ${root}, ${root}, 'task', now()) returning id
            `;
            await sql`select notification_event_fan_out(${ORG}, ${event!.id})`;
        }
        const found = await rows();
        expect(found).toHaveLength(2);
        expect(new Set(found.map((r) => r.subscription_id))).toEqual(new Set([mine.id]));
    });

    it('a personal subscription does not receive another member’s task events', async () => {
        await subs.create(owner(ALICE), fields(), credential());
        await emit({ user: BOB });
        await emit({ user: null });
        expect(await rows()).toHaveLength(0);
    });

    it('a personal subscription receives task.admin_action where its user is the actor or the author', async () => {
        const asActor = await subs.create(owner(ALICE), fields({ eventKinds: ['task.admin_action'] }), credential());
        const asAuthor = await subs.create(owner(BOB), fields({ eventKinds: ['task.admin_action'] }), credential());
        const root = await emit({ user: BOB });
        const [event] = await sql<{ id: string }[]>`
            insert into notification_event
                (org_id, id, kind, job_id, root_job_id, command, action, actor_user_id, actor_login,
                 author_user_id, author_login, occurred_at)
            values (${ORG}, ${randomUUID()}, 'task.admin_action', ${root}, ${root}, 'task', 'follow-up', ${ALICE}, 'alice',
                    ${BOB}, 'bob', now())
            returning id
        `;
        await sql`select notification_event_fan_out(${ORG}, ${event!.id})`;
        expect(await targets()).toEqual([asActor.id, asAuthor.id].sort());
    });

    it('a personal subscription respects event kind and repo filters like an org row', async () => {
        await subs.create(owner(ALICE), fields({ eventKinds: ['task.blocked'] }), credential());
        await subs.create(owner(ALICE), fields({ repos: ['acme/other'] }), credential());
        const ok = await subs.create(owner(ALICE), fields({ repos: ['acme/api'] }), credential());
        await emit({ user: ALICE, repo: 'acme/api', workflow: 'build' });
        expect(await targets()).toEqual([ok.id]);
    });

    it('a personal subscription stops matching once its user’s membership is removed, and the row is kept', async () => {
        const mine = await subs.create(owner(ALICE), fields(), credential());
        await sql`delete from org_membership where org_id = ${ORG} and user_id = ${ALICE}`;
        await emit({ user: ALICE });
        expect(await rows()).toHaveLength(0);
        expect((await subs.list(owner(ALICE))).map((s) => s.id)).toEqual([mine.id]);
    });

    it('an org subscription still receives every matching event', async () => {
        const org = await subs.create(ORG_OWNER, fields(), credential());
        await subs.create(owner(ALICE), fields(), credential());
        await emit({ user: BOB });
        expect(await targets()).toEqual([org.id]);
    });

    it('a disabled personal subscription receives nothing', async () => {
        await subs.create(owner(ALICE), fields({ enabled: false }), credential());
        await emit({ user: ALICE });
        expect(await rows()).toHaveLength(0);
    });

    it('a personal lease delivers with the credential read under the user identity', async () => {
        const secret = credential();
        const mine = await subs.create(owner(ALICE), fields(), secret);
        await emit({ user: ALICE });
        const fake = fakeConnector('fake');
        await pass(fake);
        expect(fake.sent).toHaveLength(1);
        expect(fake.sent[0]?.credential).toBe(secret);
        expect((await rowOf(mine.id)).delivered_at).not.toBeNull();
    });
});

type ReplayEnd = 'succeeded' | 'failed' | 'dead' | 'stopped';

interface ReplayEventRow {
    id: string;
    job_id: string;
    replay_source_id: string | null;
    replay_status: string | null;
    replay_start_exact: boolean | null;
}

const replayEvents = (jobId: string) =>
    sql<ReplayEventRow[]>`
        select id, job_id, replay_source_id, replay_status, replay_start_exact from notification_event
        where org_id = ${ORG} and job_id = ${jobId} and kind = 'replay.finished'
    `;

const kindsOf = async (jobId: string) =>
    (await sql<{ kind: string }[]>`select kind from notification_event where org_id = ${ORG} and job_id = ${jobId}`)
        .map((r) => r.kind)
        .sort();

/** A queued job of `ORG` that never runs: a replay's source, stopped so no claim takes it. */
async function idleSource(): Promise<string> {
    const created = await jobs.create('the source', null, { repo: null, executor: null });
    if (typeof created === 'string') throw new Error(created);
    await sql`update job set status = 'stopped' where org_id = ${ORG} and id = ${created.id}`;
    return created.id;
}

/** Queues and claims a replay root of `ORG` the way a created replay is marked; leaves it running. */
async function runningReplay(
    sourceId: string | null,
    { startExact = true, user = null }: { startExact?: boolean | null; user?: string | null } = {}
): Promise<{ id: string; leaseToken: string }> {
    const created = await jobs.create('replay the source', user, { repo: null, executor: null });
    if (typeof created === 'string') throw new Error(created);
    const exact = startExact;
    await sql`
        update job set is_replay = true, replay_of = ${sourceId},
                       replay_start_revision = ${exact === null ? null : 'abc123'}, replay_start_exact = ${exact}
        where org_id = ${ORG} and id = ${created.id}
    `;
    const claim = await jobs.claim(WORKER, 300);
    if (claim?.id !== created.id) throw new Error('the replay was not the one claimed');
    return { id: created.id, leaseToken: claim.leaseToken };
}

/** Moves a running job to a terminal status the way each status is reached. */
async function end(job: { id: string; leaseToken: string }, status: ReplayEnd): Promise<void> {
    if (status === 'succeeded' || status === 'failed') {
        await jobs.complete(job.id, job.leaseToken, { status, exitCode: status === 'failed' ? 1 : 0, output: 'done' });
        return;
    }
    await sql`update job set status = ${status} where org_id = ${ORG} and id = ${job.id}`;
}

describe.skipIf(!enabled)('notification outbox — replay.finished', () => {
    beforeEach(async () => {
        if (!enabled) return;
        await sql`delete from notification_subscription where org_id = ${ORG}`;
    });

    it('a replay root settle writes one replay.finished event', async () => {
        const source = await idleSource();
        const replay = await runningReplay(source, { startExact: true });
        const [replyBefore] = await sql<{ n: number }[]>`select count(*)::int as n from agent_reply`;
        await end(replay, 'succeeded');
        expect(await replayEvents(replay.id)).toMatchObject([
            { replay_source_id: source, replay_status: 'succeeded', replay_start_exact: true },
        ]);
        expect(await kindsOf(replay.id)).toEqual(['replay.finished']);
        const [replyAfter] = await sql<{ n: number }[]>`select count(*)::int as n from agent_reply`;
        expect(replyAfter!.n).toBe(replyBefore!.n);
    });

    it('replay.finished carries each terminal status, a null source after deletion and is written once', async () => {
        const source = await idleSource();
        const succeeded = await runningReplay(source);
        await end(succeeded, 'succeeded');
        for (const status of ['failed', 'dead', 'stopped'] as const) {
            const replay = await runningReplay(source, { startExact: null });
            await end(replay, status);
            expect(await replayEvents(replay.id)).toMatchObject([
                { replay_source_id: source, replay_status: status, replay_start_exact: false },
            ]);
        }
        const orphan = await idleSource();
        const replay = await runningReplay(orphan);
        await sql`delete from job where org_id = ${ORG} and id = ${orphan}`;
        await end(replay, 'failed');
        expect(await replayEvents(replay.id)).toMatchObject([{ replay_source_id: null, replay_status: 'failed' }]);

        await sql.begin(async (tx) => {
            await tx`select set_config('factory.policy_refusal', ${succeeded.id}, true)`;
            await tx`update job set status = 'failed' where org_id = ${ORG} and id = ${succeeded.id}`;
        });
        expect(await replayEvents(succeeded.id)).toMatchObject([{ replay_status: 'succeeded' }]);
    });

    it('replay.finished is written for a replay root only', async () => {
        const normal = await emit();
        const root = await runningReplay(null);
        await end(root, 'succeeded');
        const rootRow = await replayEvents(root.id);
        expect(rootRow).toHaveLength(1);

        const reviewer = await jobs.create('review the replay', null, { repo: null, executor: null });
        if (typeof reviewer === 'string') throw new Error(reviewer);
        await sql`
            update job set is_replay = true, review_of = ${root.id}, review_key = 'k', review_profile = 'p',
                           review_spec = '{}'::jsonb, review_revision = 'r', review_ref = 'ref'
            where org_id = ${ORG} and id = ${reviewer.id}
        `;
        await sql`update job set status = 'running' where org_id = ${ORG} and id = ${reviewer.id}`;
        await sql`update job set status = 'succeeded' where org_id = ${ORG} and id = ${reviewer.id}`;

        const child = await runningReplay(null);
        const [childRow] = await sql<{ id: string }[]>`
            insert into job (org_id, id, command, status, root_job_id, is_replay)
            select org_id, ${randomUUID()}, 'a step', 'running', ${child.id}, true from job
            where org_id = ${ORG} and id = ${child.id} returning id
        `;
        await sql`update job set status = 'succeeded' where org_id = ${ORG} and id = ${childRow!.id}`;

        for (const id of [normal, reviewer.id, childRow!.id]) expect(await replayEvents(id)).toHaveLength(0);
    });

    it('replay.finished fans out to the organization subscription that holds it only', async () => {
        for (const user of [ALICE_USER.id]) {
            await sql`
                insert into org_membership (org_id, github_login, user_id, claimed_at)
                values (${ORG}, ${`m-${user.slice(0, 8)}`}, ${user}, now()) on conflict do nothing
            `;
        }
        const hook = await subs.create(
            ORG_OWNER,
            fields({ connectorKind: 'webhook', connectorConfig: {}, eventKinds: ['replay.finished'] }),
            credential()
        );
        await subs.create(ORG_OWNER, fields({ eventKinds: ['task.ready'] }), credential());
        await subs.create(
            ORG_OWNER,
            fields({ connectorKind: 'webhook', connectorConfig: {}, eventKinds: ['replay.finished'], enabled: false }),
            credential()
        );
        await subs.create(
            { kind: 'user', userId: ALICE_USER.id },
            fields({ eventKinds: ['replay.finished'] }),
            credential()
        );

        const replay = await runningReplay(null, { user: ALICE_USER.id });
        await end(replay, 'succeeded');

        expect((await rows()).map((r) => r.subscription_id)).toEqual([hook.id]);
        expect(await kindsOf(replay.id)).toEqual(['replay.finished']);
    });

    it('a leased replay.finished item carries the replay fields', async () => {
        await subs.create(
            ORG_OWNER,
            fields({ connectorKind: 'webhook', connectorConfig: {}, eventKinds: ['replay.finished'] }),
            credential()
        );
        const source = await idleSource();
        const replay = await runningReplay(source, { startExact: true });
        await end(replay, 'failed');
        const lease = await outboxFor().lease(10, LEASE_MS);
        expect(lease?.items).toHaveLength(1);
        expect(lease!.items[0]!.event).toMatchObject({
            kind: 'replay.finished',
            jobId: replay.id,
            replay: { sourceId: source, status: 'failed', startExact: true },
        });
    });

    it('a replay.finished webhook send is retried until delivered with a stable delivery id', async () => {
        const hook = await subs.create(
            ORG_OWNER,
            fields({ connectorKind: 'webhook', connectorConfig: {}, eventKinds: ['replay.finished'] }),
            credential()
        );
        const deliveries: string[] = [];
        const answers = [503, 204];
        const post: Post = async (_url, _address, headers) => {
            deliveries.push(headers['x-factory-delivery']!);
            return { status: answers.shift() ?? 204, headers: new Headers() };
        };
        const registry = createConnectorRegistry([
            createWebhookConnector({ resolve: async () => ['93.184.216.34'], post }),
        ]);
        const outbox = outboxFor();
        const run = () =>
            createNotificationDeliverer({
                orgs: orgsOf({ [ORG]: outbox }),
                connectors: registry,
                publicUrl: PUBLIC_URL,
                now: () => clock.t,
            })();

        const replay = await runningReplay(null);
        await end(replay, 'succeeded');
        await run();
        const retried = await rowOf(hook.id);
        expect(retried.delivered_at).toBeNull();
        expect(retried.next_attempt_at).not.toBeNull();

        clock.t = retried.next_attempt_at!.getTime() + 1;
        await run();
        expect((await rowOf(hook.id)).delivered_at).not.toBeNull();
        expect(deliveries).toHaveLength(2);
        expect(new Set(deliveries).size).toBe(1);
    });
});
