import { describe, expect, it } from 'vitest';
import type { Board, BoardJob } from '../src/board/board.js';
import type { CheckpointRead } from '../src/board/board-checkpoint.js';
import { loadDriverConfig } from '../src/config.js';
import { createDockerRunner } from '../src/docker/docker-runner.js';
import type { SyncResult } from '../src/publish/publish.js';
import { TASK_ROOT_LABEL, taskVolumeName } from '../src/task-volume.js';
import { fakeSteps, job as dockerJob, ok, spawnChild } from './fixtures/docker-suite.js';
import { k8sSyncRun } from './k8s-sync-step.js';

/**
 * Which claims of a read-only thread check out and which continue (docs/agents.md), through each executor's real
 * `syncCheckout`: the thread's recorded start commit (the pin), the session and the volume decide, never the branch.
 */
const ROOT = '55555555-5555-4555-8555-555555555555';
const PIN = 'a'.repeat(40);
const SESSION = '66666666-6666-4666-8666-666666666666';
const OK = '{"ok":true,"reason":null}';
const job = (over: Partial<BoardJob> = {}): BoardJob =>
    ({
        id: ROOT,
        rootJobId: ROOT,
        command: 'look',
        rootCommand: 'look',
        attempts: 1,
        maxAttempts: 3,
        lastAttempt: false,
        claimSeq: 1,
        leaseToken: '22222222-2222-4222-8222-222222222222',
        leaseExpiresAt: '2026-08-29T12:05:00.000Z',
        executorType: 'claude-code',
        executorRefusal: null,
        providerKeyFromConnection: false,
        planRefusal: null,
        skillRefusal: null,
        masterPrompt: 'Factory execution contract (factory-master-prompt/v1)',
        resumeSessionId: null,
        followUp: false,
        ownSession: false,
        continuesInterrupted: false,
        userId: '44444444-4444-4444-8444-444444444444',
        workspacePath: 'bellows/44444444-4444-4444-8444-444444444444',
        repo: 'acme/widgets',
        env: {},
        access: 'read',
        publish: false,
        ...over,
    }) as BoardJob;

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

interface Run {
    value?: SyncResult;
    error?: unknown;
    /** The env of each submitted step, the restore's told apart by `RESTORE_FEED`. */
    steps: Record<string, string>[];
    created: string[];
    reads: number;
}
type Volumes = readonly number[];
type Read = CheckpointRead | (() => Promise<CheckpointRead>);
const counted = (read: Read) => {
    const seen = { reads: 0 };
    const board: Pick<Board, 'checkpoint'> = {
        checkpoint: async () => {
            seen.reads += 1;
            return typeof read === 'function' ? read() : read;
        },
    };
    return { seen, board };
};

async function onKubernetes(claimed: BoardJob, volumes: Volumes, read: Read): Promise<Run> {
    const { seen, board } = counted(read);
    const run = await k8sSyncRun(claimed, {
        checkpoints: board,
        answer: () => OK,
        volumes: volumes.map((generation) => ({
            metadata: { name: taskVolumeName(claimed, generation), labels: { [TASK_ROOT_LABEL]: ROOT } },
        })),
    });
    const created = run.calls
        .filter((call) => call.method === 'POST' && call.path.endsWith('/persistentvolumeclaims'))
        .map((call) => (call.body as { metadata: { name: string } }).metadata.name);
    return { ...run, steps: run.steps.map((step) => step.env), created, reads: seen.reads } as Run;
}

async function onDocker(job0: BoardJob, volumes: Volumes, read: Read): Promise<Run> {
    // The control channel a loop opens before the first step.
    const claimed = { ...job0, supervisorEnv: { ...dockerJob.supervisorEnv } };
    const { seen, board } = counted(read);
    const steps = fakeSteps(() => ok(OK));
    const calls: string[][] = [];
    const exec = (async (args: string[]) => {
        calls.push(args);
        if (args[0] === 'volume' && args[1] === 'ls' && args[3]?.startsWith(`label=${TASK_ROOT_LABEL}=`)) {
            return { stdout: volumes.map((generation) => `${taskVolumeName(claimed, generation)}\n`).join('') };
        }
        if (args[0] === 'volume' && args[1] === 'inspect') {
            return { stdout: JSON.stringify({ [TASK_ROOT_LABEL]: ROOT }) };
        }
        return { stdout: args[0] === 'wait' ? '0\n' : '' };
    }) as unknown as Parameters<typeof createDockerRunner>[2];
    const runner = createDockerRunner(loadDriverConfig({}), spawnChild('', '', 0), exec, {
        steps: steps.sink,
        sleep: async () => {},
        checkpoints: board,
    });
    const answer = await runner.syncCheckout(claimed, undefined, null).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
    );
    return {
        ...answer,
        steps: steps.submitted.map(({ step }) => step.env),
        created: calls
            .filter((args) => args[0] === 'volume' && args[1] === 'create')
            .flatMap((args) => args.filter((arg) => arg.startsWith('factory-task-'))),
        reads: seen.reads,
    };
}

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

describe.each([
    ['kubernetes', onKubernetes],
    ['docker', onDocker],
] as const)('a read-only claim on %s', (_executor, sync) => {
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
            expect(run.steps.map(modeOf)).toEqual([{ pin: PIN }]);
            expect(run.created).toEqual([]);
        });

        it('checks out at the commit where the volume is lost and no checkpoint is stored', async () => {
            const run = await sync({ ...pinned }, [], NONE);
            expect(run.value).toMatchObject({ ok: true });
            expect(run.steps.map(modeOf)).toEqual([{ pin: PIN }]);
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
                expect(run.steps.map(modeOf)).toEqual([{ pin: PIN }]);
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
        expect(run.steps.map(modeOf)).toEqual([{ pin: PIN }]);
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
