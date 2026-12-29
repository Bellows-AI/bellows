import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import type { CheckpointRead } from '../src/board/board-checkpoint.js';
import { taskVolumeName } from '../src/task-volume.js';
import { EXECUTORS, type Read, readOnlyClaim } from './fixtures/read-only-executors.js';

/**
 * Which claims of a read-only thread check out and which continue (docs/agents.md), through each executor's real
 * `syncCheckout`: the thread's recorded start commit (the pin), the session and the volume decide, never the branch.
 */
const PIN = 'a'.repeat(40);
const SESSION = '66666666-6666-4666-8666-666666666666';
const job = readOnlyClaim;

const checkpoint = (over: object = {}): CheckpointRead => ({
    state: 'found',
    checkpoint: {
        bytes: 4,
        truncated: false,
        superseded: false,
        chunks: [{ offset: 0, length: 4, sha256: 'd'.repeat(64) }],
        ...over,
    },
});
const NONE: CheckpointRead = { state: 'none' };

/** What the one sync step was told: the pin, `keep`, `restore`, or nothing of the three. */
const modeOf = (env: Record<string, string> | undefined) => ({
    ...(env?.START_REVISION === undefined ? {} : { pin: env.START_REVISION }),
    ...(env?.KEEP_TREE === undefined ? {} : { keep: env.KEEP_TREE }),
    ...(env?.RESTORE === undefined ? {} : { restore: env.RESTORE }),
});

const CLAIMS: [string, Partial<BoardJob>][] = [
    ['a retry', { followUp: false }],
    ['a follow-up', { followUp: true }],
];

describe.each(EXECUTORS)('a read-only claim on %s', (_executor, syncOn) => {
    const sync = (claimed: BoardJob, volumes: readonly number[], read: Read) => syncOn(claimed, { volumes, read });
    const volume = (generation: number) => taskVolumeName(job(), generation);

    describe.each(CLAIMS)('%s with no recorded commit', (_claim, over) => {
        it.each([[[1]], [[2]]])('keeps what is on the volume %j and asks for its commit', async (volumes) => {
            const run = await sync(job(over), volumes, checkpoint());
            expect(run.value).toMatchObject({ ok: true });
            expect(run.steps.map(modeOf)).toEqual([{ keep: '1' }]);
            expect([run.created, run.reads]).toEqual([[], 0]);
        });

        it('checks out on a new volume where it is lost, and reads no checkpoint', async () => {
            const run = await sync(job(over), [], checkpoint());
            expect(run.value).toMatchObject({ ok: true });
            expect(run.steps.map(modeOf)).toEqual([{ keep: '1' }]);
            expect([run.created, run.reads]).toEqual([[volume(1)], 0]);
        });

        it('is refused when it names a session, on either volume', async () => {
            for (const volumes of [[], [1]]) {
                const run = await sync(job({ ...over, resumeSessionId: SESSION }), volumes, checkpoint());
                expect(run.value).toMatchObject({ ok: false, kind: 'checkpoint_unrestorable' });
                expect(run.value?.reason).toContain('no start commit is recorded');
                expect([run.steps, run.created]).toEqual([[], []]);
            }
        });
    });

    describe.each(CLAIMS)('%s with a recorded commit and no session', (claim, over) => {
        const pinned = job({ ...over, startRevision: PIN });

        it.each([[[1]], [[2]]])('is given the commit on the volume %j: kept, or created there', async (volumes) => {
            const run = await sync({ ...pinned }, volumes, NONE);
            expect(run.value).toMatchObject({ ok: true });
            expect(run.steps.map(modeOf)).toEqual([{ pin: PIN, keep: '1' }]);
            expect(run.created).toEqual([]);
        });

        it('checks out at the commit where the volume is lost and no checkpoint is stored', async () => {
            const run = await sync({ ...pinned }, [], NONE);
            expect(run.value).toMatchObject({ ok: true });
            expect(run.steps.map(modeOf)).toEqual([{ pin: PIN, keep: '1' }]);
            expect(run.created).toHaveLength(1);
        });

        it('restores a stored checkpoint only as a follow-up', async () => {
            const run = await sync({ ...pinned }, [], checkpoint());
            expect(run.value).toMatchObject({ ok: true });
            if (claim === 'a follow-up') {
                expect(run.steps).toHaveLength(2);
                expect(run.steps[0]).toMatchObject({ RESTORE_FEED: '1' });
                expect(modeOf(run.steps[1])).toEqual({ restore: '1' });
                expect(run.created).toEqual([volume(2)]);
            } else {
                expect(run.steps.map(modeOf)).toEqual([{ pin: PIN, keep: '1' }]);
            }
        });
    });

    it.each([
        ['gone', { state: 'gone' } as CheckpointRead],
        ['cut', checkpoint({ truncated: true, chunks: [] })],
    ])('a follow-up whose checkpoint is %s ends with a reason and moves to no other commit', async (_name, read) => {
        const run = await sync(job({ followUp: true, startRevision: PIN }), [], read);
        expect(run.value).toMatchObject({ ok: false, kind: 'checkpoint_unrestorable' });
        expect([run.steps, run.created]).toEqual([[], []]);
    });

    it.each([
        ['failed', async () => Promise.reject(new Error('503'))],
        ['malformed', async () => ({ state: 'unread' }) as unknown as CheckpointRead],
    ])('a %s checkpoint read starts nothing and creates no volume', async (_name, read) => {
        const run = await sync(job({ followUp: true, startRevision: PIN }), [], read as () => Promise<CheckpointRead>);
        expect(run.value?.ok ?? false).toBe(false);
        expect([run.steps, run.created]).toEqual([[], []]);
    });

    describe.each(CLAIMS)('%s that resumes a session at a recorded commit', (_claim, over) => {
        const resumed = () => job({ ...over, startRevision: PIN, resumeSessionId: SESSION });

        it('continues the tree on the volume', async () => {
            const run = await sync(resumed(), [1], NONE);
            expect(run.steps.map(modeOf)).toEqual([{ restore: '1' }]);
        });

        it('restores the checkpoint where the volume is lost, else ends with a reason', async () => {
            const restored = await sync(resumed(), [], checkpoint());
            expect(restored.steps.map(modeOf).at(-1)).toEqual({ restore: '1' });
            const none = await sync(resumed(), [], NONE);
            expect(none.value).toMatchObject({ ok: false, kind: 'checkpoint_unrestorable' });
            expect(none.created).toEqual([]);
        });
    });

    it('a replay of a read-only run starts at its own commit', async () => {
        const run = await sync(job({ replayStartRevision: PIN, startRevision: 'b'.repeat(40) }), [], NONE);
        expect(run.steps.map(modeOf)).toEqual([{ pin: PIN, keep: '1' }]);
    });

    it('a writable claim is told what it was: a first one nothing, a follow-up to restore', async () => {
        const writable = (over: Partial<BoardJob>) => job({ access: 'write', startRevision: PIN, ...over });
        expect((await sync(writable({}), [], NONE)).steps.map(modeOf)).toEqual([{}]);
        const followUp = await sync(writable({ followUp: true }), [1], NONE);
        expect(followUp.steps.map(modeOf)).toEqual([{ restore: '1' }]);
        const lost = await sync(writable({ followUp: true }), [], NONE);
        expect(lost.value).toMatchObject({ ok: false, kind: 'checkpoint_unrestorable' });
    });
});
