import { describe, expect, it, vi } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import type { SourceRecord } from '../src/board/board-source.js';
import { confirmSourceIdentity } from '../src/source-identity.js';
import { GATE_GID, GATE_UID, REVIEWER_TREE_PATH } from '../src/claim.js';
import { loadDriverConfig } from '../src/config.js';
import { applyCloseTimeReadout, tickCacheWatch } from '../src/docker/docker-close-read.js';
import { CheckpointUnrestorable } from '../src/task-restore.js';
import { dockerSourceMoved, resolveSourceVolume } from '../src/docker/docker-source-volume.js';
import { ensureTaskVolume, removeTaskVolumes, taskVolumeIsOurs } from '../src/docker/docker-task-volume.js';
import { OPENCODE } from '../src/executors.js';
import { SourceWaitExpired } from '../src/runner.js';
import { StartupRefused } from '../src/startup-cause.js';
import type { RunOutcome } from '../src/runner.js';
import {
    TASK_BOARD_LABEL,
    TASK_GENERATION_LABEL,
    boardIdentity,
    TASK_MOUNT,
    TASK_ROOT_LABEL,
    TASK_SOURCE_LABEL,
    sourceMountArgs,
    taskInitScript,
    taskMountArgs,
    taskVolumeName,
} from '../src/task-volume.js';

const ROOT = '11111111-1111-4111-8111-111111111111';
const job = {
    id: '22222222-2222-4222-8222-222222222222',
    rootJobId: ROOT,
    executorType: 'claude-code',
    claimSeq: 1,
    followUp: false,
    resumeSessionId: null,
    workspacePath: 'acme/33333333-3333-4333-8333-333333333333',
} as BoardJob;
const config = loadDriverConfig({});
const NAME = `factory-task-${ROOT}-1`;
const OTHER_ROOT = '99999999-9999-4999-8999-999999999999';

/**
 * A daemon whose `volume inspect <name>` answers `volume`: a label map (the volume exists with
 * those labels), `null` (it exists unlabeled), 'absent' (docker's own `no such volume`), raw text,
 * or an Error. `volume ls` lists the thread's one first-generation volume unless it is 'absent' (empty
 * list) or an Error (the call fails), or `listed` names the volumes. Every call is recorded.
 */
const daemon = (
    volume: Record<string, string> | null | 'absent' | string | Error,
    listed: string[] | null = null,
    // `unlabelled`: volumes only the name listing sees. `createIsNoop`: `volume create` of an existing name answers ok and labels nothing.
    extra: { unlabelled?: string[]; createIsNoop?: boolean } = {}
) => {
    let current = volume;
    const calls: string[][] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const execDocker = async (args: string[], options?: { signal?: AbortSignal }) => {
        calls.push(args);
        signals.push(options?.signal);
        if (args[0] === 'volume' && args[1] === 'ls') {
            if (current instanceof Error) throw current;
            const names = listed ?? (current === 'absent' ? [] : [NAME]);
            const byName = args[3]?.startsWith('name=');
            return {
                stdout: [...names, ...(byName ? (extra.unlabelled ?? []) : [])].map((name) => `${name}\n`).join(''),
            };
        }
        if (args[0] === 'volume' && args[1] === 'create' && !extra.createIsNoop) {
            const labels: Record<string, string> = {};
            args.forEach((arg, i) => {
                if (args[i - 1] === '--label') labels[arg.split('=')[0]!] = arg.slice(arg.indexOf('=') + 1);
            });
            current = labels;
        }
        if (args[0] === 'volume' && args[1] === 'inspect') {
            if (current instanceof Error) throw current;
            if (current === 'absent') throw new Error('Error response from daemon: get x: no such volume');
            return { stdout: typeof current === 'string' ? current : `${JSON.stringify(current)}\n` };
        }
        return { stdout: '' };
    };
    return { calls, signals, deps: { config, execDocker } };
};
const OURS = { [TASK_ROOT_LABEL]: ROOT };
const creates = (calls: string[][]) => calls.filter((a) => a[0] === 'volume' && a[1] === 'create');

describe("the thread's docker task volume (issue #775)", () => {
    it('is named for the thread root, whichever job of the thread asks', () => {
        expect(taskVolumeName(job)).toBe(NAME);
        expect(taskVolumeName({ ...job, id: ROOT, rootJobId: null })).toBe(NAME);
    });

    it('is listed by its root label, then created with its labels when the thread has none', async () => {
        const d = daemon('absent');
        await ensureTaskVolume(d.deps, job);
        expect(d.calls[0]).toEqual([
            'volume',
            'ls',
            '--filter',
            `label=${TASK_ROOT_LABEL}=${ROOT}`,
            '--format',
            '{{.Name}}',
        ]);
        // The name listing sees what the label listing cannot: a volume a mount auto-created, unlabelled.
        expect(d.calls[1]).toEqual(['volume', 'ls', '--filter', `name=factory-task-${ROOT}-`, '--format', '{{.Name}}']);
        expect(creates(d.calls)).toHaveLength(1);
        const [create] = creates(d.calls);
        expect(create).toEqual(expect.arrayContaining(['--label', `${TASK_BOARD_LABEL}=${boardIdentity(config)}`]));
        expect(create).toEqual(expect.arrayContaining(['--label', `${TASK_ROOT_LABEL}=${ROOT}`]));
        expect(create).toEqual(expect.arrayContaining(['--label', `${TASK_GENERATION_LABEL}=1`]));
        expect(create!.at(-1)).toBe(NAME);
    });

    it('is adopted, not created again, when the thread already has it', async () => {
        const d = daemon(OURS);
        await ensureTaskVolume(d.deps, job);
        expect(creates(d.calls)).toEqual([]);
        // The listing and the label check, then the root init of the volume root: no reviewer, so no second init.
        expect(d.calls.map((a) => (a[0] === 'volume' ? a[1] : a[0]))).toEqual(['ls', 'ls', 'inspect', 'run']);
    });

    it.each([[null], [{ [TASK_ROOT_LABEL]: '99999999-9999-4999-8999-999999999999' }], [{ other: 'x' }]])(
        'is refused, never mounted or recreated, when a volume of its name carries labels %j',
        async (labels) => {
            const d = daemon(labels);
            await expect(ensureTaskVolume(d.deps, { ...job, reviewerProfiles: ['security'] })).rejects.toThrow(
                /not labelled as the task volume/
            );
            expect(creates(d.calls)).toEqual([]);
            expect(d.calls.some((a) => a[0] === 'run')).toBe(false);
        }
    );

    it('is never created on a failed listing: the refusal throws and nothing else is asked', async () => {
        const d = daemon(new Error('Cannot connect to the Docker daemon'));
        await expect(ensureTaskVolume(d.deps, job)).rejects.toThrow(/Cannot connect to the Docker daemon/);
        expect(d.calls).toHaveLength(1);
    });

    it('is never created on an inspect that is not a label map', async () => {
        const d = daemon('<html>proxy error</html>\n');
        await expect(ensureTaskVolume(d.deps, job)).rejects.toThrow(/not the listing/);
        expect(creates(d.calls)).toEqual([]);
    });

    it.each([['<html>proxy error</html>\n'], [`factory-task-${OTHER_ROOT}-1\n`], [`${NAME}-x\n`]])(
        'is never created, nor restored, on a listing that is not a list of its generations: %j',
        async (raw) => {
            const calls: string[][] = [];
            const execDocker = async (args: string[]) => {
                calls.push(args);
                return { stdout: raw };
            };
            const checkpoint = vi.fn();
            await expect(
                ensureTaskVolume({ config, execDocker, checkpoints: { checkpoint } }, { ...job, followUp: true })
            ).rejects.toThrow();
            expect(creates(calls)).toEqual([]);
            expect(checkpoint).not.toHaveBeenCalled();
        }
    );

    it('is never asked for by an aborted attempt: the daemon sees no create', async () => {
        const d = daemon('absent');
        const controller = new AbortController();
        controller.abort();
        await expect(ensureTaskVolume(d.deps, job, controller.signal)).rejects.toThrow();
        expect(creates(d.calls)).toEqual([]);
    });

    it('is judged by whether a mount may use it: taskVolumeIsOurs answers false for absent and unlabeled', async () => {
        expect(await taskVolumeIsOurs(daemon(OURS).deps.execDocker, job)).toBe(true);
        expect(await taskVolumeIsOurs(daemon('absent').deps.execDocker, job)).toBe(false);
        expect(await taskVolumeIsOurs(daemon(null).deps.execDocker, job)).toBe(false);
        expect(await taskVolumeIsOurs(daemon(new Error('boom')).deps.execDocker, job)).toBe(false);
    });

    it('is not named for a thread root that is no uuid: the daemon is never asked', async () => {
        const d = daemon('absent');
        await expect(ensureTaskVolume(d.deps, { ...job, rootJobId: '../../etc' })).rejects.toThrow(/not a uuid/);
        expect(d.calls).toEqual([]);
    });

    it('never deletes a volume', async () => {
        const d = daemon(OURS);
        await ensureTaskVolume(d.deps, { ...job, reviewerProfiles: ['security'] });
        expect(d.calls.some((a) => a.includes('rm') || a.includes('prune'))).toBe(false);
    });

    it('hands the volume root to the task group with a root init before anything mounts it, as fsGroup does', async () => {
        for (const state of ['absent', OURS] as const) {
            const d = daemon(state);
            await ensureTaskVolume(d.deps, job);
            const runs = d.calls.filter((a) => a[0] === 'run');
            expect(runs).toHaveLength(1);
            const [run] = runs;
            expect(run).toEqual(expect.arrayContaining(['--user', '0:0', '--cap-drop', 'ALL', '--cap-add', 'CHOWN']));
            // The image's own /task (uid 1000) is copied up into the empty volume, so root does not
            // own the directory it hands over: chmod needs FOWNER, and keeping the setgid bit while
            // root is outside the group needs FSETID (a real daemon answers EPERM / drops 2000 otherwise).
            expect(run).toEqual(expect.arrayContaining(['--cap-add', 'FOWNER', '--cap-add', 'FSETID']));
            expect(run).toEqual(expect.arrayContaining(['--rm', ...taskMountArgs(job)]));
            expect(run).toEqual(expect.arrayContaining(['-c', taskInitScript, 'init', TASK_MOUNT, String(GATE_GID)]));
            // Last: after the inspect and any create, so the init mounts a labelled volume and never makes one.
            expect(d.calls.findIndex((a) => a[0] === 'run')).toBe(d.calls.length - 1);
        }
    });

    it('never lets the daemon copy the image directory over the root the init opened to the task group', () => {
        // While a volume is empty (a task with no repository), every `docker create` that mounts it copies the image's /task
        // again, mode 0755 included, and the agent's tool uid, which writes through the group, can no longer create a file.
        for (const options of [{}, { readOnly: true }, { subPath: 'reviewer', target: '/home/reviewer' }]) {
            expect(taskMountArgs(job, options)[1]!.split(',')).toContain('volume-nocopy');
        }
    });

    it('makes the reviewer home with a second hardened throwaway container, as the task user, when the thread reviews', async () => {
        const d = daemon(OURS);
        await ensureTaskVolume(d.deps, { ...job, reviewerProfiles: ['security'] });
        const runs = d.calls.filter((a) => a[0] === 'run');
        expect(runs).toHaveLength(2);
        const run = runs[1]!;
        expect(run).toEqual(expect.arrayContaining(['--cap-drop', 'ALL', '--rm', ...taskMountArgs(job)]));
        expect(run).toEqual(expect.arrayContaining(['--user', `${GATE_UID}:${GATE_GID}`]));
        expect(run).toEqual(expect.arrayContaining(['-c', taskInitScript, 'init', REVIEWER_TREE_PATH]));
    });

    it("hands the attempt's signal to both init containers, so a stood-down attempt stops waiting on them", async () => {
        const d = daemon(OURS);
        const signal = new AbortController().signal;
        await ensureTaskVolume(d.deps, { ...job, reviewerProfiles: ['security'] }, signal);
        const runs = d.calls.flatMap((a, i) => (a[0] === 'run' ? [d.signals[i]] : []));
        expect(runs).toEqual([signal, signal]);
    });

    // The init containers run the executor image before the group does: a refusal of that image is the
    // same typed startup refusal the group start answers (a configuration fault), never a raw error.
    it.each([
        ['the root init', [] as string[]],
        ['the reviewer-home init', ['security']],
    ])('types a refused executor image in %s as a startup refusal', async (_n, reviewerProfiles) => {
        const runs: string[][] = [];
        const refusal = Object.assign(new Error('Command failed: docker run'), {
            stderr: "docker: invalid reference format.\nSee 'docker run --help'.\n",
        });
        const execDocker = async (args: string[]) => {
            if (args[0] === 'volume' && args[1] === 'inspect') return { stdout: `${JSON.stringify(OURS)}\n` };
            if (args[0] === 'run') {
                runs.push(args);
                if (runs.length > (reviewerProfiles.length > 0 ? 1 : 0)) throw refusal;
            }
            return { stdout: '' };
        };
        const error = await ensureTaskVolume({ config, execDocker }, { ...job, reviewerProfiles }).catch(
            (e: unknown) => e
        );
        expect(error).toBeInstanceOf(StartupRefused);
        expect(error).toMatchObject({ startupCause: 'image' });
        expect((error as Error).message).toMatch(/invalid reference format/);
    });
});

const POINTER = {
    bytes: 10,
    truncated: false,
    superseded: false,
    chunks: [{ offset: 0, length: 10, sha256: 'a'.repeat(64) }],
};
const continuing = { ...job, repo: 'acme/widgets', followUp: true } as BoardJob;

describe("the thread's docker task volume across generations (issue #775)", () => {
    const board = (
        read: Awaited<ReturnType<NonNullable<Parameters<typeof ensureTaskVolume>[0]['checkpoints']>['checkpoint']>>
    ) => ({
        checkpoint: vi.fn(async () => read),
    });

    it('restores into generation n+1 when no volume is listed: the next volume is created, labelled and owed a restore', async () => {
        const d = daemon('absent');
        const checkpoints = board({ state: 'found', checkpoint: POINTER });
        const restoring = { ...continuing } as BoardJob;

        await ensureTaskVolume({ ...d.deps, checkpoints }, restoring);

        const [create] = creates(d.calls);
        expect(create!.at(-1)).toBe(`factory-task-${ROOT}-2`);
        expect(create).toEqual(expect.arrayContaining(['--label', `${TASK_GENERATION_LABEL}=2`]));
        expect(restoring.taskGeneration).toBe(2);
        expect(restoring.taskRestore).toEqual({ checkpoint: POINTER, older: [], restored: false });
        expect(taskMountArgs(restoring)[1]).toContain(`src=factory-task-${ROOT}-2,`);
    });

    it('counts an unlabelled leftover generation toward the next name, so a create never lands on it', async () => {
        const d = daemon('absent', [], { unlabelled: [`factory-task-${ROOT}-2`, `xfactory-task-${ROOT}-9`] });
        const checkpoints = board({ state: 'found', checkpoint: POINTER });
        const restoring = { ...continuing } as BoardJob;

        await ensureTaskVolume({ ...d.deps, checkpoints }, restoring);

        expect(creates(d.calls)[0]!.at(-1)).toBe(`factory-task-${ROOT}-3`);
        expect(restoring.taskGeneration).toBe(3);
    });

    it('refuses transiently, naming the volume, when a create answered ok but the volume is not labelled ours', async () => {
        const d = daemon('absent', [], { createIsNoop: true });
        // Nothing exists at inspect time: the create "succeeded" yet the volume is still absent/unlabelled.
        await expect(ensureTaskVolume(d.deps, job)).rejects.toMatchObject({
            name: 'StartupRefused',
            startupCause: 'transient',
        });
        expect(d.calls.some((a) => a[0] === 'run')).toBe(false);
    });

    it('adopts the highest generation listed and owes it the older ones to delete after a restore', async () => {
        const d = daemon(OURS, [NAME, `factory-task-${ROOT}-3`]);
        const checkpoints = board({ state: 'found', checkpoint: POINTER });
        const adopting = { ...continuing } as BoardJob;

        await ensureTaskVolume({ ...d.deps, checkpoints }, adopting);

        expect(creates(d.calls)).toEqual([]);
        expect(adopting.taskGeneration).toBe(3);
        expect(adopting.taskRestore).toEqual({ checkpoint: POINTER, older: [1], restored: false });
        expect(d.calls.find((a) => a[1] === 'inspect')!.at(-1)).toBe(`factory-task-${ROOT}-3`);
    });

    it('fails checkpoint_unrestorable, creating nothing, for a follow-up whose volume is gone and whose checkpoint is none, gone or truncated', async () => {
        for (const read of [
            { state: 'none' },
            { state: 'gone' },
            { state: 'found', checkpoint: { ...POINTER, truncated: true } },
        ] as const) {
            const d = daemon('absent');
            await expect(ensureTaskVolume({ ...d.deps, checkpoints: board(read) }, continuing)).rejects.toBeInstanceOf(
                CheckpointUnrestorable
            );
            expect(creates(d.calls)).toEqual([]);
        }
    });

    it('starts a thread fresh on its first claim even when the board holds no checkpoint: generation 1, no board read', async () => {
        const d = daemon('absent');
        const checkpoints = board({ state: 'none' });
        const first = { ...job } as BoardJob;

        await ensureTaskVolume({ ...d.deps, checkpoints }, first);

        expect(creates(d.calls)[0]!.at(-1)).toBe(NAME);
        expect(first.taskRestore).toBeUndefined();
        expect(checkpoints.checkpoint).not.toHaveBeenCalled();
    });

    it('removes an older generation by name and treats one already gone as removed', async () => {
        const calls: string[][] = [];
        const execDocker = async (args: string[]) => {
            calls.push(args);
            if (args.at(-1)?.endsWith('-2')) throw new Error('Error response from daemon: no such volume');
            return { stdout: '' };
        };
        await removeTaskVolumes(execDocker, job, [1, 2]);
        expect(calls).toEqual([
            ['volume', 'rm', `factory-task-${ROOT}-1`],
            ['volume', 'rm', `factory-task-${ROOT}-2`],
        ]);
    });
});

describe('the close-time readouts and the task volume (issue #775)', () => {
    const noVolume = () => {
        const calls: string[][] = [];
        const execDocker = async (args: string[]) => {
            calls.push(args);
            if (args[1] === 'inspect') throw new Error('Error response from daemon: no such volume');
            return { stdout: '{"id":"ses_1"}\n' };
        };
        return { calls, ctx: { execDocker, config, job, startedAt: new Date().toISOString() } };
    };
    const readouts = (calls: string[][]) => calls.filter((a) => a[0] === 'run');

    it('run no opencode readout container where the thread has no labelled volume', async () => {
        const d = noVolume();
        const outcome = await applyCloseTimeReadout(
            { exitCode: 0 } as RunOutcome,
            { ...d.ctx, job: { ...job, executorType: OPENCODE } as BoardJob },
            null
        );
        expect(readouts(d.calls)).toEqual([]);
        expect(outcome.readoutError).toMatch(/task volume/);
    });

    it('run no claude turn readout where the thread has no labelled volume', async () => {
        const d = noVolume();
        await applyCloseTimeReadout(
            { exitCode: 0 } as RunOutcome,
            { ...d.ctx, job: { ...job, executorType: 'claude-code' } as BoardJob },
            { id: '44444444-4444-4444-8444-444444444444', resume: false }
        );
        expect(readouts(d.calls)).toEqual([]);
    });

    it('run no cache probe where the thread has no labelled volume', async () => {
        const d = noVolume();
        await tickCacheWatch({ ...d.ctx, kill: async () => undefined }, { cacheLost: null });
        expect(readouts(d.calls)).toEqual([]);
    });
});

describe('a subtask’s source volume', () => {
    const SOURCE_ROOT = OTHER_ROOT;
    const SOURCE_NAME = `factory-task-${SOURCE_ROOT}-2`;
    const BOARD = boardIdentity(config);
    const sourceLabels = { [TASK_ROOT_LABEL]: SOURCE_ROOT, [TASK_BOARD_LABEL]: BOARD, [TASK_GENERATION_LABEL]: '2' };
    const subtask = (): BoardJob => ({ ...job, sourceVolume: { rootJobId: SOURCE_ROOT } }) as BoardJob;

    /** A daemon holding the source at generations `listed`; `inspect` is what it answers for the source's name. */
    const sourceDaemon = (
        inspect: string | Error = JSON.stringify({ Name: SOURCE_NAME, CreatedAt: 'T1', Labels: sourceLabels }),
        listed: string[] = [SOURCE_NAME]
    ) => {
        const calls: string[][] = [];
        const execDocker = async (args: string[]) => {
            calls.push(args);
            if (args[1] === 'ls') return { stdout: listed.map((name) => `${name}\n`).join('') };
            if (inspect instanceof Error) throw inspect;
            return { stdout: inspect };
        };
        return { calls, deps: { config, execDocker, sourceWaitMs: 1000 } };
    };
    const writes = (calls: string[][]) => calls.filter(([, verb]) => verb && !['ls', 'inspect'].includes(verb));

    it('is resolved to its highest generation and recorded with its identity', async () => {
        const claim = subtask();
        await resolveSourceVolume(sourceDaemon().deps, claim);
        expect(claim.sourceVolume).toEqual({
            rootJobId: SOURCE_ROOT,
            volume: SOURCE_NAME,
            identity: `${SOURCE_ROOT}@T1#2`,
        });
    });

    it('leaves a claim without a source alone and asks the daemon nothing', async () => {
        const d = sourceDaemon();
        await resolveSourceVolume(d.deps, { ...job });
        expect(d.calls).toEqual([]);
    });

    it.each([
        ['a failed inspect', new Error('Cannot connect to the Docker daemon')],
        ['an answer that is not a volume', '<html>proxy</html>'],
    ])('waits for %s, ends blocked, and changes nothing on the daemon', async (_, inspect) => {
        const d = sourceDaemon(inspect);
        const claim = subtask();
        await expect(resolveSourceVolume(d.deps, claim)).rejects.toBeInstanceOf(SourceWaitExpired);
        expect(writes(d.calls)).toEqual([]);
        expect(claim.sourceVolume?.volume).toBeUndefined();
    });

    it.each([
        [
            'a volume of another thread',
            JSON.stringify({
                Name: SOURCE_NAME,
                CreatedAt: 'T1',
                Labels: { ...sourceLabels, [TASK_ROOT_LABEL]: ROOT },
            }),
        ],
        ['an unlabelled volume', JSON.stringify({ Name: SOURCE_NAME, CreatedAt: 'T1', Labels: null })],
        [
            'another board’s volume',
            JSON.stringify({
                Name: SOURCE_NAME,
                CreatedAt: 'T1',
                Labels: { ...sourceLabels, [TASK_BOARD_LABEL]: 'other' },
            }),
        ],
    ])('refuses %s at once as a transient startup, without waiting', async (_, inspect) => {
        const d = sourceDaemon(inspect);
        const claim = subtask();
        await expect(resolveSourceVolume({ ...d.deps, sourceWaitMs: 60_000 }, claim)).rejects.toMatchObject({
            name: 'StartupRefused',
            startupCause: 'transient',
        });
        expect(writes(d.calls)).toEqual([]);
    });

    it('refuses a source that is not there, and one whose listing failed, without creating one', async () => {
        const empty = sourceDaemon(undefined, []);
        await expect(resolveSourceVolume(empty.deps, subtask())).rejects.toThrow(/is not there/);
        const failing = { config, sourceWaitMs: 1000, execDocker: async () => Promise.reject(new Error('boom')) };
        await expect(resolveSourceVolume(failing, subtask())).rejects.toThrow(/could not be listed/);
        expect(writes(empty.calls)).toEqual([]);
    });

    it('ends for good, naming the files, when the last confirmed read at the deadline finds no generation', async () => {
        const claim = subtask();
        const empty = sourceDaemon(undefined, []);
        await expect(resolveSourceVolume({ ...empty.deps, sourceWaitMs: 150 }, claim)).rejects.toMatchObject({
            name: 'StartupRefused',
            startupCause: 'config',
            message: expect.stringContaining('the files of the task it reads are gone'),
        });
        expect(writes(empty.calls)).toEqual([]);
    });

    it('goes on waiting when the source is absent for a while and then appears', async () => {
        const claim = subtask();
        const d = sourceDaemon();
        let listed = 0;
        const flaky = async (args: string[]) => {
            if (args[1] === 'ls' && listed++ < 3) return { stdout: '' };
            return d.deps.execDocker(args);
        };
        await resolveSourceVolume(
            { config, execDocker: flaky, sourceWaitMs: 5000, sleep: async () => undefined },
            claim
        );
        expect(claim.sourceVolume?.volume).toBe(SOURCE_NAME);
    });

    it('both looks together end within one limit, and a slow sync between them does not shorten it', async () => {
        // A clock the test moves: the first look finds the source after 6 s of the 10 s it may take, the sync takes 100 s.
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(0);
            const claim = subtask();
            const good = sourceDaemon();
            const slowStart = async (args: string[]) => {
                if (Date.now() < 5_000) throw new Error('daemon busy');
                return good.deps.execDocker(args);
            };
            const deps = {
                config,
                execDocker: slowStart,
                sourceWaitMs: 10_000,
                sleep: async (ms: number) => void vi.setSystemTime(Date.now() + ms),
            };
            await resolveSourceVolume(deps, claim);
            vi.setSystemTime(Date.now() + 100_000);
            const second = Date.now();
            const failing = { ...deps, execDocker: async () => Promise.reject(new Error('daemon gone')) };
            await expect(resolveSourceVolume(failing, claim)).rejects.toBeInstanceOf(SourceWaitExpired);
            // What is left of the one limit, not a second 10 s.
            expect(Date.now() - second).toBeLessThan(6_000);
            // The sync did not use it up: a source that answers at once is still found.
            await resolveSourceVolume({ ...deps, execDocker: good.deps.execDocker }, claim);
        } finally {
            vi.useRealTimers();
        }
    });

    it('the deadline holds while every read hangs: each read is cut at the one bound', async () => {
        const hanging = {
            config,
            sourceWaitMs: 150,
            execDocker: (_args: string[], options?: { signal?: AbortSignal }) =>
                new Promise<{ stdout: string }>((_, reject) => {
                    options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
                }),
        };
        const started = Date.now();
        await expect(resolveSourceVolume(hanging, subtask())).rejects.toBeInstanceOf(SourceWaitExpired);
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('never falls back to an older generation: a newest one that is not a labelled volume is refused', async () => {
        const claim = subtask();
        // Generation 3 exists by name only (a mount made it empty and unlabelled); 2 is the labelled one.
        const d = sourceDaemon(undefined, [SOURCE_NAME]);
        const execDocker = async (args: string[]) => {
            if (args[1] === 'ls' && args[3]?.startsWith('name=')) {
                return { stdout: `${SOURCE_NAME}\nfactory-task-${SOURCE_ROOT}-3\n` };
            }
            return d.deps.execDocker(args);
        };
        await expect(resolveSourceVolume({ config, execDocker, sourceWaitMs: 1000 }, claim)).rejects.toBeInstanceOf(
            SourceWaitExpired
        );
        expect(claim.sourceVolume?.volume).toBeUndefined();
        expect(writes(d.calls)).toEqual([]);
    });

    it('refuses a source replaced since the claim saw it', async () => {
        const claim = subtask();
        await resolveSourceVolume(sourceDaemon().deps, claim);
        const replaced = JSON.stringify({ Name: SOURCE_NAME, CreatedAt: 'T2', Labels: sourceLabels });
        await expect(resolveSourceVolume(sourceDaemon(replaced).deps, claim)).rejects.toThrow(/replaced/);
        expect(claim.sourceVolume?.identity).toBe(`${SOURCE_ROOT}@T1#2`);
    });

    it('is mounted read-only at /source, and a source never resolved is no mount at all', async () => {
        const claim = subtask();
        expect(() => sourceMountArgs(claim)).toThrow(/no volume resolved/);
        await resolveSourceVolume(sourceDaemon().deps, claim);
        expect(sourceMountArgs(claim)).toEqual([
            '--mount',
            `type=volume,src=${SOURCE_NAME},volume-nocopy,target=/source,readonly`,
        ]);
        expect(sourceMountArgs(job)).toEqual([]);
    });

    it('stamps the identity on the subtask’s own new volume', async () => {
        const claim = subtask();
        await resolveSourceVolume(sourceDaemon().deps, claim);
        const first = daemon('absent');
        await ensureTaskVolume(first.deps, claim);
        const created = first.calls.find(([, verb]) => verb === 'create')!;
        expect(created).toContain(`${TASK_SOURCE_LABEL}=${SOURCE_ROOT}@T1#2`);
    });

    const resolved = async () => {
        const claim = subtask();
        await resolveSourceVolume(sourceDaemon().deps, claim);
        return claim;
    };

    it('only the source replaced: the old scratch is not mounted, and the next generation is created', async () => {
        const claim = await resolved();
        const d = daemon({ ...OURS, [TASK_SOURCE_LABEL]: `${SOURCE_ROOT}@T0#1` });
        await ensureTaskVolume(d.deps, claim);
        expect(creates(d.calls).map((a) => a.at(-1))).toEqual([`factory-task-${ROOT}-2`]);
        expect(claim.taskGeneration).toBe(2);
        expect(claim.sourceVolume?.stale).toEqual([1]);
        expect(d.calls.filter(([, verb]) => verb === 'rm')).toEqual([]);
    });

    it('source and scratch both replaced: the checkpoint is not read', async () => {
        const claim = await resolved();
        const checkpoint = vi.fn();
        const d = daemon('absent');
        await ensureTaskVolume({ ...d.deps, checkpoints: { checkpoint } }, claim);
        expect(creates(d.calls)).toHaveLength(1);
        expect(checkpoint).not.toHaveBeenCalled();
    });

    it('same identity: the session resumes on its scratch', async () => {
        const claim = await resolved();
        claim.resumeSessionId = 'session-1';
        const d = daemon({ ...OURS, [TASK_SOURCE_LABEL]: `${SOURCE_ROOT}@T1#2` });
        await ensureTaskVolume(d.deps, claim);
        expect(creates(d.calls)).toEqual([]);
        expect(claim.taskGeneration).toBe(1);
        expect(claim.sourceVolume?.stale).toBeUndefined();
    });
});

describe('the source identity the board holds', () => {
    const claimed = (recorded: string | null, identity = `${OTHER_ROOT}@T1#2`) =>
        ({ ...job, sourceVolume: { rootJobId: OTHER_ROOT, recorded, volume: 'v', identity } }) as BoardJob;
    const asked = (...answers: SourceRecord[]) => {
        const recordSourceVolume = vi.fn(async () => answers.shift() ?? answers.at(-1) ?? { state: 'lost' as const });
        return { recordSourceVolume };
    };

    it('goes on when it is the same one, without asking', async () => {
        const sources = asked({ state: 'replaced' });
        await confirmSourceIdentity(sources, claimed(`${OTHER_ROOT}@T1#2`));
        expect(sources.recordSourceVolume).not.toHaveBeenCalled();
    });

    it('records the first one and goes on', async () => {
        const sources = asked({ state: 'recorded' });
        await confirmSourceIdentity(sources, claimed(null));
        expect(sources.recordSourceVolume).toHaveBeenCalledWith(
            expect.anything(),
            `${OTHER_ROOT}@T1#2`,
            expect.anything()
        );
    });

    it('stops with a transient refusal when another one was held: the next claim carries the new one', async () => {
        await expect(confirmSourceIdentity(asked({ state: 'replaced' }), claimed('old'))).rejects.toMatchObject({
            startupCause: 'transient',
            message: expect.stringContaining('replaced'),
        });
    });

    it('asks again within one deadline when the board is unavailable, then hands the claim back', async () => {
        const unavailable: SourceRecord = { state: 'unconfirmed', reason: 'HTTP 503', retry: true };
        const sources = asked(unavailable, unavailable, { state: 'recorded' });
        await confirmSourceIdentity(sources, claimed(null));
        expect(sources.recordSourceVolume).toHaveBeenCalledTimes(3);
        const never = asked(unavailable);
        await expect(confirmSourceIdentity(never, claimed(null), undefined, 30)).rejects.toMatchObject({
            startupCause: 'transient',
        });
    });

    it.each([
        { state: 'lost' } as SourceRecord,
        { state: 'unconfirmed', reason: 'HTTP 500', retry: false } as SourceRecord,
    ])('hands the claim back on %j, and without a board at all', async (answer) => {
        await expect(confirmSourceIdentity(asked(answer), claimed(null))).rejects.toBeInstanceOf(StartupRefused);
        await expect(confirmSourceIdentity(undefined, claimed(null))).rejects.toBeInstanceOf(StartupRefused);
    });

    it('does nothing for a run that is no subtask, or a claim not read off the wire', async () => {
        const sources = asked({ state: 'replaced' });
        await confirmSourceIdentity(sources, job);
        await confirmSourceIdentity(sources, { ...job, sourceVolume: { rootJobId: OTHER_ROOT } } as BoardJob);
        expect(sources.recordSourceVolume).not.toHaveBeenCalled();
    });
});

describe('whether a running subtask’s source moved (Runner.sourceMoved)', () => {
    const watched = (over: Record<string, unknown> = {}) =>
        ({ ...job, sourceVolume: { rootJobId: OTHER_ROOT, recorded: `${OTHER_ROOT}@T1#2`, ...over } }) as BoardJob;
    const NAME_2 = `factory-task-${OTHER_ROOT}-2`;
    const labels = {
        [TASK_ROOT_LABEL]: OTHER_ROOT,
        [TASK_BOARD_LABEL]: boardIdentity(config),
        [TASK_GENERATION_LABEL]: '2',
    };
    /** A daemon whose newest generation of the source is `listed`, and whose inspect answers `inspect`. */
    const daemonOf = (inspect: string | Error, listed: string[] = [NAME_2]) => ({
        config,
        execDocker: async (args: string[]) => {
            if (args[1] === 'ls') return { stdout: listed.map((name) => `${name}\n`).join('') };
            if (inspect instanceof Error) throw inspect;
            return { stdout: inspect };
        },
    });
    const volume = (createdAt: string) => JSON.stringify({ Name: NAME_2, CreatedAt: createdAt, Labels: labels });
    const moved = (deps: ReturnType<typeof daemonOf>, claimed: BoardJob) =>
        dockerSourceMoved(deps, claimed, new AbortController().signal);

    it('is the same while the newest generation is the one the run began on', async () => {
        expect(await moved(daemonOf(volume('T1')), watched())).toBe('same');
    });

    it('a new generation, or a replaced volume of the same name, ends the run', async () => {
        const newer = [NAME_2, `factory-task-${OTHER_ROOT}-3`];
        const inspectOf = (name: string) =>
            JSON.stringify({ Name: name, CreatedAt: 'T9', Labels: { ...labels, [TASK_GENERATION_LABEL]: '3' } });
        expect(await moved(daemonOf(inspectOf(`factory-task-${OTHER_ROOT}-3`), newer), watched())).toBe('moved');
        expect(await moved(daemonOf(volume('T9')), watched())).toBe('moved');
        // The identity the run resolved takes the place of the one the board held.
        expect(await moved(daemonOf(volume('T9')), watched({ identity: `${OTHER_ROOT}@T9#2` }))).toBe('same');
    });

    it.each([
        ['a failed inspect', new Error('Cannot connect to the Docker daemon')],
        ['an answer that is not a volume', '<html>proxy</html>'],
        [
            'a volume of another board',
            JSON.stringify({ Name: NAME_2, CreatedAt: 'T9', Labels: { ...labels, [TASK_BOARD_LABEL]: 'x' } }),
        ],
    ])('%s is no move: unread', async (_, inspect) => {
        expect(await moved(daemonOf(inspect), watched())).toBe('unread');
    });

    it('a failed listing, an empty one and a read cut off by its bound are no move', async () => {
        expect(await moved({ config, execDocker: async () => Promise.reject(new Error('boom')) }, watched())).toBe(
            'unread'
        );
        expect(await moved(daemonOf(volume('T9'), []), watched())).toBe('unread');
        const hanging = {
            config,
            execDocker: (_args: string[], options?: { signal?: AbortSignal }) =>
                new Promise<{ stdout: string }>((_, reject) => {
                    if (options?.signal?.aborted) reject(new Error('aborted'));
                    options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
                }),
        };
        const aborted = AbortSignal.abort();
        expect(await dockerSourceMoved(hanging, watched(), aborted)).toBe('unread');
    });

    it('is unread for a claim that knows no identity, and the same for a run that is no subtask', async () => {
        expect(await moved(daemonOf(volume('T9')), watched({ recorded: null }))).toBe('unread');
        expect(await moved(daemonOf(volume('T9')), job)).toBe('same');
    });
});
