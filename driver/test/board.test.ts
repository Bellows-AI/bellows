import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createBoard, type VerdictEvidence } from '../src/board/board.js';
import { BoardHttpError } from '../src/board/board-retry.js';
import { endpointOf } from '../src/driver-metrics.js';
import { COMPLETE_BODY_LIMIT_BYTES } from '../src/verdict-budget.js';
import { boardJob } from './fixtures/board-job.js';

interface Call {
    url: string;
    headers: Record<string, string>;
    body: unknown;
}

function recorder(respond: () => Response) {
    const calls: Call[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
        calls.push({
            url,
            headers: init.headers as Record<string, string>,
            body: init.body ? JSON.parse(init.body as string) : undefined,
        });
        return respond();
    }) as unknown as typeof globalThis.fetch;
    return { calls, fetch };
}

/** The board client under test, on the shared URL and lease; `token` only where the test needs one. */
const boardOn = (fetch: typeof globalThis.fetch, token?: string) =>
    createBoard({ url: 'http://board', leaseSeconds: 300, ...(token ? { credential: () => token } : {}), fetch });

const claimed = (extra: Record<string, unknown> = {}) =>
    new Response(
        JSON.stringify({
            id: 'job-1',
            command: 'echo hi',
            attempts: 1,
            claimSeq: 1,
            leaseToken: 'token-1',
            ingestToken: 'ingest-1',
            leaseExpiresAt: '2026-08-21T12:05:00.000Z',
            ...extra,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
    );

describe('the worker token', () => {
    it('is sent as a bearer header when the board requires one', async () => {
        const { calls, fetch } = recorder(() => claimed());
        const board = boardOn(fetch, 'fwt_abc');

        await board.claim('driver-1');

        expect(calls[0]!.headers.authorization).toBe('Bearer fwt_abc');
    });

    it('is read for every call: a rotated credential travels from the next call on, with no new client', async () => {
        const { calls, fetch } = recorder(() => new Response('{}', { status: 200 }));
        let current = 'drv_old';
        const board = createBoard({ url: 'http://board', leaseSeconds: 300, credential: () => current, fetch });

        await board.heartbeat(boardJob());
        current = 'drv_new';
        await board.heartbeat(boardJob());

        expect(calls.map((call) => call.headers.authorization)).toEqual(['Bearer drv_old', 'Bearer drv_new']);
    });

    it('is OMITTED entirely against an open board, not sent empty', async () => {
        // An empty Bearer header is a credential that failed; no header at all is one that was
        // never offered. Only the second keeps AUTH_MODE=none working unchanged.
        const { calls, fetch } = recorder(() => claimed());
        const board = boardOn(fetch);

        await board.claim('driver-1');

        expect(calls[0]!.headers).not.toHaveProperty('authorization');
    });

    it('travels on every write, not only the claim', async () => {
        const { calls, fetch } = recorder(() => new Response('{}', { status: 200 }));
        const board = boardOn(fetch, 'fwt_abc');
        const job = boardJob();

        await board.heartbeat(job);
        await board.session(job, 'session-1');
        await board.progress(job, 'a tail of the output');
        await board.suspend(job);
        await board.complete(job, { status: 'succeeded', exitCode: 0, output: '' });

        const EXPECTED_WRITE_CALLS = 5;
        expect(calls).toHaveLength(EXPECTED_WRITE_CALLS);
        for (const call of calls) expect(call.headers.authorization).toBe('Bearer fwt_abc');
    });

    // The one write whose purpose is the dashboard: the tail travels on its own route so a reader
    // can watch the work while it happens.
    it('streams the output tail to the job it belongs to', async () => {
        const { calls, fetch } = recorder(() => new Response('{}', { status: 200 }));
        const board = boardOn(fetch);
        const job = boardJob();

        await board.progress(job, 'partial output');

        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/output');
        expect(calls[0]!.body).toEqual({ leaseToken: 'token-1', output: 'partial output' });
    });

    /**
     * The runtime sample travels inside the progress body, verbatim. A vitals-only sample
     * carries no `services` key at all — the byte-identical pin: a job whose
     * attempt declared no services must put exactly what it always put on the wire.
     */
    it('carries the runtime sample verbatim, with services only when there are any', async () => {
        const { calls, fetch } = recorder(() => new Response('{}', { status: 200 }));
        const board = boardOn(fetch);
        const job = boardJob();

        await board.progress(job, 'partial output', {
            cpuPercent: 93,
            memUsedMb: 544,
            memPercent: 7,
            activity: '→ Read x',
            sampledAt: '2026-09-14T10:00:00.000Z',
        });

        expect(calls[0]!.body).toEqual({
            leaseToken: 'token-1',
            output: 'partial output',
            runtime: {
                cpuPercent: 93,
                memUsedMb: 544,
                memPercent: 7,
                activity: '→ Read x',
                sampledAt: '2026-09-14T10:00:00.000Z',
            },
        });
        const firstRuntime = (calls[0]!.body as { runtime: Record<string, unknown> }).runtime;
        expect('services' in firstRuntime).toBe(false);

        await board.progress(job, 'more', {
            cpuPercent: null,
            memUsedMb: null,
            memPercent: null,
            activity: null,
            sampledAt: '2026-09-14T10:00:01.000Z',
            services: [{ name: 'db', image: 'postgres:16', state: 'running' }],
        });
        const secondRuntime = (calls[1]!.body as { runtime: Record<string, unknown> }).runtime;
        expect(secondRuntime.services).toEqual([{ name: 'db', image: 'postgres:16', state: 'running' }]);
    });
});

/** A claim field the client must leave off the job entirely, not set to `undefined`. */
const ABSENT = Symbol('absent');
const PLANS = [{ helperId: 'noop', phase: 'pre', input: { a: 1 }, githubWriting: false }];

describe('the claimed job', () => {
    it.each<[string, Record<string, unknown>, string, unknown]>([
        ['carries a known executor type', { executorType: 'opencode' }, 'executorType', 'opencode'],
        ['refuses to invent an executor type for an unknown value', { executorType: 'other' }, 'executorType', null],
        ['refuses to invent an executor type for a missing value', {}, 'executorType', null],
        // Issue 440.
        [
            'carries the board’s executor refusal',
            { executorRefusal: 'The executor "main" is suspended.' },
            'executorRefusal',
            'The executor "main" is suspended.',
        ],
        ['reads a missing executor refusal as null', {}, 'executorRefusal', null],
        // Issue 545.
        [
            'carries the board’s skill refusal',
            { skillRefusal: '[skills unavailable] skill "jira" needs a connection' },
            'skillRefusal',
            '[skills unavailable] skill "jira" needs a connection',
        ],
        ['reads a missing skill refusal as null', {}, 'skillRefusal', null],
        ['carries the account that queued it', { userId: 'user-7' }, 'userId', 'user-7'],
        // Defensive for the same reason resumeSessionId is: a board that predates the field simply
        // omits it, and `undefined` would flow into a docker argument as the string "undefined".
        ['reads a missing userId as null rather than undefined', {}, 'userId', null],
        ['reads a missing followUp flag as false rather than undefined', {}, 'followUp', false],
        [
            'carries the follow-up flag when the board sets it',
            { followUp: true, resumeSessionId: 'session-1' },
            'followUp',
            true,
        ],
        [
            'carries the resumed session beside the follow-up flag',
            { followUp: true, resumeSessionId: 'session-1' },
            'resumeSessionId',
            'session-1',
        ],
        [
            "passes the thread root's command through as the board sent it",
            { rootCommand: '/fix 122' },
            'rootCommand',
            '/fix 122',
        ],
        // The board always sends it; nothing papers over a payload that lacks it.
        ["reads a missing thread root's command with no fallback", {}, 'rootCommand', undefined],
        ['carries the environment the board resolved', { env: { CORE: 'value' } }, 'env', { CORE: 'value' }],
        // A board that predates the field omits it; `{}` keeps the runner spawn honest.
        ['reads a missing environment as empty', {}, 'env', {}],
        // Issue #207: declared block-helper plans, read the same way every field added after launch
        // is — a board that predates the field, or a job with none, simply omits it.
        ['carries the declared block-helper plans', { helperPlans: PLANS }, 'helperPlans', PLANS],
        ['reads missing block-helper plans as absent', {}, 'helperPlans', undefined],
        [
            'drops a malformed (non-array) helperPlans value rather than passing it through',
            { helperPlans: 'not-an-array' },
            'helperPlans',
            undefined,
        ],
        // Issue #774: the claim names the reviewer profiles the pod must hold a reviewer for.
        ['carries the reviewer profile names', { reviewerProfiles: ['security'] }, 'reviewerProfiles', ['security']],
        ['reads missing reviewer profiles as absent', {}, 'reviewerProfiles', undefined],
        ['drops an empty reviewerProfiles list', { reviewerProfiles: [] }, 'reviewerProfiles', undefined],
        ['drops a malformed reviewerProfiles value', { reviewerProfiles: ['a', 1] }, 'reviewerProfiles', undefined],
        // Issue #769: the claim carries the resolved execution plan; a malformed services value is a
        // refusal sentence, never a half-read fleet.
        [
            'carries the services the board resolved',
            { services: [{ name: 'db', image: 'postgres:16', environment: [], ports: [5432] }] },
            'services',
            [{ name: 'db', image: 'postgres:16', environment: [], ports: [5432] }],
        ],
        ['reads missing services as absent', {}, 'services', ABSENT],
        ['reads a missing planRefusal as null', {}, 'planRefusal', null],
        ['carries the board’s plan refusal', { planRefusal: 'bad plan' }, 'planRefusal', 'bad plan'],
        ['drops a malformed services value', { services: [{ name: 1 }] }, 'services', ABSENT],
        [
            'carries a service’s tmpfs mounts intact',
            { services: [{ name: 'db', image: 'postgres:17', environment: [], tmpfs: [{ path: '/d', size: '2Gi' }] }] },
            'services',
            [{ name: 'db', image: 'postgres:17', environment: [], tmpfs: [{ path: '/d', size: '2Gi' }] }],
        ],
        // Issue #244: the board-owned Factory execution context. Read defensively like every other
        // field added after launch — a board that predates it, or a malformed value, both read as
        // null, which the loop refuses the launch for explicitly (loop-run.test.ts) rather than
        // running the agent with no contract.
        [
            'carries the master prompt the board rendered',
            { masterPrompt: 'Factory execution contract (v1)' },
            'masterPrompt',
            'Factory execution contract (v1)',
        ],
        ['reads a missing masterPrompt as null rather than undefined', {}, 'masterPrompt', null],
        [
            'reads a malformed (non-string) masterPrompt as null rather than passing it through',
            { masterPrompt: 42 },
            'masterPrompt',
            null,
        ],
        // Issue #509: the claim's per-node context, delivered per turn (master-prompt.ts).
        ['carries the turn context', { turnContext: 'Factory turn context' }, 'turnContext', 'Factory turn context'],
        ['drops a missing turn context', { turnContext: undefined }, 'turnContext', ABSENT],
        ['drops an empty turn context', { turnContext: '' }, 'turnContext', ABSENT],
        ['drops a non-string turn context', { turnContext: 42 }, 'turnContext', ABSENT],
        ['drops a null turn context', { turnContext: null }, 'turnContext', ABSENT],
    ])('%s', async (_label, extra, field, expected) => {
        const { fetch } = recorder(() => claimed(extra));
        const job = await boardOn(fetch).claim('driver-1');
        if (expected === ABSENT) expect(job).not.toHaveProperty(field);
        else expect(job?.[field as keyof typeof job]).toEqual(expected);
    });

    it('turns a malformed services value into a plan refusal sentence', async () => {
        const { fetch } = recorder(() => claimed({ services: [{ name: 1 }] }));
        const job = await boardOn(fetch).claim('driver-1');
        expect(job).not.toHaveProperty('services');
        expect(typeof job?.planRefusal).toBe('string');
        expect(job?.planRefusal).not.toBe('');
    });

    // A dropped mount would run the service on its rootfs and look healthy: a tmpfs that is not a
    // list of { path, size } strings is the board breaking its contract, so the whole plan is refused.
    it.each<[string, unknown]>([
        ['a non-list tmpfs', 'x'],
        ['a tmpfs entry with no size', [{ path: '/d' }]],
        ['a tmpfs entry with a numeric path', [{ path: 1, size: '1Gi' }]],
    ])('turns %s into the malformed-plan refusal', async (_label, tmpfs) => {
        const { fetch } = recorder(() =>
            claimed({ services: [{ name: 'db', image: 'postgres:17', environment: [], tmpfs }] })
        );
        const job = await boardOn(fetch).claim('driver-1');
        expect(job).not.toHaveProperty('services');
        expect(job?.planRefusal).toMatch(/malformed service list/);
    });
});

describe('the claim’s skill pin', () => {
    const PIN = [
        {
            name: 'org-style',
            source: 'org',
            versionId: '77777777-7777-4777-8777-777777777777',
            sha256: 'b'.repeat(64),
        },
        {
            name: 'mine',
            source: 'workspace',
            versionId: '88888888-8888-4888-8888-888888888888',
            sha256: 'c'.repeat(64),
        },
    ];
    const claimWith = async (extra: Record<string, unknown>) => {
        const { fetch } = recorder(() => claimed(extra));
        return boardOn(fetch).claim('driver-1');
    };

    it('reads a well-formed pin as the row’s own list', async () => {
        const job = await claimWith({ skillPin: PIN });
        expect(job?.skillPin).toEqual(PIN);
        expect(job).not.toHaveProperty('skillPinUnreadable');
    });

    it('reads a claim skillHidden as the built-in names to hide, and an absent one as unreadable', async () => {
        const hidden = [{ name: 'factory-jira', source: 'builtin', reason: 'needs_connection', connection: 'jira' }];
        const ok = await claimWith({ skillHidden: hidden });
        expect(ok?.skillHidden).toEqual(['factory-jira']);
        expect(ok).not.toHaveProperty('skillHiddenUnreadable');
        const none = await claimWith({ skillHidden: undefined });
        expect(typeof none?.skillHiddenUnreadable).toBe('string');
        expect(none).not.toHaveProperty('skillHidden');
    });

    it('reads an explicit empty pin as no skills', async () => {
        const job = await claimWith({ skillPin: [] });
        expect(job?.skillPin).toEqual([]);
        expect(job).not.toHaveProperty('skillPinUnreadable');
    });

    it.each<[string, Record<string, unknown>]>([
        ['an absent pin', {}],
        ['a null pin', { skillPin: null }],
    ])(
        'marks %s unreadable: the board always sends the field, so nothing licenses starting without skills',
        async (_n, extra) => {
            const job = await claimWith(extra);
            expect(typeof job?.skillPinUnreadable).toBe('string');
            expect(job).not.toHaveProperty('skillPin');
        }
    );

    it.each<[string, unknown]>([
        ['a pin that is not a list', { name: 'x' }],
        ['an entry that is not an object', [null]],
        ['an entry without a version id', [{ ...PIN[0], versionId: undefined }]],
        ['a version id that is not a uuid', [{ ...PIN[0], versionId: '../..' }]],
        ['a sha256 that is not a digest', [{ ...PIN[0], sha256: 'abc' }]],
        ['a source that is not org or workspace', [{ ...PIN[0], source: 'repo' }]],
        ['a name that is not a skill name', [{ ...PIN[0], name: '../x' }]],
        ['a name twice', [PIN[0], { ...PIN[1], name: 'org-style' }]],
    ])('marks %s unreadable, never as no skills', async (_name, skillPin) => {
        const job = await claimWith({ skillPin });
        expect(typeof job?.skillPinUnreadable).toBe('string');
        expect(job).not.toHaveProperty('skillPin');
    });
});

describe('reporting an interrupted attempt (issue #792)', () => {
    const job = boardJob();

    it('posts the reason, the release and the adopted claim sequence under the lease', async () => {
        const { calls, fetch } = recorder(() => Response.json({ id: 'job-1', status: 'queued' }, { status: 200 }));

        expect(await boardOn(fetch).interrupt(job, { reason: 'evicted', release: true })).toBe('held');
        expect(await boardOn(fetch).interrupt(job, { reason: 'adopted', release: false, claimSeq: 2 })).toBe('held');
        expect(await boardOn(fetch).interrupt(job, { reason: 'never started', release: true, refused: true })).toBe(
            'held'
        );

        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/interrupt');
        expect(calls[0]!.body).toEqual({ leaseToken: 'token-1', reason: 'evicted', release: true });
        expect(calls[1]!.body).toEqual({ leaseToken: 'token-1', reason: 'adopted', release: false, claimSeq: 2 });
        expect(calls[2]!.body).toEqual({
            leaseToken: 'token-1',
            reason: 'never started',
            release: true,
            refused: true,
        });
    });

    it('sends blocked on a blocked interruption', async () => {
        const { calls, fetch } = recorder(() => Response.json({ id: 'job-1', status: 'queued' }, { status: 200 }));

        await boardOn(fetch).interrupt(job, { reason: 'waiting', release: true, refused: true, blocked: true });

        expect(calls[0]!.body).toEqual({
            leaseToken: 'token-1',
            reason: 'waiting',
            release: true,
            refused: true,
            blocked: true,
        });
    });

    it('tells a spent budget apart from a lost lease, and reads a removed job as lost', async () => {
        const spent = recorder(() => Response.json({ code: 'INTERRUPTIONS_EXHAUSTED' }, { status: 409 }));
        expect(await boardOn(spent.fetch).interrupt(job, { reason: 'evicted', release: true })).toBe('exhausted');

        const lost = recorder(() => Response.json({ code: 'LEASE_LOST' }, { status: 409 }));
        expect(await boardOn(lost.fetch).interrupt(job, { reason: 'evicted', release: true })).toBe('lost');

        const gone = recorder(() => Response.json({ error: 'No such job', code: 'NOT_FOUND' }, { status: 404 }));
        expect(await boardOn(gone.fetch).interrupt(job, { reason: 'evicted', release: true })).toBe('lost');
    });
});

describe('the runtime connection requirement', () => {
    const job = boardJob();

    it('posts what the helper needs beside the provider', async () => {
        const { calls, fetch } = recorder(() => Response.json({ answer: 'waiting' }, { status: 200 }));
        await boardOn(fetch).requireConnection(job, 'jira', 'b.example.net');
        expect(calls[0]!.body).toEqual({ leaseToken: 'token-1', provider: 'jira', target: 'b.example.net' });
    });

    it('posts the provider under the lease and reads the board’s three answers', async () => {
        for (const answer of ['bound', 'unavailable', 'waiting'] as const) {
            const { calls, fetch } = recorder(() => Response.json({ answer }, { status: 200 }));
            expect(await boardOn(fetch).requireConnection(job, 'jira')).toBe(answer);
            expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/requirements');
            expect(calls[0]!.body).toEqual({ leaseToken: 'token-1', provider: 'jira' });
        }
    });

    it('reads 409 as lost, 404 as removed and 400 as a provider the board does not bind', async () => {
        const lost = recorder(() => Response.json({ code: 'LEASE_LOST' }, { status: 409 }));
        expect(await boardOn(lost.fetch).requireConnection(job, 'jira')).toBe('lost');
        const gone = recorder(() => Response.json({ error: 'No such job', code: 'NOT_FOUND' }, { status: 404 }));
        expect(await boardOn(gone.fetch).requireConnection(job, 'jira')).toBe('removed');
        const refused = recorder(() => Response.json({ code: 'BAD_CONNECTION' }, { status: 400 }));
        expect(await boardOn(refused.fetch).requireConnection(job, 'nope')).toBe('refused');
    });

    it.each([{}, { answer: 'maybe' }, { answer: 1 }])(
        'throws on a 200 that is no answer (%j), never decides',
        async (body) => {
            const { fetch } = recorder(() => Response.json(body, { status: 200 }));
            await expect(boardOn(fetch).requireConnection(job, 'jira')).rejects.toThrow();
        }
    );

    it('throws on a 5xx, which the caller retries', async () => {
        const { fetch } = recorder(() => new Response('later', { status: 503 }));
        await expect(boardOn(fetch).requireConnection(job, 'jira')).rejects.toThrow('503');
    });

    it('sends requirement on a requirement interruption', async () => {
        const { calls, fetch } = recorder(() => Response.json({ id: 'job-1', status: 'queued' }, { status: 200 }));

        await boardOn(fetch).interrupt(job, { reason: 'waits', release: true, requirement: true });

        expect(calls[0]!.body).toEqual({ leaseToken: 'token-1', reason: 'waits', release: true, requirement: true });
    });

    it('carries requirementWait on a held heartbeat, and omits it where the board did not say so', async () => {
        const waiting = recorder(() => Response.json({ cancelRequested: false, requirementWait: true }));
        expect(await boardOn(waiting.fetch).heartbeat(job)).toEqual({
            result: 'held',
            cancelRequested: false,
            answeredQuestions: [],
            requirementWait: true,
        });
        const plain = recorder(() => Response.json({ cancelRequested: false }));
        expect(await boardOn(plain.fetch).heartbeat(job)).not.toHaveProperty('requirementWait');
    });

    it('carries release org-suspended on a held heartbeat, and reads no other value as one', async () => {
        const suspended = recorder(() => Response.json({ cancelRequested: false, release: 'org-suspended' }));
        expect(await boardOn(suspended.fetch).heartbeat(job)).toEqual({
            result: 'held',
            cancelRequested: false,
            answeredQuestions: [],
            release: 'org-suspended',
        });
        for (const release of [null, 'something-else', true]) {
            const other = recorder(() => Response.json({ cancelRequested: false, release }));
            expect(await boardOn(other.fetch).heartbeat(job)).not.toHaveProperty('release');
        }
    });

    it('carries the claim’s connection outcomes, keeping the well-formed entries only', async () => {
        const { fetch } = recorder(() =>
            claimed({
                connectionOutcomes: [
                    { provider: 'jira', label: 'Jira', outcome: 'bound' },
                    { provider: 'jira', label: 'Jira', outcome: 'maybe' },
                    { provider: 7 },
                    'nope',
                ],
            })
        );
        expect((await boardOn(fetch).claim('worker-1'))?.connectionOutcomes).toEqual([
            { provider: 'jira', label: 'Jira', outcome: 'bound' },
        ]);
        const bare = recorder(() => claimed());
        expect(await boardOn(bare.fetch).claim('worker-1')).not.toHaveProperty('connectionOutcomes');
    });
});

describe('asking the board for the orphan reaper lease lookups', () => {
    // Issue #301: one batched worker route, so a reaper sweep is one request per 100 job ids,
    // not one per object. Null — a refused, lost, or failed answer — means "board cannot
    // answer", and the reaper reaps NOTHING on it.
    const ID_A = '11111111-1111-4111-8111-111111111111';
    const ID_B = '44444444-4444-4444-8444-444444444444';

    it('posts the ids to the leases route and carries the answered rows', async () => {
        const jobs = [
            { id: ID_A, status: 'dead', leaseToken: null },
            { id: ID_B, status: 'running', leaseToken: '22222222-2222-4222-8222-222222222222' },
        ];
        const { calls, fetch } = recorder(() => Response.json({ jobs }, { status: 200 }));
        const board = boardOn(fetch, 'fwt_abc');

        expect(await board.leases([ID_A, ID_B])).toEqual(jobs);
        expect(calls[0]!.url).toBe('http://board/api/jobs/leases');
        expect(calls[0]!.body).toEqual({ ids: [ID_A, ID_B] });
        expect(calls[0]!.headers.authorization).toBe('Bearer fwt_abc');
    });

    it('asks for thread facts with threads: true, and only when told to', async () => {
        const { calls, fetch } = recorder(() => Response.json({ jobs: [] }, { status: 200 }));
        const board = boardOn(fetch);

        await board.leases([ID_A], true);

        expect(calls[0]!.body).toEqual({ ids: [ID_A], threads: true });
    });

    it('omits the bearer header against an open board, like every other call', async () => {
        const { calls, fetch } = recorder(() => Response.json({ jobs: [] }, { status: 200 }));
        const board = boardOn(fetch);

        await board.leases([ID_A]);

        expect(calls[0]!.headers).not.toHaveProperty('authorization');
    });

    it('answers null — reap nothing — when the board refuses or fails', async () => {
        const refused = recorder(() => Response.json({ error: 'boom' }, { status: 500 }));
        expect(await boardOn(refused.fetch).leases([ID_A])).toBeNull();

        const broken = recorder(() => {
            throw new Error('board unreachable');
        });
        expect(await boardOn(broken.fetch).leases([ID_A])).toBeNull();
    });

    it('answers null when ANY row is unreadable — a partial answer is a reap verdict, never trusted', async () => {
        const { fetch } = recorder(() =>
            Response.json(
                {
                    jobs: [
                        { id: ID_A, status: 'dead', leaseToken: null },
                        { id: ID_B, status: 'ZOMBIE', leaseToken: null },
                        { id: 'not-a-uuid', status: 'dead', leaseToken: null },
                        { status: 'dead', leaseToken: null },
                        'junk',
                    ],
                },
                { status: 200 }
            )
        );
        const board = boardOn(fetch);

        // The one readable row is NOT passed through: "absent means unknown" is a reap verdict,
        // and a malformed row must not be silently converted into it.
        expect(await board.leases([ID_A])).toBeNull();
    });

    describe('the thread facts of a root row (issue #775)', () => {
        const THREAD = {
            live: false,
            lastFinalizedAt: '2026-10-01T00:00:00.000Z',
            artifactsComplete: true,
            checkpoint: 'complete',
            checkpointFinalizedAt: '2026-10-01T00:00:00.000Z',
            lastJobId: ID_A,
            lastClaimSeq: 2,
        };
        const answerWith = (thread: unknown) =>
            boardOn(
                recorder(() => Response.json({ jobs: [{ id: ID_A, status: 'succeeded', leaseToken: null, thread }] }))
                    .fetch
            ).leases([ID_A]);

        it('carries a well-formed thread beside the lease, and a null time as null', async () => {
            expect(await answerWith(THREAD)).toEqual([
                { id: ID_A, status: 'succeeded', leaseToken: null, thread: THREAD },
            ]);
            const open = { ...THREAD, lastFinalizedAt: null, checkpoint: 'none', checkpointFinalizedAt: null };
            expect(await answerWith(open)).toEqual([{ id: ID_A, status: 'succeeded', leaseToken: null, thread: open }]);
        });

        it('carries a thread nothing ever claimed, its attempt null', async () => {
            const never = { ...THREAD, lastJobId: null, lastClaimSeq: null };
            expect(await answerWith(never)).toEqual([
                { id: ID_A, status: 'succeeded', leaseToken: null, thread: never },
            ]);
        });

        it.each([
            ['a thread that is null', null],
            ['a thread that is a string', 'complete'],
            ['a missing live', { ...THREAD, live: undefined }],
            ['a live that is no boolean', { ...THREAD, live: 'no' }],
            ['a missing artifactsComplete', { ...THREAD, artifactsComplete: undefined }],
            ['an unknown checkpoint', { ...THREAD, checkpoint: 'partial' }],
            ['a missing checkpoint', { ...THREAD, checkpoint: undefined }],
            ['a lastFinalizedAt that is no date', { ...THREAD, lastFinalizedAt: 'soon' }],
            ['a missing lastFinalizedAt', { ...THREAD, lastFinalizedAt: undefined }],
            ['a checkpointFinalizedAt that is a number', { ...THREAD, checkpointFinalizedAt: 5 }],
            ['a missing checkpointFinalizedAt', { ...THREAD, checkpointFinalizedAt: undefined }],
            ['a missing lastJobId', { ...THREAD, lastJobId: undefined }],
            ['a lastJobId that is no uuid', { ...THREAD, lastJobId: 'job-1' }],
            ['a missing lastClaimSeq', { ...THREAD, lastClaimSeq: undefined }],
            ['a lastClaimSeq that is a string', { ...THREAD, lastClaimSeq: '2' }],
            ['a lastClaimSeq that is negative', { ...THREAD, lastClaimSeq: -1 }],
            ['a lastClaimSeq that is fractional', { ...THREAD, lastClaimSeq: 1.5 }],
            ['a lastClaimSeq of 0 — an attempt that never ran', { ...THREAD, lastClaimSeq: 0 }],
            ['a lastJobId without a lastClaimSeq', { ...THREAD, lastClaimSeq: null }],
            ['a lastClaimSeq without a lastJobId', { ...THREAD, lastJobId: null }],
        ])('answers null — the whole round aborts — on %s', async (_name, thread) => {
            expect(await answerWith(thread)).toBeNull();
        });
    });
});

describe('the session report', () => {
    it('names the agent the job runs and whether the report is launch evidence', async () => {
        const { calls, fetch } = recorder(() => new Response('{}', { status: 200 }));
        const board = boardOn(fetch);

        await board.session({ ...boardJob(), executorType: 'opencode' }, 'ses-1');
        await board.session({ ...boardJob(), executorType: 'claude-code' }, 'ses-2', true);
        await board.session({ ...boardJob(), executorType: null }, null);

        expect(calls.map((c) => c.body)).toEqual([
            { leaseToken: 'token-1', sessionId: 'ses-1', agent: 'opencode', observed: false },
            { leaseToken: 'token-1', sessionId: 'ses-2', agent: 'claude-code', observed: true },
            { leaseToken: 'token-1', sessionId: null, agent: null, observed: false },
        ]);
    });

    it('sends the run environment with a launch report only when given', async () => {
        const { calls, fetch } = recorder(() => new Response('{}', { status: 200 }));
        const board = boardOn(fetch);

        await board.session(boardJob(), 'ses-1', true, { imageId: 'sha256:img1', gateConfig: 'g' });
        await board.session(boardJob(), 'ses-2');

        expect(calls[0]?.body).toMatchObject({ environment: { imageId: 'sha256:img1', gateConfig: 'g' } });
        expect(calls[1]?.body).not.toHaveProperty('environment');
    });
});

describe('the heartbeat verdict', () => {
    const job = boardJob();

    it('hands the caller\u2019s signal to the request, so a beat the board never answers can be abandoned', async () => {
        let seen: AbortSignal | undefined;
        const fetch = (async (_url: string, init: RequestInit) => {
            seen = init.signal as AbortSignal;
            return new Promise<Response>((_resolve, reject) =>
                seen?.addEventListener('abort', () => reject(new Error('aborted')))
            );
        }) as unknown as typeof globalThis.fetch;
        const controller = new AbortController();
        const beating = boardOn(fetch).heartbeat(job, controller.signal);
        controller.abort();

        await expect(beating).rejects.toThrow('aborted');
        expect(seen).toBe(controller.signal);
    });

    it('carries the stop flag when the board set it on a held lease', async () => {
        const { calls, fetch } = recorder(() => Response.json({ cancelRequested: true }, { status: 200 }));
        const board = boardOn(fetch);

        expect(await board.heartbeat(job)).toEqual({
            result: 'held',
            cancelRequested: true,
            answeredQuestions: [],
        });
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/heartbeat');
        expect(calls[0]!.body).toEqual({ leaseToken: 'token-1', leaseSeconds: 300 });
    });

    it('answers held without the stop flag when the board never set one', async () => {
        const { fetch } = recorder(() => Response.json({}, { status: 200 }));
        const board = boardOn(fetch);
        expect(await board.heartbeat(job)).toEqual({ result: 'held', cancelRequested: false, answeredQuestions: [] });
    });

    it('carries the answered questions the board lists on a held lease', async () => {
        const answeredQuestions = [{ questionId: 'toolu_1', answers: { 'Which colour?': 'Blue' } }];
        const { fetch } = recorder(() => Response.json({ cancelRequested: false, answeredQuestions }));
        const board = boardOn(fetch);
        expect(await board.heartbeat(job)).toEqual({ result: 'held', cancelRequested: false, answeredQuestions });
    });

    it('reads an answeredQuestions that is not a list as none', async () => {
        const { fetch } = recorder(() => Response.json({ answeredQuestions: 'x' }));
        const board = boardOn(fetch);
        expect(await board.heartbeat(job)).toEqual({ result: 'held', cancelRequested: false, answeredQuestions: [] });
    });

    it('answers lost on a 409, which is a verdict not a failure', async () => {
        const { fetch } = recorder(() => Response.json({ error: 'Lease lost', code: 'LEASE_LOST' }, { status: 409 }));
        const board = boardOn(fetch);
        expect(await board.heartbeat(job)).toBe('lost');
    });

    it('answers removed on a 404 — the thread was deleted while this attempt ran', async () => {
        // The only 404 a heartbeat can see is a Remove; the driver kills the container and
        // reports nothing, so the status has to arrive as a verdict rather than "board broken".
        const { fetch } = recorder(() => Response.json({ error: 'No such job', code: 'NOT_FOUND' }, { status: 404 }));
        const board = boardOn(fetch);
        expect(await board.heartbeat(job)).toBe('removed');
    });
});

describe('the question calls', () => {
    const job = boardJob();
    const questions = [
        {
            question: 'Which colour?',
            header: 'Colour',
            multiSelect: false,
            options: [{ label: 'Blue' }, { label: 'Red' }],
        },
    ];
    const board = (status: number, body: unknown = {}) => {
        const { calls, fetch } = recorder(() => Response.json(body, { status }));
        return { calls, board: boardOn(fetch) };
    };

    it('reports a question under the lease token and answers held for 201 and 200', async () => {
        for (const status of [201, 200]) {
            const { calls, board: b } = board(status);
            expect(await b.question(job, 'toolu_1', questions)).toBe('held');
            expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/question');
            expect(calls[0]!.body).toEqual({ leaseToken: 'token-1', questionId: 'toolu_1', questions });
        }
    });

    it('reads the question limit (429) as refused, a 409 as lost and a 404 as removed', async () => {
        expect(await board(429).board.question(job, 'toolu_1', questions)).toBe('refused');
        expect(await board(409, { code: 'LEASE_LOST' }).board.question(job, 'toolu_1', questions)).toBe('lost');
        expect(await board(404, { code: 'NOT_FOUND' }).board.question(job, 'toolu_1', questions)).toBe('removed');
    });

    it('reads a stored question the board reports closed or expired as refused, an answered one as held', async () => {
        for (const [status, verdict] of [
            ['closed', 'refused'],
            ['expired', 'refused'],
            ['answered', 'held'],
            ['pending', 'held'],
        ] as const) {
            expect(await board(200, { id: 'toolu_1', status }).board.question(job, 'toolu_1', questions)).toBe(verdict);
        }
    });

    it('throws on a 5xx so the caller retries', async () => {
        await expect(board(503).board.question(job, 'toolu_1', questions)).rejects.toThrow(/503/);
    });
});

describe('the removed-thread reclaim queue', () => {
    const TOKEN = '66666666-6666-4666-8666-666666666666';

    it("claims a row with the worker and lease, carrying the acquisition's token, and answers null on an empty queue", async () => {
        const row = {
            id: '55555555-5555-4555-8555-555555555555',
            token: TOKEN,
            rootJobId: 'job-1',
            repo: 'Bellows-AI/bellows',
            workspacePath: 'bellows/user-7',
            leaseExpiresAt: '2026-08-21T12:05:00.000Z',
        };
        const { calls, fetch } = recorder(() => Response.json(row, { status: 200 }));
        const board = boardOn(fetch);

        expect(await board.claimReclaim('driver-1')).toEqual(row);
        expect(calls[0]!.url).toBe('http://board/api/reclaims/claim');
        expect(calls[0]!.body).toEqual({ worker: 'driver-1', leaseSeconds: 300 });

        const { fetch: idle } = recorder(() => new Response(null, { status: 204 }));
        const idleBoard = boardOn(idle);
        expect(await idleBoard.claimReclaim('driver-1')).toBeNull();
    });

    it('acks a consumed row under its token as ok, and reads 409 and 404 back as their own verdicts', async () => {
        const ok = recorder(() => Response.json({ id: 'row-1' }, { status: 200 }));
        const board = boardOn(ok.fetch, 'fwt_abc');
        expect(await board.ackReclaim('row-1', TOKEN)).toBe('ok');
        expect(ok.calls[0]!.url).toBe('http://board/api/reclaims/row-1/ack');
        expect(ok.calls[0]!.body).toEqual({ token: TOKEN });
        expect(ok.calls[0]!.headers.authorization).toBe('Bearer fwt_abc');

        const lost = recorder(() => Response.json({ error: 'Lease lost', code: 'LEASE_LOST' }, { status: 409 }));
        expect(await boardOn(lost.fetch).ackReclaim('row-1', TOKEN)).toBe('lost');

        const gone = recorder(() => Response.json({ error: 'No such reclaim', code: 'NOT_FOUND' }, { status: 404 }));
        expect(await boardOn(gone.fetch).ackReclaim('row-1', TOKEN)).toBe('missing');
    });

    it("renews a row under its token for the driver's lease, reading 200, 409 and 404 as held, lost and missing", async () => {
        const held = recorder(() => Response.json({ leaseExpiresAt: '2026-08-21T12:10:00.000Z' }, { status: 200 }));
        const board = boardOn(held.fetch, 'fwt_abc');
        expect(await board.renewReclaim('row-1', TOKEN)).toBe('held');
        expect(held.calls[0]!.url).toBe('http://board/api/reclaims/row-1/renew');
        expect(held.calls[0]!.body).toEqual({ token: TOKEN, leaseSeconds: 300 });
        expect(held.calls[0]!.headers.authorization).toBe('Bearer fwt_abc');

        let seen: AbortSignal | null | undefined;
        const bounded = (async (_url: string, init: RequestInit) => {
            seen = init.signal;
            return Response.json({ leaseExpiresAt: '2026-08-21T12:10:00.000Z' }, { status: 200 });
        }) as unknown as typeof globalThis.fetch;
        const deadline = AbortSignal.timeout(60_000);
        expect(await boardOn(bounded).renewReclaim('row-1', TOKEN, deadline)).toBe('held');
        expect(seen).toBe(deadline);

        const lost = recorder(() =>
            Response.json({ error: 'Reclaim is not yours', code: 'LEASE_LOST' }, { status: 409 })
        );
        expect(await boardOn(lost.fetch).renewReclaim('row-1', TOKEN)).toBe('lost');

        const gone = recorder(() => Response.json({ error: 'No such reclaim', code: 'NOT_FOUND' }, { status: 404 }));
        expect(await boardOn(gone.fetch).renewReclaim('row-1', TOKEN)).toBe('missing');
    });

    it('still throws on any other non-ok answer', async () => {
        const { fetch } = recorder(() => Response.json({ error: 'boom' }, { status: 500 }));
        const board = boardOn(fetch);

        await expect(board.ackReclaim('row-1', TOKEN)).rejects.toThrow(/500/);
        await expect(board.renewReclaim('row-1', TOKEN)).rejects.toThrow(/500/);
    });
});

describe('the complete verdict', () => {
    const job = boardJob();

    it('carries the verdict-time reclaim the board queued beside the lease state', async () => {
        // The board queues a done thread's reclaim, claimed by this worker, in the same
        // lease-guarded transaction as the verdict, so the driver reads both from the
        // one complete round trip — no separate thread read to race a follow-up's insertion against.
        const { calls, fetch } = recorder(() =>
            Response.json(
                { id: 'job-1', status: 'succeeded', threadDone: true, reclaimId: 'reclaim-1' },
                { status: 200 }
            )
        );
        const board = boardOn(fetch, 'fwt_abc');

        const verdict = await board.complete(job, { status: 'succeeded', exitCode: 0, output: '' });

        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/complete');
        expect(calls[0]!.headers.authorization).toBe('Bearer fwt_abc');
        expect(verdict).toEqual({ state: 'held', reclaimId: 'reclaim-1' });
    });

    // Defensive on purpose: a body without the field, or one that lies about its type, means
    // "no reclaim was ordered" — the tree stays, the conservative answer.
    it.each<[string, Record<string, unknown>]>([
        ['an absent', { id: 'job-1', status: 'succeeded', threadDone: true }],
        ['a null', { id: 'job-1', threadDone: false, reclaimId: null }],
        ['a non-string', { id: 'job-1', threadDone: true, reclaimId: 7 }],
        ['an empty', { id: 'job-1', threadDone: true, reclaimId: '' }],
    ])('reads %s reclaimId as no reclaim — keep the tree', async (_label, body) => {
        const { fetch } = recorder(() => Response.json(body, { status: 200 }));
        expect(await boardOn(fetch).complete(job, { status: 'succeeded', exitCode: 0, output: '' })).toEqual({
            state: 'held',
            reclaimId: null,
        });
    });

    it('answers lost with no reclaim when the board refuses the verdict with a 409', async () => {
        const { fetch } = recorder(() => Response.json({ error: 'Lease lost', code: 'LEASE_LOST' }, { status: 409 }));
        const board = boardOn(fetch);

        expect(await board.complete(job, { status: 'failed', exitCode: 1, output: 'boom' })).toEqual({
            state: 'lost',
            reclaimId: null,
        });
    });

    it('still throws on any other non-ok answer', async () => {
        // 409 is a verdict; everything else is the board being broken or the driver being wrong,
        // and neither is swallowed into a silent no-op.
        const { fetch } = recorder(() => Response.json({ error: 'No such job', code: 'NOT_FOUND' }, { status: 404 }));
        const board = boardOn(fetch);

        await expect(board.complete(job, { status: 'succeeded', exitCode: 0, output: '' })).rejects.toThrow(/404/);
    });

    it('carries failureKind on the wire when the verdict names one, and no key when it does not', async () => {
        // The structured failure kind rides the verdict like agentTurns does: present
        // only when there is one, so a success or a pre-column row is stored null, never zero-ish.
        const { calls, fetch } = recorder(() => Response.json({ id: 'job-1', threadDone: false }, { status: 200 }));
        const board = boardOn(fetch);

        await board.complete(job, { status: 'failed', exitCode: null, output: 'killed', failureKind: 'timeout' });
        expect(calls[0]!.body).toMatchObject({ failureKind: 'timeout' });

        await board.complete(job, { status: 'succeeded', exitCode: 0, output: 'done' });
        expect(calls[1]!.body).not.toHaveProperty('failureKind');
    });

    it('carries failureCause beside the kind when set, and no key when null or absent (#581)', async () => {
        const { calls, fetch } = recorder(() => Response.json({ id: 'job-1', threadDone: false }, { status: 200 }));
        const board = boardOn(fetch);

        await board.complete(job, {
            status: 'failed',
            exitCode: 1,
            output: 'rejected',
            failureKind: 'publish',
            failureCause: 'conflict',
        });
        expect(calls[0]!.body).toMatchObject({ failureKind: 'publish', failureCause: 'conflict' });

        await board.complete(job, {
            status: 'failed',
            exitCode: null,
            output: 'k',
            failureKind: 'timeout',
            failureCause: null,
        });
        expect(calls[1]!.body).not.toHaveProperty('failureCause');

        await board.complete(job, { status: 'succeeded', exitCode: 0, output: 'done' });
        expect(calls[2]!.body).not.toHaveProperty('failureCause');
    });

    it('no longer carries a separate thread read — the answer travels on complete', () => {
        const board = boardOn(recorder(() => claimed()).fetch);
        expect('threadDone' in board).toBe(false);
    });
});

describe('the complete verdict: a refusal the board means', () => {
    it.each([400, 413])(
        'throws a BoardHttpError carrying the %i, so the retry can tell it is deterministic',
        async (status) => {
            const { fetch } = recorder(() => Response.json({ error: 'no' }, { status }));

            const refused = boardOn(fetch).complete(boardJob(), { status: 'succeeded', exitCode: 0, output: '' });

            await expect(refused).rejects.toBeInstanceOf(BoardHttpError);
            await expect(refused).rejects.toMatchObject({ status });
        }
    );
});

describe('the complete verdict: the request budget', () => {
    /** Captures the raw request bytes, which are what the route's body limit measures. */
    function rawRecorder() {
        const bodies: string[] = [];
        const fetch = (async (_url: string, init: RequestInit) => {
            bodies.push(init.body as string);
            return Response.json({ threadDone: false }, { status: 200 });
        }) as unknown as typeof globalThis.fetch;
        return { bodies, fetch };
    }
    const publication = {
        repo: 'o/r',
        prNumber: 1,
        prUrl: 'https://github.com/o/r/pull/1',
        headBranch: 'fix/1',
        baseBranch: 'main',
    };
    const evidence = { gates: 'passed' } as unknown as VerdictEvidence;
    const note = '\n[driver] published fix/1 — https://github.com/o/r/pull/1';

    it('is the route limit the board enforces', () => {
        const limits = readFileSync(new URL('../../server/src/routes/jobs/job-limits.ts', import.meta.url), 'utf8');
        expect(limits).toContain('const BODY_LIMIT_KIB = 128;');
        expect(COMPLETE_BODY_LIMIT_BYTES).toBe(128 * 1024);
    });

    it.each([
        ['control characters, six bytes each once escaped', '\u0001'],
        ['quotes and backslashes, two bytes each', '"\\'],
        ['CJK text, three bytes each', '漢字'],
    ])(
        'fits %s plus the notes into the limit, keeping the newest output and the structured fields',
        async (_l, unit) => {
            const { bodies, fetch } = rawRecorder();
            const output = `${unit.repeat(40_000)}\n[gate test] FAILED\n${unit.repeat(20_000)}${note}`;

            await boardOn(fetch).complete(boardJob(), {
                status: 'succeeded',
                exitCode: 0,
                output,
                summary: 'x'.repeat(10_000),
                failureCause: 'transport',
                evidence,
                publication,
            });

            expect(Buffer.byteLength(bodies[0]!)).toBeLessThanOrEqual(COMPLETE_BODY_LIMIT_BYTES);
            const sent = JSON.parse(bodies[0]!) as Record<string, unknown>;
            expect(sent.output).toMatch(
                /^\[driver\] \d+ bytes of the oldest output were dropped to fit the board's request limit\n/
            );
            expect((sent.output as string).endsWith(note)).toBe(true);
            expect(sent).toMatchObject({ status: 'succeeded', publication, evidence, failureCause: 'transport' });
            expect(sent.leaseToken).toBe('token-1');
        }
    );

    it('sends the full answer with the verdict and leaves it off when there is none', async () => {
        const { bodies, fetch } = rawRecorder();
        const done = { status: 'succeeded', exitCode: 0, output: 'done' } as const;

        await boardOn(fetch).complete(boardJob(), { ...done, answer: 'One.\n\nTwo.' });
        await boardOn(fetch).complete(boardJob(), done);

        expect(JSON.parse(bodies[0]!).answer).toBe('One.\n\nTwo.');
        expect('answer' in JSON.parse(bodies[1]!)).toBe(false);
    });

    it('sends an output under the limit byte for byte — the board truncates long fields itself', async () => {
        const { bodies, fetch } = rawRecorder();
        const output = 'a'.repeat(100_000);

        await boardOn(fetch).complete(boardJob(), { status: 'failed', exitCode: 1, output, summary: 's' });

        expect(JSON.parse(bodies[0]!)).toMatchObject({ output, summary: 's' });
    });
});

// Issue #821 (D1): the final envelope is staged on the board under the lease before the verdict and
// the teardown — the very body `complete` sends, so the board's fingerprint of both is one.
describe('the staged conclusion', () => {
    const job = boardJob();
    const verdict = {
        status: 'failed',
        exitCode: 1,
        output: 'boom',
        failureKind: 'gate',
        failureCause: 'verification',
    } as const;

    it('posts complete’s fitted body to the conclusion route, with the lease length beside it', async () => {
        const { calls, fetch } = recorder(() => Response.json({ id: 'job-1', status: 'failed' }, { status: 200 }));
        const board = boardOn(fetch, 'fwt_abc');

        expect(await board.stageConclusion(job, verdict)).toBe('held');
        await board.complete(job, verdict);

        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/conclusion');
        expect(calls[0]!.headers.authorization).toBe('Bearer fwt_abc');
        expect(calls[0]!.body).toEqual({ ...(calls[1]!.body as object), leaseSeconds: 300 });
    });

    it('fits a long output exactly as complete does', async () => {
        const { calls, fetch } = recorder(() => Response.json({ threadDone: false }, { status: 200 }));
        const board = boardOn(fetch);
        const long = { status: 'failed', exitCode: 1, output: '\u0001'.repeat(60_000) } as const;

        await board.stageConclusion(job, long);
        await board.complete(job, long);

        const { leaseSeconds: _lease, ...staged } = calls[0]!.body as Record<string, unknown>;
        expect(staged).toEqual(calls[1]!.body);
        expect(staged.output).toMatch(/^\[driver\] \d+ bytes of the oldest output were dropped/);
    });

    it.each<[string, string, number, Record<string, unknown>]>([
        ['a lost lease', 'lost', 409, { code: 'LEASE_LOST' }],
        ['a different staged conclusion', 'conflict', 409, { code: 'CONCLUSION_CONFLICT' }],
        ['a removed thread', 'removed', 404, { code: 'NOT_FOUND' }],
    ])('reads %s as %s', async (_what, answer, status, body) => {
        const { fetch } = recorder(() => Response.json(body, { status }));

        expect(await boardOn(fetch).stageConclusion(job, verdict)).toBe(answer);
    });

    it('throws a 5xx for the retry to take', async () => {
        const { fetch } = recorder(() => Response.json({ error: 'down' }, { status: 503 }));

        await expect(boardOn(fetch).stageConclusion(job, verdict)).rejects.toMatchObject({ status: 503 });
    });

    it('is a route limit the board leaves room for beside complete’s', () => {
        const limits = readFileSync(new URL('../../server/src/routes/jobs/job-limits.ts', import.meta.url), 'utf8');
        expect(limits).toContain('export const CONCLUSION_BODY_LIMIT = BODY_LIMIT + CONTROL_BODY_LIMIT;');
    });

    it('reads a complete the staged conclusion refuses as lost, flagged as the conflict', async () => {
        const { fetch } = recorder(() => Response.json({ code: 'CONCLUSION_CONFLICT' }, { status: 409 }));

        expect(await boardOn(fetch).complete(job, verdict)).toEqual({ state: 'lost', reclaimId: null, conflict: true });
    });
});

describe('the phase checkpoints (issue #829)', () => {
    const job = boardJob();
    const row = { phase: 'gates', claimSeq: 2, tree: 'h:2', result: { verdict: 'passed' } };

    it('writes a checkpoint under the lease token and reads the run’s back', async () => {
        const write = recorder(() => Response.json({ id: 'job-1', phase: 'gates' }));
        const board = boardOn(write.fetch, 'fwt_abc');
        expect(
            await board.phaseCheckpoint(job, {
                runClaimSeq: 2,
                phase: 'gates',
                tree: 'h:2',
                result: { verdict: 'passed' },
            })
        ).toBe('ok');
        expect(write.calls[0]!.url).toBe('http://board/api/jobs/job-1/phase-checkpoint');
        expect(write.calls[0]!.headers.authorization).toBe('Bearer fwt_abc');
        expect(write.calls[0]!.body).toEqual({
            leaseToken: job.leaseToken,
            runClaimSeq: 2,
            phase: 'gates',
            tree: 'h:2',
            result: { verdict: 'passed' },
        });

        const read = recorder(() => Response.json({ checkpoints: [row] }));
        expect(await boardOn(read.fetch).phaseCheckpoints(job, 2)).toEqual([row]);
        expect(read.calls[0]!.url).toBe('http://board/api/jobs/job-1/phase-checkpoints');
        expect(read.calls[0]!.body).toEqual({ leaseToken: job.leaseToken, runClaimSeq: 2 });
    });

    it('reads an empty answer as no checkpoints, not as an unreadable one', async () => {
        const { fetch } = recorder(() => Response.json({ checkpoints: [] }));
        expect(await boardOn(fetch).phaseCheckpoints(job, 2)).toEqual([]);
    });

    it.each<[string, () => Response]>([
        ['a 409', () => Response.json({ code: 'LEASE_LOST' }, { status: 409 })],
        ['a 404', () => Response.json({ code: 'NOT_FOUND' }, { status: 404 })],
        ['a 500', () => Response.json({ error: 'down' }, { status: 500 })],
        ['a body that is not JSON', () => new Response('<html>', { status: 200 })],
        ['no checkpoints field', () => Response.json({})],
        ['an unknown phase', () => Response.json({ checkpoints: [{ ...row, phase: 'merge' }] })],
        ['a fractional claim', () => Response.json({ checkpoints: [{ ...row, claimSeq: 1.5 }] })],
        ['a numeric tree', () => Response.json({ checkpoints: [{ ...row, tree: 7 }] })],
        ['a duplicated phase', () => Response.json({ checkpoints: [row, row] })],
        ['a row that is not an object', () => Response.json({ checkpoints: [null] })],
    ])('reads %s as unreadable, never as empty', async (_what, respond) => {
        const { fetch } = recorder(respond);
        expect(await boardOn(fetch).phaseCheckpoints(job, 2)).toBeNull();
    });

    it('reads a rejected fetch and an aborted signal as unreadable', async () => {
        const failing = (async () => {
            throw new Error('connection reset');
        }) as unknown as typeof globalThis.fetch;
        expect(await boardOn(failing).phaseCheckpoints(job, 2)).toBeNull();
        const { fetch } = recorder(() => Response.json({ checkpoints: [row] }));
        const aborted = AbortSignal.abort();
        const slow = ((_url: string, init: RequestInit) =>
            init.signal?.aborted ? Promise.reject(init.signal.reason) : fetch(_url, init)) as unknown as typeof fetch;
        expect(await boardOn(slow).phaseCheckpoints(job, 2, aborted)).toBeNull();
    });

    it.each<[string, () => Response, string]>([
        ['a lost lease', () => Response.json({ code: 'LEASE_LOST' }, { status: 409 }), 'lost'],
        [
            'a conflicting run claim',
            () => Response.json({ code: 'PHASE_CHECKPOINT_CONFLICT' }, { status: 409 }),
            'rejected',
        ],
        ['a removed thread', () => Response.json({ code: 'NOT_FOUND' }, { status: 404 }), 'lost'],
        ['a 400', () => Response.json({ code: 'BAD_BODY' }, { status: 400 }), 'rejected'],
        ['a 500', () => Response.json({ error: 'down' }, { status: 500 }), 'rejected'],
    ])('answers a write refused with %s as %s', async (_what, respond, answer) => {
        const { fetch } = recorder(respond);
        expect(
            await boardOn(fetch).phaseCheckpoint(job, { runClaimSeq: 2, phase: 'gates', tree: null, result: {} })
        ).toBe(answer);
    });

    it('never throws on a rejected fetch', async () => {
        const failing = (async () => {
            throw new Error('connection reset');
        }) as unknown as typeof globalThis.fetch;
        expect(
            await boardOn(failing).phaseCheckpoint(job, { runClaimSeq: 2, phase: 'gates', tree: null, result: {} })
        ).toBe('rejected');
    });
});

describe('the driver’s GitHub credential surface', () => {
    it('has no GitHub token client', () => {
        expect(existsSync(new URL('../src/board/github-credential-call.ts', import.meta.url))).toBe(false);
        const source = readFileSync(new URL('../src/board/board.ts', import.meta.url), 'utf8');
        for (const name of ['githubCredential', 'githubGrant', 'GithubGrant', 'credentials/github']) {
            expect(source).not.toContain(name);
        }
        expect(endpointOf('http://board/api/jobs/job-1/credentials/github', 'http://board')).toBe('other');
    });
});
describe('the start commit write', () => {
    const job = boardJob();
    const revisions = { head: 'a1'.repeat(20), base: 'b2'.repeat(20) };

    it('writes the start commit under the lease token', async () => {
        const write = recorder(() => Response.json({ id: 'job-1', recorded: true }));
        expect(await boardOn(write.fetch, 'fwt_abc').startRevision(job, revisions)).toBe('ok');
        expect(write.calls[0]!.url).toBe('http://board/api/jobs/job-1/start-revision');
        expect(write.calls[0]!.headers.authorization).toBe('Bearer fwt_abc');
        expect(write.calls[0]!.body).toEqual({ leaseToken: job.leaseToken, ...revisions });
    });

    it.each([
        ['a removed thread', () => Response.json({ code: 'NOT_FOUND' }, { status: 404 }), 'lost'],
        ['a lost lease', () => Response.json({ code: 'LEASE_LOST' }, { status: 409 }), 'lost'],
        ['a 400', () => Response.json({ code: 'BAD_BODY' }, { status: 400 }), 'rejected'],
        ['a 500', () => Response.json({ error: 'down' }, { status: 500 }), 'rejected'],
    ])('answers a refused or failed start-commit write without throwing (%s)', async (_what, respond, answer) => {
        const { fetch } = recorder(respond);
        expect(await boardOn(fetch).startRevision(job, revisions)).toBe(answer);
    });

    it('answers a rejected fetch as rejected without throwing', async () => {
        const failing = (async () => {
            throw new Error('connection reset');
        }) as unknown as typeof globalThis.fetch;
        expect(await boardOn(failing).startRevision(job, revisions)).toBe('rejected');
    });
});

describe('the confirmation of a read-only start commit', () => {
    const job = boardJob();
    const revisions = { head: 'a1'.repeat(20), base: 'b2'.repeat(20) };
    const STORED = 'c3'.repeat(20);

    it('answers the commit the board holds, recorded now or before', async () => {
        const write = recorder(() => Response.json({ id: 'job-1', recorded: false, startRevision: STORED }));
        expect(await boardOn(write.fetch).confirmStartRevision(job, revisions)).toEqual({
            state: 'stored',
            revision: STORED,
        });
        expect(write.calls[0]!.body).toEqual({ leaseToken: job.leaseToken, ...revisions });
    });

    it.each([
        ['a removed thread', () => Response.json({ code: 'NOT_FOUND' }, { status: 404 }), 'lost'],
        ['a lost lease', () => Response.json({ code: 'LEASE_LOST' }, { status: 409 }), 'lost'],
        ['a refused body', () => Response.json({ code: 'BAD_BODY' }, { status: 400 }), 'refused'],
        [
            'a 403 of a driver credential that does not cover the organization',
            () => Response.json({ code: 'FORBIDDEN' }, { status: 403 }),
            'unconfirmed',
        ],
        ['a 400 of another kind', () => Response.json({ code: 'TOO_LARGE' }, { status: 400 }), 'unconfirmed'],
        ['a 500', () => Response.json({ error: 'down' }, { status: 500 }), 'unconfirmed'],
        ['a 503', () => Response.json({ code: 'UNAVAILABLE' }, { status: 503 }), 'unconfirmed'],
        [
            'a 401 of a rotating credential',
            () => Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 }),
            'unconfirmed',
        ],
        ['an answer that names no commit', () => Response.json({ id: 'job-1', recorded: true }), 'unconfirmed'],
        ['a malformed commit', () => Response.json({ startRevision: 'main' }), 'unconfirmed'],
        ['an unreadable body', () => new Response('<html>', { status: 200 }), 'unconfirmed'],
        ['a 400 the board did not give', () => new Response('bad gateway', { status: 400 }), 'unconfirmed'],
    ])('reads %s without throwing', async (_what, respond, state) => {
        const { fetch } = recorder(respond);
        expect(await boardOn(fetch).confirmStartRevision(job, revisions)).toMatchObject({ state });
    });

    it('reads a rejected fetch as unconfirmed', async () => {
        const failing = (async () => {
            throw new Error('connection reset');
        }) as unknown as typeof globalThis.fetch;
        expect(await boardOn(failing).confirmStartRevision(job, revisions)).toMatchObject({ state: 'unconfirmed' });
    });
});

describe('the runner’s artifact publish', () => {
    const job = boardJob();
    const input = { key: 'k1', name: 'plan', mediaType: 'text/markdown', body: '# plan' };
    const version = { id: 'v-1', name: 'plan', version: 2, sha256: 'abc' };

    it('posts the document and the key under the lease and reads the version', async () => {
        const { calls, fetch } = recorder(() => Response.json(version, { status: 201 }));
        expect(await boardOn(fetch).publishArtifact(job, input)).toEqual({
            kind: 'published',
            version: { id: 'v-1', name: 'plan', version: 2 },
        });
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/artifact-versions');
        expect(calls[0]!.body).toEqual({ leaseToken: 'token-1', ...input });
    });

    it('reads 409 LEASE_LOST as lost, a coded 404 as removed and a recorded stop as stopping', async () => {
        const lost = recorder(() => Response.json({ code: 'LEASE_LOST' }, { status: 409 }));
        expect(await boardOn(lost.fetch).publishArtifact(job, input)).toEqual({ kind: 'lost' });
        const gone = recorder(() => Response.json({ error: 'No such job', code: 'NOT_FOUND' }, { status: 404 }));
        expect(await boardOn(gone.fetch).publishArtifact(job, input)).toEqual({ kind: 'removed' });
        const stopping = recorder(() => Response.json({ code: 'ARTIFACT_PUBLISH_STOPPING' }, { status: 423 }));
        expect(await boardOn(stopping.fetch).publishArtifact(job, input)).toEqual({ kind: 'stopping' });
    });

    it.each([
        [400, 'BAD_ARTIFACT_VERSION'],
        [413, 'ARTIFACT_VERSION_TOO_LARGE'],
        [422, 'ARTIFACT_VERSION_NOT_PUBLISHABLE'],
        [403, 'ARTIFACT_VERSION_NOT_AUTHORIZED'],
        [429, 'PLAN_LIMIT'],
    ])('reads a %i with the artifact code %s as the board’s refusal, with its reason', async (status, code) => {
        const refused = recorder(() => Response.json({ error: 'too big', code }, { status }));
        expect(await boardOn(refused.fetch).publishArtifact(job, input)).toEqual({
            kind: 'refused',
            message: 'too big',
        });
    });

    it.each([
        ['a 403 with no code', () => Response.json({ error: 'no' }, { status: 403 })],
        ['a 403 with another code', () => Response.json({ error: 'no', code: 'FORBIDDEN' }, { status: 403 })],
        ['a 401 with a code', () => Response.json({ error: 'no', code: 'UNAUTHORIZED' }, { status: 401 })],
        ['a 409 with another code', () => Response.json({ code: 'ARTIFACT_CONFLICT' }, { status: 409 })],
        ['a 404 with another code', () => Response.json({ code: 'ARTIFACT_VERSION_NOT_FOUND' }, { status: 404 })],
        ['a 400 with another code', () => Response.json({ code: 'BAD_LEASE' }, { status: 400 })],
    ])(
        'throws on %s: a refused driver credential or another cause is no verdict about the document',
        async (_n, answer) => {
            const { fetch } = recorder(answer);
            await expect(boardOn(fetch).publishArtifact(job, input)).rejects.toThrow();
        }
    );

    it('an older board’s 404, which carries no code, is unsupported and not a removed job', async () => {
        const older = recorder(() => Response.json({ error: 'Not found' }, { status: 404 }));
        expect(await boardOn(older.fetch).publishArtifact(job, input)).toEqual({ kind: 'unsupported' });
    });

    it.each([{}, { id: 'v-1' }, { id: 1, name: 'plan', version: 1 }])(
        'throws on a 200 that is no version (%j), never decides',
        async (body) => {
            const { fetch } = recorder(() => Response.json(body, { status: 200 }));
            await expect(boardOn(fetch).publishArtifact(job, input)).rejects.toThrow();
        }
    );

    it('throws on a 5xx, which the caller retries with the same key', async () => {
        const { fetch } = recorder(() => new Response('later', { status: 503 }));
        await expect(boardOn(fetch).publishArtifact(job, input)).rejects.toThrow('503');
    });
});

describe('the calls about a subtask’s source', () => {
    const job = boardJob();

    it('reports the identity under the lease and reads `recorded` and `replaced`', async () => {
        const write = recorder(() => Response.json({ state: 'replaced' }));
        expect(await boardOn(write.fetch).recordSourceVolume(job, 'root@uid')).toEqual({ state: 'replaced' });
        expect(write.calls[0]!.body).toEqual({ leaseToken: job.leaseToken, identity: 'root@uid' });
        expect(write.calls[0]!.url).toContain(`/api/jobs/${job.id}/source-volume`);
        const recorded = recorder(() => Response.json({ state: 'recorded' }));
        expect(await boardOn(recorded.fetch).recordSourceVolume(job, 'root@uid')).toEqual({ state: 'recorded' });
    });

    it.each([
        [
            'a board without the route (404)',
            () => Response.json({ code: 'NOT_FOUND' }, { status: 404 }),
            { state: 'lost' },
        ],
        ['a lost lease', () => Response.json({ code: 'LEASE_LOST' }, { status: 409 }), { state: 'lost' }],
        ['a 503, to be asked again', () => new Response('', { status: 503 }), { state: 'unconfirmed', retry: true }],
        ['a 500', () => new Response('', { status: 500 }), { state: 'unconfirmed', retry: false }],
        ['an answer that says neither', () => Response.json({ state: 'maybe' }), { state: 'unconfirmed' }],
        ['an unreadable body', () => new Response('<html>'), { state: 'unconfirmed' }],
    ])('reads %s without throwing', async (_what, respond, expected) => {
        expect(await boardOn(recorder(respond).fetch).recordSourceVolume(job, 'x')).toMatchObject(expected);
    });

    it('reads a rejected fetch as unconfirmed', async () => {
        const failing = (async () => {
            throw new Error('connection reset');
        }) as unknown as typeof globalThis.fetch;
        expect(await boardOn(failing).recordSourceVolume(job, 'x')).toMatchObject({ state: 'unconfirmed' });
    });

    it('answers the fingerprint the run holds, which may be the first attempt’s', async () => {
        const write = recorder(() => Response.json({ fingerprint: 'first' }));
        expect(await boardOn(write.fetch).sourceFingerprint(job, 'second')).toEqual({
            state: 'stored',
            fingerprint: 'first',
        });
        expect(write.calls[0]!.body).toEqual({ leaseToken: job.leaseToken, fingerprint: 'second' });
        expect(await boardOn(recorder(() => Response.json({})).fetch).sourceFingerprint(job, 'x')).toMatchObject({
            state: 'unconfirmed',
        });
    });
});

describe('the runner’s result submission', () => {
    const job = boardJob();
    const input = { schema: 'result/v1', payload: { summary: 'done' } };

    it('posts the schema and payload under the lease and reads that it was kept', async () => {
        const { calls, fetch } = recorder(() =>
            Response.json({ schema: 'result/v1', claimSeq: 1, size: 20 }, { status: 201 })
        );
        expect(await boardOn(fetch).submitResult(job, input)).toEqual({ kind: 'submitted' });
        expect(calls[0]!.url).toBe('http://board/api/jobs/job-1/result');
        expect(calls[0]!.body).toEqual({ leaseToken: 'token-1', ...input });
    });

    it('reads 409 LEASE_LOST as lost, a coded 404 as removed and a recorded stop as stopping', async () => {
        const lost = recorder(() => Response.json({ code: 'LEASE_LOST' }, { status: 409 }));
        expect(await boardOn(lost.fetch).submitResult(job, input)).toEqual({ kind: 'lost' });
        const gone = recorder(() => Response.json({ error: 'No such job', code: 'NOT_FOUND' }, { status: 404 }));
        expect(await boardOn(gone.fetch).submitResult(job, input)).toEqual({ kind: 'removed' });
        const stopping = recorder(() => Response.json({ code: 'RESULT_SUBMIT_STOPPING' }, { status: 423 }));
        expect(await boardOn(stopping.fetch).submitResult(job, input)).toEqual({ kind: 'stopping' });
        // The artifact route's stop code is no stop of this route.
        const other = recorder(() => Response.json({ code: 'ARTIFACT_PUBLISH_STOPPING' }, { status: 423 }));
        await expect(boardOn(other.fetch).submitResult(job, input)).rejects.toThrow();
    });

    it.each([
        [400, 'BAD_RESULT'],
        [413, 'RESULT_TOO_LARGE'],
        [422, 'RESULT_NOT_SUBMITTABLE'],
        [403, 'ARTIFACT_VERSION_NOT_AUTHORIZED'],
    ])('reads a %i with the code %s as the board’s refusal, with its reason', async (status, code) => {
        const refused = recorder(() => Response.json({ error: 'summary is text', code }, { status }));
        expect(await boardOn(refused.fetch).submitResult(job, input)).toEqual({
            kind: 'refused',
            message: 'summary is text',
        });
    });

    it.each([
        ['a 403 with no code', () => Response.json({ error: 'no' }, { status: 403 })],
        ['a 400 with the artifact code', () => Response.json({ code: 'BAD_ARTIFACT_VERSION' }, { status: 400 })],
        ['a 409 with another code', () => Response.json({ code: 'ARTIFACT_CONFLICT' }, { status: 409 })],
        ['a 200 that names no schema', () => Response.json({}, { status: 200 })],
        ['a 5xx', () => new Response('later', { status: 503 })],
    ])('throws on %s: no verdict about the payload', async (_n, answer) => {
        const { fetch } = recorder(answer);
        await expect(boardOn(fetch).submitResult(job, input)).rejects.toThrow();
    });

    it('an older board’s 404, which carries no code, is unsupported and not a removed job', async () => {
        const older = recorder(() => Response.json({ error: 'Not found' }, { status: 404 }));
        expect(await boardOn(older.fetch).submitResult(job, input)).toEqual({ kind: 'unsupported' });
    });
});
