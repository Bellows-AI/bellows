import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Sql } from 'postgres';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createFilesystemStore } from '../src/artifacts/fs-store.js';
import type { ObjectStore } from '../src/artifacts/object-store.js';
import { createAttachmentCollector, SECOND_DELETE_AFTER_MS } from '../src/attachments/attachment-collector.js';
import { createAttachmentRows } from '../src/attachments/attachment-rows.js';
import {
    AttachmentGoneError,
    AttachmentUnavailableError,
    attachmentKey,
    createAttachmentStore,
} from '../src/attachments/attachment-store.js';
import { testOrg, testUser } from './fixtures-accounts.js';
import { useTestDb } from './harness.js';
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
 * The attachment collector (docs/persistence.md): expiry of abandoned drafts, reconcile of `bound` files whose job is
 * gone, and the object delete that follows a committed `deleting`, on a real database and a filesystem object store.
 */
const enabled = Boolean(process.env.DATABASE_URL);
const ORG = testOrg();
const ALICE = testUser('collector-alice');
const PREFIX = 'test/';
const TTL_HOURS = 24;
const RACE_ROUNDS = 25;

const db = useTestDb({ orgs: [ORG], users: [ALICE], max: 8 });
let sql: Sql;
let objects: ObjectStore;
let store: JobSlices;

beforeAll(async () => {
    if (!enabled) return;
    sql = db.sql;
    objects = createFilesystemStore(await mkdtemp(join(tmpdir(), 'attachment-collector-')));
    store = jobSlices({ sql, orgId: ORG });
});

const collectorOf = (over: Partial<ObjectStore> = {}, graceMs = 0, prefix = PREFIX) =>
    createAttachmentCollector({
        sql,
        ready: Promise.resolve(),
        objects: { ...objects, ...over } as ObjectStore,
        prefix,
        draftTtlHours: TTL_HOURS,
        graceMs,
    });

/** One attachment row with its object written, `ageHours` old. */
const file = async (state: string, ageHours = 0, org = ORG): Promise<{ id: string; key: string }> => {
    const id = randomUUID();
    const key = attachmentKey(PREFIX, org, id);
    await objects.put(key, new TextEncoder().encode('body'));
    await sql`
        insert into input_attachment (org_id, id, uploader_id, name, media_type, size_bytes, sha256, object_key, state, created_at)
        values (${org}, ${id}, ${ALICE.id}, 'a.txt', 'text/plain', 4, ${randomUUID()}, ${key}, ${state},
                now() - make_interval(hours => ${ageHours}))
    `;
    return { id, key };
};

const stateOf = async (id: string): Promise<string> => {
    const [row] = await sql<{ state: string }[]>`select state from input_attachment where id = ${id}`;
    return row!.state;
};
const present = async (key: string): Promise<boolean> => (await objects.head(key)) !== null;
const create = async (ids: string[]) =>
    store.create('work', ALICE.id, { repo: null, executor: null, attachmentIds: ids });

describe.runIf(enabled)('attachment collector', () => {
    it('expires an old ready draft to deleting, deletes its object, and keeps a deleted tombstone row', async () => {
        const old = await file('ready', TTL_HOURS + 1);
        const stale = await file('pending', TTL_HOURS + 1);

        const summary = await collectorOf().collect();

        expect(summary).toMatchObject({ expired: expect.any(Number), deleted: expect.any(Number) });
        expect(await stateOf(old.id)).toBe('deleted');
        expect(await stateOf(stale.id)).toBe('deleted');
        expect(await present(old.key)).toBe(false);
        expect(await present(stale.key)).toBe(false);
    });

    it('leaves a draft inside the TTL alone', async () => {
        const fresh = await file('ready', TTL_HOURS - 1);
        const pending = await file('pending', 0);

        await collectorOf().collect();

        expect(await stateOf(fresh.id)).toBe('ready');
        expect(await stateOf(pending.id)).toBe('pending');
        expect(await present(fresh.key)).toBe(true);
    });

    it('leaves a bound file with a live job alone', async () => {
        const kept = await file('ready', TTL_HOURS + 1);
        const job = await create([kept.id]);
        if (typeof job === 'string') throw new Error(job);
        await sql`update input_attachment set created_at = now() - interval '100 hours' where id = ${kept.id}`;

        await collectorOf().collect();

        expect(await stateOf(kept.id)).toBe('bound');
        expect(await present(kept.key)).toBe(true);
    });

    it('reclaims a bound file whose job row was deleted outside removeThread', async () => {
        const orphan = await file('ready');
        const job = await create([orphan.id]);
        if (typeof job === 'string') throw new Error(job);
        await sql`delete from job where org_id = ${ORG} and id = ${job.id}`;

        await collectorOf().collect();

        expect(await stateOf(orphan.id)).toBe('deleted');
        expect(await present(orphan.key)).toBe(false);
    });

    it('deletes the originals of a removed thread after reads are already denied', async () => {
        const original = await file('ready');
        const job = await create([original.id]);
        if (typeof job === 'string') throw new Error(job);
        const claim = await store.claim('w1', 60);
        await store.complete(job.id, claim!.leaseToken, { status: 'succeeded', exitCode: 0, output: 'done' });
        await store.removeThread(job.id, ALICE.id);
        expect(await stateOf(original.id)).toBe('deleting');
        expect(await present(original.key)).toBe(true);

        await collectorOf().collect();

        expect(await stateOf(original.id)).toBe('deleted');
        expect(await present(original.key)).toBe(false);
    });

    it('keeps a row deleting when the object delete throws, and the next pass finishes it', async () => {
        const row = await file('ready', TTL_HOURS + 1);
        const failing = collectorOf({
            delete: async () => {
                throw new Error('store down');
            },
        });

        await failing.collect();
        expect(await stateOf(row.id)).toBe('deleting');
        expect(await present(row.key)).toBe(true);

        await collectorOf().collect();
        expect(await stateOf(row.id)).toBe('deleted');
        expect(await present(row.key)).toBe(false);
    });

    it('completes a row left deleting by a process that died between the flip and the delete', async () => {
        const row = await file('ready');
        await sql`update input_attachment set state = 'deleting', deleting_at = now() where id = ${row.id}`;

        await collectorOf().collect();

        expect(await stateOf(row.id)).toBe('deleted');
        expect(await present(row.key)).toBe(false);
    });

    it('never binds a deleting row', async () => {
        const row = await file('ready', TTL_HOURS + 1);
        await collectorOf({
            delete: async () => {
                throw new Error('store down');
            },
        }).collect();
        expect(await stateOf(row.id)).toBe('deleting');

        await expect(create([row.id])).rejects.toMatchObject({ name: 'AttachmentRefusedError' });
        expect(await stateOf(row.id)).toBe('deleting');
    });

    it('aborts the pass without deleting anything when the database answer is unconfirmed', async () => {
        const row = await file('ready');
        await sql`update input_attachment set state = 'deleting', deleting_at = now() where id = ${row.id}`;
        let deletes = 0;
        const broken = createAttachmentCollector({
            sql: new Proxy(sql, {
                apply: () => Promise.reject(new Error('connection lost')),
                get: (target, prop) =>
                    prop === 'begin' ? () => Promise.reject(new Error('connection lost')) : Reflect.get(target, prop),
            }) as Sql,
            ready: Promise.resolve(),
            objects: { ...objects, delete: async () => void deletes++ } as ObjectStore,
            prefix: PREFIX,
            draftTtlHours: TTL_HOURS,
        });

        await expect(broken.collect()).rejects.toThrow();
        expect(deletes).toBe(0);
        expect(await present(row.key)).toBe(true);
    });

    it('stops between items when the signal aborts, leaving rows deleting', async () => {
        const row = await file('ready');
        await sql`update input_attachment set state = 'deleting', deleting_at = now() where id = ${row.id}`;
        const controller = new AbortController();
        controller.abort();

        await collectorOf().collect({ signal: controller.signal });

        expect(await stateOf(row.id)).toBe('deleting');
        expect(await present(row.key)).toBe(true);
    });

    it('never deletes a key outside the attachment namespace', async () => {
        const id = randomUUID();
        const foreign = `${PREFIX}${ORG}/job/transcript`;
        await objects.put(foreign, new TextEncoder().encode('keep'));
        await sql`
            insert into input_attachment (org_id, id, uploader_id, name, media_type, size_bytes, sha256, object_key, state, deleting_at)
            values (${ORG}, ${id}, ${ALICE.id}, 'a.txt', 'text/plain', 4, ${randomUUID()}, ${foreign}, 'deleting', now())
        `;

        await collectorOf().collect();

        expect(await present(foreign)).toBe(true);
        expect(await stateOf(id)).toBe('deleting');
    });

    /** A `deleted` tombstone whose `deleted_at` is `ageMs` old, with a late write's object present again. */
    const tombstone = async (ageMs: number, key?: string): Promise<{ id: string; key: string }> => {
        const row = await file('deleted');
        const target = key ?? row.key;
        await objects.put(target, new TextEncoder().encode('late'));
        await sql`
            update input_attachment set object_key = ${target}, deleted_at = now() - make_interval(secs => ${ageMs / 1000})
            where id = ${row.id}
        `;
        return { id: row.id, key: target };
    };
    const purgedOf = async (id: string): Promise<boolean> => {
        const [row] = await sql<
            { purged_at: string | null }[]
        >`select purged_at::text from input_attachment where id = ${id}`;
        return row!.purged_at !== null;
    };

    it("re-deletes a tombstone's key once after the quarantine", async () => {
        const row = await tombstone(SECOND_DELETE_AFTER_MS + 60_000);

        const summary = await collectorOf().collect();

        expect(summary.purged).toBeGreaterThanOrEqual(1);
        expect(await present(row.key)).toBe(false);
        expect(await purgedOf(row.id)).toBe(true);

        await objects.put(row.key, new TextEncoder().encode('later'));
        await collectorOf().collect();
        expect(await present(row.key)).toBe(true);
    });

    it('leaves a tombstone inside the quarantine alone', async () => {
        const row = await tombstone(60_000);

        await collectorOf().collect();

        expect(await present(row.key)).toBe(true);
        expect(await purgedOf(row.id)).toBe(false);
    });

    it('keeps purged_at null when the second delete throws, and the next pass completes it', async () => {
        const row = await tombstone(SECOND_DELETE_AFTER_MS + 60_000);

        const summary = await collectorOf({
            delete: async () => {
                throw new Error('store down');
            },
        }).collect();
        expect(summary.failed).toBeGreaterThanOrEqual(1);
        expect(await purgedOf(row.id)).toBe(false);
        expect(await present(row.key)).toBe(true);

        await collectorOf().collect();
        expect(await purgedOf(row.id)).toBe(true);
        expect(await present(row.key)).toBe(false);
    });

    it('never second-deletes a key outside the attachment namespace', async () => {
        const foreign = `${PREFIX}${ORG}/job/${randomUUID()}`;
        const row = await tombstone(SECOND_DELETE_AFTER_MS + 60_000, foreign);

        const summary = await collectorOf().collect();

        expect(summary.failed).toBeGreaterThanOrEqual(1);
        expect(await present(foreign)).toBe(true);
        expect(await purgedOf(row.id)).toBe(false);
    });

    it('serializes a bind against an expiry of the same row: exactly one wins', async () => {
        for (let round = 0; round < RACE_ROUNDS; round++) {
            const row = await file('ready', TTL_HOURS + 1);
            const collector = collectorOf();

            const [created] = await Promise.allSettled([create([row.id]), collector.collect()]);
            await collector.collect();

            if (created.status === 'fulfilled') {
                expect(typeof created.value).not.toBe('string');
                expect(await stateOf(row.id)).toBe('bound');
                expect(await present(row.key)).toBe(true);
            } else {
                expect(await stateOf(row.id)).toBe('deleted');
                expect(await present(row.key)).toBe(false);
            }
        }
    });

    const storeOf = (over: Partial<ObjectStore> = {}, writeBoundMs?: number) =>
        createAttachmentStore({
            rows: createAttachmentRows({ sql, orgId: ORG, ready: Promise.resolve() }),
            objects: { ...objects, ...over } as ObjectStore,
            orgId: ORG,
            prefix: PREFIX,
            ...(writeBoundMs === undefined ? {} : { writeBoundMs }),
        });
    const input = (text: string, idempotencyKey?: string) => ({
        uploaderId: ALICE.id,
        name: 'a.txt',
        mediaType: 'text/plain',
        bytes: new TextEncoder().encode(text),
        ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    const lastRowOf = async (key: string) => {
        const [row] = await sql<{ id: string; object_key: string }[]>`
            select id, object_key from input_attachment where idempotency_key = ${key}
        `;
        return row!;
    };
    const age = (id: string) =>
        sql`update input_attachment set created_at = now() - interval '100 hours', last_attempt_at = null where id = ${id}`;
    const ageFlip = (id: string) =>
        sql`update input_attachment set deleting_at = now() - interval '1 day' where id = ${id}`;

    it('refuses the replay of an upload the sweep already took, and writes nothing', async () => {
        const key = `idem-${randomUUID()}`;
        const broken = storeOf({
            put: async () => {
                throw new Error('store down');
            },
        });
        await expect(broken.upload(input('late', key))).rejects.toBeInstanceOf(AttachmentUnavailableError);
        const row = await lastRowOf(key);
        await age(row.id);
        await collectorOf().collect();
        expect(await stateOf(row.id)).toBe('deleted');

        await expect(storeOf().upload(input('late', key))).rejects.toBeInstanceOf(AttachmentGoneError);

        expect(await present(row.object_key)).toBe(false);
    });

    it('refuses a write after the flip, and deletes a write that landed inside the bound once the grace passed', async () => {
        const key = `idem-${randomUUID()}`;
        const racing = storeOf({
            put: async (k, body, call) => {
                await sql`update input_attachment set state = 'deleting', deleting_at = now() where idempotency_key = ${key}`;
                return objects.put(k, body, call);
            },
        });

        await expect(racing.upload(input('raced', key))).rejects.toBeInstanceOf(AttachmentUnavailableError);

        const row = await lastRowOf(key);
        expect(await present(row.object_key)).toBe(true);
        await collectorOf({}, 600_000 + 120_000).collect();
        expect(await stateOf(row.id)).toBe('deleting');
        expect(await present(row.object_key)).toBe(true);
        await ageFlip(row.id);
        await collectorOf({}, 600_000 + 120_000).collect();
        expect(await stateOf(row.id)).toBe('deleted');
        expect(await present(row.object_key)).toBe(false);
        await expect(storeOf().upload(input('raced', key))).rejects.toBeInstanceOf(AttachmentGoneError);
    });

    it.each(['put response lost', 'head failed'])(
        'removes the object after %s once the grace passed',
        async (failure) => {
            const key = `idem-${randomUUID()}`;
            const failing = storeOf(
                failure === 'head failed'
                    ? {
                          head: async () => {
                              throw new Error('timeout');
                          },
                      }
                    : {
                          put: async (k, body) => {
                              await objects.put(k, body);
                              throw new Error('response lost');
                          },
                      }
            );
            await expect(failing.upload(input('orphan', key))).rejects.toBeInstanceOf(AttachmentUnavailableError);
            const row = await lastRowOf(key);
            expect(await present(row.object_key)).toBe(true);

            await age(row.id);
            await collectorOf({}, 600_000 + 120_000).collect();
            expect(await stateOf(row.id)).toBe('deleting');
            await ageFlip(row.id);
            await collectorOf({}, 600_000 + 120_000).collect();

            expect(await stateOf(row.id)).toBe('deleted');
            expect(await present(row.object_key)).toBe(false);
        }
    );

    it('keeps a draft with a recent upload attempt out of the expiry', async () => {
        const row = await file('pending', TTL_HOURS + 1);
        await sql`update input_attachment set last_attempt_at = now() where id = ${row.id}`;

        await collectorOf().collect();

        expect(await stateOf(row.id)).toBe('pending');
    });

    it('does not finalize a row that was re-flipped after the collector read it', async () => {
        const row = await file('ready');
        await sql`update input_attachment set state = 'deleting', deleting_at = now() - interval '1 day' where id = ${row.id}`;
        const slow = collectorOf({
            delete: async (k) => {
                await sql`update input_attachment set deleting_at = now() where id = ${row.id}`;
                return objects.delete(k);
            },
        });

        await slow.collect();

        expect(await stateOf(row.id)).toBe('deleting');
    });

    it('aborts an upload write that outlives the bound and leaves no ready row', async () => {
        const key = `idem-${randomUUID()}`;
        const hanging = storeOf(
            {
                put: (_k, _body, call) =>
                    new Promise((_resolve, reject) => {
                        call?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
                    }),
            },
            50
        );

        await expect(hanging.upload(input('slow', key))).rejects.toBeInstanceOf(AttachmentUnavailableError);

        const row = await lastRowOf(key);
        expect(await stateOf(row.id)).toBe('pending');
        expect(await present(row.object_key)).toBe(false);
    });

    it('stops a filesystem write that was aborted before it began', async () => {
        const key = `${PREFIX}${randomUUID()}`;
        await expect(objects.put(key, new Uint8Array([1]), { signal: AbortSignal.abort() })).rejects.toThrow();
        expect(await objects.head(key)).toBeNull();
    });

    it('aborts the write at the deadline taken before the stamp, not a fresh window after it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const windows: number[] = [];
        const abort = new AbortController();
        vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
            windows.push(ms);
            return abort.signal;
        });
        try {
            const base = createAttachmentRows({ sql, orgId: ORG, ready: Promise.resolve() });
            const slowStamp = createAttachmentStore({
                rows: {
                    ...base,
                    beginAttempt: async (id) => {
                        vi.setSystemTime(Date.now() + 300);
                        return base.beginAttempt(id);
                    },
                },
                objects: {
                    ...objects,
                    put: (_k, _body, call) =>
                        new Promise((_resolve, reject) => {
                            call?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
                            abort.abort();
                        }),
                } as ObjectStore,
                orgId: ORG,
                prefix: PREFIX,
                writeBoundMs: 500,
            });

            await expect(slowStamp.upload(input('slow stamp'))).rejects.toBeInstanceOf(AttachmentUnavailableError);

            expect(windows).toEqual([200]);
        } finally {
            vi.restoreAllMocks();
            vi.useRealTimers();
        }
    });
});
