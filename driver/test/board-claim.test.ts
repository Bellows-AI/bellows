import { describe, expect, it } from 'vitest';
import { createBoard } from '../src/board/board.js';
import { parseClaim } from '../src/board/board-claim.js';

const WIRE = {
    id: 'job-1',
    command: 'echo hi',
    attempts: 1,
    claimSeq: 1,
    leaseToken: 'token-1',
    // The telemetry export credential the runner's config is rendered with: no claim runs without it.
    ingestToken: 'ingest-1',
    leaseExpiresAt: '2026-08-21T12:05:00.000Z',
};

const malformedOf = (raw: unknown) => {
    const parsed = parseClaim(raw);
    return 'malformed' in parsed ? parsed.malformed : null;
};

/** The claim's source volume: the thread whose volume a subtask reads at `/source`. */
describe('parseClaim: the source volume', () => {
    const SOURCE = '11111111-1111-4111-8111-111111111111';
    const claimOf = (raw: unknown) => {
        const parsed = parseClaim(raw);
        if (!('claim' in parsed)) throw new Error(`malformed: ${parsed.malformed.join(',')}`);
        return parsed.claim;
    };

    it('a claim without the field is unchanged', () => {
        const claim = claimOf(WIRE);
        expect('sourceVolume' in claim || 'sourceVolumeFault' in claim).toBe(false);
    });

    it('keeps a source named by a uuid', () => {
        const claim = claimOf({ ...WIRE, sourceVolume: { rootJobId: SOURCE, identity: null, repo: null } });
        expect(claim.sourceVolume).toEqual({ rootJobId: SOURCE, repo: null, recorded: null });
        expect('sourceVolumeFault' in claim).toBe(false);
    });

    it('reads the identity the board holds into a field of its own, never into the resolved one', () => {
        const claim = claimOf({ ...WIRE, sourceVolume: { rootJobId: SOURCE, identity: 'uid-1', repo: 'acme/app' } });
        expect(claim.sourceVolume).toEqual({ rootJobId: SOURCE, repo: 'acme/app', recorded: 'uid-1' });
        expect(claim.sourceVolume?.identity).toBeUndefined();
    });

    it.each([
        ['null', null],
        ['a string', SOURCE],
        ['an array', [SOURCE]],
        ['no root', {}],
        ['a root that is no string', { rootJobId: 7 }],
        ['an empty root', { rootJobId: '' }],
        ['no identity', { rootJobId: SOURCE, repo: null }],
        ['an identity that is no string', { rootJobId: SOURCE, identity: 7, repo: null }],
        ['an empty identity', { rootJobId: SOURCE, identity: '', repo: null }],
        ['no repo', { rootJobId: SOURCE, identity: null }],
        ['a repo that is no string', { rootJobId: SOURCE, identity: null, repo: 7 }],
        ['an empty repo', { rootJobId: SOURCE, identity: null, repo: '' }],
    ])('a source with %s is kept as a fault, never as a source', (_, sourceVolume) => {
        const claim = claimOf({ ...WIRE, sourceVolume });
        expect('sourceVolume' in claim).toBe(false);
        expect(claim.sourceVolumeFault).toBe(true);
    });
});

describe('parseClaim', () => {
    it('reads a well-formed claim into the job', () => {
        const parsed = parseClaim({ ...WIRE, env: { A: '1' }, repo: 'o/r', agent: false, baseBranch: null });
        expect('claim' in parsed && parsed.claim.id).toBe('job-1');
    });

    it('the claim keeps the thread start commit', () => {
        const kept = parseClaim({ ...WIRE, startRevision: '2222222222222222222222222222222222222222' });
        expect('claim' in kept && kept.claim.startRevision).toBe('2222222222222222222222222222222222222222');
        expect(malformedOf({ ...WIRE, startRevision: 7 })).toEqual(['startRevision']);
    });

    it('keeps the board’s decision on its tools, and a decision that is no boolean is malformed', () => {
        for (const decided of [true, false]) {
            const kept = parseClaim({ ...WIRE, boardTools: decided });
            expect('claim' in kept && kept.claim.boardTools).toBe(decided);
        }
        expect(malformedOf({ ...WIRE, boardTools: 'yes' })).toEqual(['boardTools']);
        expect(malformedOf({ ...WIRE, boardTools: null })).toEqual(['boardTools']);
    });

    it('keeps the replay start revision, and refuses one that is not a string', () => {
        const kept = parseClaim({ ...WIRE, replayStartRevision: '1111111111111111111111111111111111111111' });
        expect('claim' in kept && kept.claim.replayStartRevision).toBe('1111111111111111111111111111111111111111');
        expect(malformedOf({ ...WIRE, replayStartRevision: 7 })).toEqual(['replayStartRevision']);
    });

    it('keeps the board’s commit identity, and refuses one that is not a name and an email', () => {
        const gitIdentity = { name: 'app[bot]', email: '1+app[bot]@users.noreply.github.com' };
        const kept = parseClaim({ ...WIRE, gitIdentity });
        expect('claim' in kept && kept.claim.gitIdentity).toEqual(gitIdentity);
        expect(malformedOf({ ...WIRE, gitIdentity: { name: 'x' } })).toEqual(['gitIdentity']);
    });

    it('keeps the run’s first claim time, and refuses one that is not a string', () => {
        const kept = parseClaim({ ...WIRE, runStartedAt: '2026-08-21T12:00:00.000Z' });
        expect('claim' in kept && kept.claim.runStartedAt).toBe('2026-08-21T12:00:00.000Z');
        expect(malformedOf({ ...WIRE, runStartedAt: 5 })).toEqual(['runStartedAt']);
        expect('claim' in parseClaim(WIRE) && 'runStartedAt' in (parseClaim(WIRE) as { claim: object }).claim).toBe(
            false
        );
    });

    it('keeps the organization key the board issued, and drops one that is not a string', () => {
        const keyed = parseClaim({ ...WIRE, orgKey: 'org-key' });
        expect('claim' in keyed && keyed.claim.orgKey).toBe('org-key');
        const odd = parseClaim({ ...WIRE, orgKey: 7 });
        expect('claim' in odd && 'orgKey' in odd.claim).toBe(false);
    });

    it.each(Object.keys(WIRE))('refuses a claim missing %s', (field) => {
        const { [field]: _dropped, ...rest } = WIRE as Record<string, unknown>;
        expect(malformedOf(rest)).toEqual([field]);
    });

    it.each([
        ['id', 7],
        ['leaseToken', null],
        ['claimSeq', '1'],
        ['attempts', Number.NaN],
        ['repo', 5],
        ['env', { A: 1 }],
        ['env', 'A=1'],
        ['agent', true],
        ['gates', { image: 1 }],
        ['maxAttempts', '3'],
        ['workspacePath', 4],
        ['rootJobId', 4],
        ['gateEnv', [] as unknown],
        ['taskGeneration', 'x'],
    ])('refuses a claim whose %s is %j', (field, value) => {
        expect(malformedOf({ ...WIRE, [field]: value })).toEqual([field]);
    });

    const READ = { ...WIRE, access: 'read', publish: false };

    it('keeps the access of a read-only claim, whose missing pin is said and never sent as text', () => {
        const pinned = parseClaim({ ...READ, startRevision: 'a'.repeat(40) });
        expect('claim' in pinned && [pinned.claim.access, pinned.claim.startRevision]).toEqual([
            'read',
            'a'.repeat(40),
        ]);
        const open = parseClaim({ ...READ, startRevision: null });
        expect('claim' in open && [open.claim.access, 'startRevision' in open.claim]).toEqual(['read', false]);
        const plain = parseClaim(WIRE);
        expect('claim' in plain && 'access' in plain.claim).toBe(false);
    });

    it('an unknown access value, or a read-only claim without startRevision, is malformed', () => {
        for (const access of ['admin', 'READ', '', null, true, 1]) {
            expect([access, malformedOf({ ...READ, access, startRevision: null })]).toEqual([access, ['access']]);
        }
        expect(malformedOf(READ)).toEqual(['startRevision']);
        for (const startRevision of ['main', 'a'.repeat(39), 'A'.repeat(40), 7]) {
            expect(malformedOf({ ...READ, startRevision })).toEqual(['startRevision']);
        }
        // Null means "none recorded" only on a claim that always says it.
        expect(malformedOf({ ...WIRE, startRevision: null })).toEqual(['startRevision']);
    });

    it('a read-only claim that may publish is malformed', () => {
        for (const publish of [undefined, true]) {
            expect(malformedOf({ ...READ, publish, startRevision: null })).toEqual(['publish']);
        }
    });

    it.each([null, undefined, 'claim', 7, []])('refuses a claim that is %j', (raw) => {
        expect(malformedOf(raw)).toEqual(['claim']);
    });

    it('names every offending field', () => {
        expect(malformedOf({ ...WIRE, id: 1, env: 2 })).toEqual(['id', 'env']);
    });

    // A class name off the wire picks where agent code runs: a value of the wrong type is the board
    // breaking its contract, left to the lease, never read as "the default class".
    it('a non-string runnerClass is a malformed claim', () => {
        expect(malformedOf({ ...WIRE, runnerClass: 5 })).toEqual(['runnerClass']);
        expect(malformedOf({ ...WIRE, runnerClass: { name: 'sandbox' } })).toEqual(['runnerClass']);
        const named = parseClaim({ ...WIRE, runnerClass: 'sandbox' });
        expect('claim' in named && named.claim.runnerClass).toBe('sandbox');
        for (const wire of [WIRE, { ...WIRE, runnerClass: null }]) {
            const parsed = parseClaim(wire);
            expect('claim' in parsed && parsed.claim.runnerClass).toBeNull();
        }
    });
});

describe('the board client on a malformed claim', () => {
    const boardOn = (body: string, onMalformedClaim: (fields: string[]) => void) =>
        createBoard({
            url: 'http://board',
            leaseSeconds: 300,
            onMalformedClaim,
            fetch: (async () => new Response(body, { status: 200 })) as unknown as typeof globalThis.fetch,
        });

    it('the claim request announces subtasks, beside read-only runs', async () => {
        const sent: unknown[] = [];
        const board = createBoard({
            url: 'http://board',
            leaseSeconds: 300,
            fetch: (async (_url: unknown, init: RequestInit) => {
                sent.push(JSON.parse(String(init.body)));
                return new Response(null, { status: 204 });
            }) as unknown as typeof globalThis.fetch,
        });
        await board.claim('w');
        expect(sent).toEqual([{ worker: 'w', leaseSeconds: 300, readOnlyRuns: true, subtasks: true }]);
    });

    it('the full driver’s request names its askers, and a claim carries the run whose slot it uses', async () => {
        const sent: { url: string; body: unknown }[] = [];
        const askerSlotOf = '0000000a-1111-4111-8111-111111111111';
        const board = createBoard({
            url: 'http://board',
            leaseSeconds: 300,
            fetch: (async (url: string, init: RequestInit) => {
                sent.push({ url, body: JSON.parse(String(init.body)) });
                return new Response(JSON.stringify({ ...WIRE, askerSlotOf }), { status: 200 });
            }) as unknown as typeof globalThis.fetch,
        });
        const claimed = await board.claimSubtask('w', ['a', 'b']);
        expect(sent).toEqual([
            {
                url: 'http://board/api/jobs/claim-subtask',
                body: { worker: 'w', leaseSeconds: 300, readOnlyRuns: true, subtasks: true, askers: ['a', 'b'] },
            },
        ]);
        expect(claimed?.askerSlotOf).toBe(askerSlotOf);
    });

    it('the subtask poll reports the same outcomes as the claim: idle, claimed, malformed and error', async () => {
        const outcomes: string[] = [];
        const answers: (() => Response | Promise<Response>)[] = [
            () => new Response(null, { status: 204 }),
            () => new Response(JSON.stringify(WIRE), { status: 200 }),
            () => new Response('{}', { status: 200 }),
            () => Promise.reject(new Error('down')),
        ];
        const board = createBoard({
            url: 'http://board',
            leaseSeconds: 300,
            onPoll: (outcome) => outcomes.push(outcome),
            onMalformedClaim: () => undefined,
            fetch: (async () => answers.shift()!()) as unknown as typeof globalThis.fetch,
        });
        await board.claimSubtask('w', ['a']);
        await board.claimSubtask('w', ['a']);
        await board.claimSubtask('w', ['a']);
        await board.claimSubtask('w', ['a']).catch(() => undefined);
        expect(outcomes).toEqual(['idle', 'claimed', 'malformed', 'error']);
    });

    it('reads a missing or malformed askerSlotOf as no slot of an asker', () => {
        for (const askerSlotOf of [undefined, null, '', 7, {}]) {
            const parsed = parseClaim({ ...WIRE, askerSlotOf });
            expect('claim' in parsed && parsed.claim.askerSlotOf).toBeUndefined();
        }
    });

    it('announces that this driver knows a read-only run', async () => {
        const sent: unknown[] = [];
        const board = createBoard({
            url: 'http://board',
            leaseSeconds: 300,
            fetch: (async (_url: unknown, init: RequestInit) => {
                sent.push(JSON.parse(String(init.body)));
                return new Response(null, { status: 204 });
            }) as unknown as typeof globalThis.fetch,
        });
        await board.claim('w');
        expect(sent).toEqual([{ worker: 'w', leaseSeconds: 300, readOnlyRuns: true, subtasks: true }]);
    });

    it('reports it and returns no job, leaving the lease to expire', async () => {
        const seen: string[][] = [];
        const job = await boardOn(JSON.stringify({ ...WIRE, leaseToken: undefined }), (f) => seen.push(f)).claim('w');
        expect(job).toBeNull();
        expect(seen).toEqual([['leaseToken']]);
    });

    it('treats an unparseable body the same way', async () => {
        const seen: string[][] = [];
        expect(await boardOn('<html>', (f) => seen.push(f)).claim('w')).toBeNull();
        expect(seen).toEqual([['claim']]);
    });
});
