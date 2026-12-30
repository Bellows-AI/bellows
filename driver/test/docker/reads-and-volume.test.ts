import { awaitVolumeFree } from '../../src/docker/docker-thread-fence.js';
import { withTaskVolume } from '../fixtures/task-volume-daemon.js';
import { attemptLabelArgs } from '../../src/labels.js';
import { LeftoverTerminating } from '../../src/runner.js';
import { describe, expect, it, vi } from 'vitest';
import type { Board, BoardJob, ReviewClaim } from '../../src/board/board.js';
import { loadDriverConfig } from '../../src/config.js';
import type { SourceRecord } from '../../src/board/board-source.js';
import { TASK_ROOT_LABEL, boardIdentity } from '../../src/task-volume.js';
import { createDockerRunner } from '../../src/docker/docker-runner.js';
import { untilStandDown } from '../../src/docker/docker-runner-support.js';
import { gateName, reviewerName } from '../../src/docker/docker-group.js';
import { supervisorName } from '../../src/docker/docker-mailbox.js';
import {
    idLines,
    listEarlierAttemptsOrThrow,
    nameLines,
    readDocker,
    tabRows,
} from '../../src/docker/docker-runner-support.js';
import {
    job,
    ok,
    fakeSteps,
    spawnChild,
    dockerRunner,
    endsSoon,
    hangsUntilAborted,
    idOf,
    labelDaemon,
    syncSteps,
} from '../fixtures/docker-suite.js';

describe('readDocker and its listing parsers (#869)', () => {
    const answering = (stdout: string) => async (): Promise<{ stdout: string }> => ({ stdout });
    const refusing =
        (stderr: string, extra: object = {}) =>
        async (): Promise<{ stdout: string }> => {
            throw Object.assign(new Error('Command failed'), { stderr, ...extra });
        };
    const read = <T>(
        exec: () => Promise<{ stdout: string }>,
        parse: (stdout: string) => T | null,
        absentOn?: readonly string[]
    ) => readDocker(exec, ['volume', 'inspect', 'x'], 'reading x', { parse, ...(absentOn ? { absentOn } : {}) });

    it('reads a refused exec as inconclusive, never as an empty list', async () => {
        const got = await read(refusing('Error response from daemon: 503'), nameLines);
        expect(got).toEqual({ kind: 'inconclusive', reason: 'reading x: Command failed' });
    });

    it('reads a timed-out exec as inconclusive', async () => {
        const got = await read(refusing('', { killed: true, signal: 'SIGTERM' }), nameLines);
        expect(got.kind).toBe('inconclusive');
    });

    it('reads the daemon\'s own "no such volume" as absent only for a kind it was told to expect', async () => {
        const gone = refusing('Error: No such volume: x');
        expect(await read(gone, nameLines, ['volume'])).toEqual({ kind: 'absent' });
        expect((await read(gone, nameLines)).kind).toBe('inconclusive');
        expect((await read(refusing('Error: No such container: x'), nameLines, ['volume'])).kind).toBe('inconclusive');
    });

    it('reads an answer that is no listing as inconclusive', async () => {
        const html = '<html><body>502 Bad Gateway</body></html>';
        expect((await read(answering(html), nameLines)).kind).toBe('inconclusive');
        expect((await read(answering(html), idLines)).kind).toBe('inconclusive');
    });

    it('reads an empty answer as the empty list', async () => {
        expect(await read(answering(''), nameLines)).toEqual({ kind: 'value', value: [] });
        expect(await read(answering('\n'), idLines)).toEqual({ kind: 'value', value: [] });
    });

    it('reads names and ids line by line', async () => {
        expect(await read(answering('factory-a\nfactory_b.c\n'), nameLines)).toEqual({
            kind: 'value',
            value: ['factory-a', 'factory_b.c'],
        });
        expect(await read(answering('0123456789ab\n' + 'f'.repeat(64) + '\n'), idLines)).toEqual({
            kind: 'value',
            value: ['0123456789ab', 'f'.repeat(64)],
        });
    });

    it.each(['null', 'agent-id', '0123456789a', '0123456789AB', `${'f'.repeat(65)}`, '0123456789ab extra'])(
        'refuses %s as a container id, so it is never a kill or rm target',
        (line) => {
            expect(idLines(`0123456789ab\n${line}\n`)).toBeNull();
        }
    );

    it.each(['-leading', 'a b', '<html>', '{"x":1}', 'a,b'])('refuses %s as a name', (line) => {
        expect(nameLines(`ok\n${line}\n`)).toBeNull();
    });

    it('reads tab rows of exactly the asked fields, an empty label included', async () => {
        const two = tabRows(2);
        expect(await read(answering('alpha\tlease-1\nbeta\t\n'), two)).toEqual({
            kind: 'value',
            value: [
                ['alpha', 'lease-1'],
                ['beta', ''],
            ],
        });
        expect((await read(answering('alpha\n'), two)).kind).toBe('inconclusive');
        expect((await read(answering('alpha\tb\tc\n'), two)).kind).toBe('inconclusive');
        expect((await read(answering('<html>\t502\n'), two)).kind).toBe('inconclusive');
    });

    // #869: the lease is what decides a row is "another attempt's", and so a delete target.
    describe('the fence listings', () => {
        const OLD = 'aaaaaaaa-1111-4111-8111-111111111111';
        const NEWER = 'cccccccc-3333-4333-8333-333333333333';
        const KEPT = { leaseToken: 'bbbbbbbb-2222-4222-8222-222222222222', claimSeq: 2, grammar: /^[0-9a-f]{12,64}$/ };
        const list = (stdout: string) => listEarlierAttemptsOrThrow(async () => ({ stdout }), ['ps'], 'listing', KEPT);

        it('names the rows of earlier attempts by their lease and claim sequence', async () => {
            const rows = `abcdef123456\t${OLD}\t1\nabcdef123457\t${KEPT.leaseToken}\t2\n`;
            expect(await list(rows)).toEqual(['abcdef123456']);
        });

        it.each(['2', '3'])('stands down on another attempt of claim %s, naming no row to delete', async (seq) => {
            const rows = `abcdef123456\t${OLD}\t1\nabcdef123457\t${NEWER}\t${seq}\n`;
            await expect(list(rows)).rejects.toThrow(
                `listing: stands down, claim ${seq} is not older than this claim 2`
            );
        });

        it.each([
            ['a lease that is no lease', 'abcdef123456\tcorrupt\t1\n'],
            ['an empty lease', 'abcdef123456\t\t1\n'],
            ['a good row beside a corrupt one', `abcdef123456\t${OLD}\t1\nabcdef123457\tcorrupt\t1\n`],
            ['a lease with no claim sequence', `abcdef123456\t${OLD}\t\n`],
            ['a claim sequence that is no number', `abcdef123456\t${OLD}\t1e3\n`],
        ])('reads %s as no listing, never as an attempt to delete', async (_name, stdout) => {
            await expect(list(stdout)).rejects.toThrow(/listing/);
        });
    });

    it('reads a tab row whose first field is not of the asked grammar as inconclusive', () => {
        expect(tabRows(2, /^[0-9a-f]{12,64}$/)('null\tlease\n')).toBeNull();
    });
});

// Issue #773: a gate is a step of the attempt's group, whose gate container runs it. Until the
// docker group shares one network namespace, the gate container joins the attempt's services
// network before a gate runs, once per attempt, so a gate reaches the services by name.
describe('the docker runner and the gates', () => {
    const gated: BoardJob = {
        ...job,
        repo: 'Bellows-AI/bellows',
        gates: { image: 'node:24', gates: [{ name: 'test', command: 'npm test' }] },
    };
    const gate = {
        command: 'npm test',
        cwd: `/task/bellows`,
        env: {},
        timeoutMs: 1000,
    };
    const recording = () => {
        const calls: string[][] = [];
        const exec = (async (args: string[]) => {
            calls.push(args);
            return { stdout: '' };
        }) as unknown as (args: string[]) => Promise<{ stdout: string }>;
        return { calls, exec };
    };

    // Issue #773: the gate container shares its supervisor's namespace from its create, so the
    // declared services are on its loopback with no network to join.
    it('runs a gate as a step of a group it makes on demand, in its supervisor’s namespace, joining no network', async () => {
        const daemon = recording();
        const supervised = fakeSteps(() => ok('passed'));
        const runner = dockerRunner(daemon.exec, { steps: supervised.sink });

        expect(await runner.runGate(gated, gate)).toEqual(ok('passed'));
        await runner.runGate(gated, gate);

        expect(supervised.ofKind('gate')).toHaveLength(2);
        expect(supervised.ofKind('gate')[0]).toMatchObject({ argv: ['npm test'], cwd: gate.cwd });
        const created = daemon.calls.filter((args) => args[0] === 'create');
        const gateCreate = created.find((args) => args[args.indexOf('--name') + 1] === gateName(gated));
        expect(gateCreate?.[gateCreate.indexOf('--network') + 1]).toBe(`container:${supervisorName(gated)}`);
        expect(daemon.calls.some((args) => args[0] === 'network')).toBe(false);
    });

    // Issue #774: a review is steps of the CALLER's group — the reviewer's home, its restored
    // worktree, the executor in the reviewer container — made on demand like a gate's.
    it('runs a review as steps of the caller’s group, made on demand, with the reviewer container in it', async () => {
        const daemon = recording();
        const supervised = fakeSteps((step) => (step.kind === 'review' ? ok() : ok('{"ok":true,"reason":null}')));
        const runner = dockerRunner(daemon.exec, { steps: supervised.sink });
        const caller: BoardJob = { ...job, repo: 'Bellows-AI/bellows', reviewerProfiles: ['security'] };
        const review = {
            ...caller,
            id: '66666666-6666-4666-8666-666666666666',
            rootJobId: caller.id,
            reviewRun: { profile: 'security', ref: `refs/factory/review/${caller.id}/sec-1`, timeoutMinutes: 5 },
        } as unknown as ReviewClaim;

        expect(await runner.runReview(caller, review, { id: 'sess-1', resume: false })).toEqual(ok());

        expect(supervised.ofKind('review')).toHaveLength(1);
        expect(supervised.steps().map((step) => step.kind)).toEqual(['sync', 'sync', 'review']);
        const created = daemon.calls.filter((args) => args[0] === 'create');
        expect(created.map((args) => args[args.indexOf('--name') + 1])).toContain(reviewerName(caller));
        expect(supervised.submitted.every((entry) => entry.token === supervised.submitted[0]!.token)).toBe(true);
    });

    it('resizes nothing: the reviewer container keeps its RUNNER_* sizing, as the gate container its GATE_*', async () => {
        const daemon = recording();
        const runner = dockerRunner(daemon.exec, { env: { RUNNER_SERVICES: '0' }, steps: fakeSteps().sink });
        expect(await runner.resizeReviewer({ ...job, reviewerProfiles: ['security'] }, 'run')).toBe(false);
        expect(daemon.calls).toEqual([]);
    });

    it('resizes nothing: the gate container keeps its GATE_* sizing', async () => {
        const daemon = recording();
        const runner = dockerRunner(daemon.exec, { env: { RUNNER_SERVICES: '0' }, steps: fakeSteps().sink });
        expect(await runner.resizeGate(gated, 'verify')).toBe(false);
        expect(daemon.calls).toEqual([]);
    });
});

describe('untilStandDown', () => {
    it('hands its signal into the exec already in flight, so the stand-down kills it', async () => {
        const controller = new AbortController();
        let seen: AbortSignal | undefined;
        const exec = untilStandDown(async (_args, options) => {
            seen = options?.signal;
            return { stdout: '' };
        }, controller.signal);

        await exec(['ps']);
        expect(seen?.aborted).toBe(false);
        controller.abort();

        expect(seen?.aborted).toBe(true);
        await expect(exec(['ps'])).rejects.toThrow(/abandoned/);
    });

    it('keeps a signal the call brought as well', async () => {
        const own = new AbortController();
        let seen: AbortSignal | undefined;
        const exec = untilStandDown(async (_args, options) => {
            seen = options?.signal;
            return { stdout: '' };
        }, new AbortController().signal);

        await exec(['ps'], { signal: own.signal, timeout: 5 });
        own.abort();

        expect(seen?.aborted).toBe(true);
    });
});

/*
 * Restoring a thread's task tree: a continuing claim whose volume is gone is rebuilt from
 * the board's checkpoint onto the next generation by a supervised `restore` step that runs before the
 * sync step; the generation it replaces is removed only after that step reports ok.
 */
describe('the docker runner restoring a task volume', () => {
    const ROOT_ID = '77777777-7777-4777-8777-777777777777';
    const restoreJob = (over: Partial<BoardJob> = {}): BoardJob => ({
        ...job,
        repo: 'acme/widgets',
        rootJobId: ROOT_ID,
        followUp: true,
        env: { GITHUB_TOKEN: 'claim-token' },
        ...over,
    });
    const named = (generation: number) => `factory-task-${ROOT_ID}-${generation}`;
    const POINTER = {
        state: 'found' as const,
        checkpoint: {
            bytes: 4,
            truncated: false,
            superseded: false,
            chunks: [{ offset: 0, length: 4, sha256: 'c'.repeat(64) }],
        },
    };
    /** A daemon listing `volumes` for the thread; every other verb answers nothing. */
    const daemon = (volumes: number[]) => {
        const calls: string[][] = [];
        const exec = (async (args: string[]) => {
            calls.push(args);
            if (args[0] === 'volume' && args[1] === 'ls' && args[3]?.startsWith(`label=${TASK_ROOT_LABEL}=`)) {
                return { stdout: volumes.map((g) => `${named(g)}\n`).join('') };
            }
            if (args[0] === 'volume' && args[1] === 'inspect') {
                return { stdout: JSON.stringify({ [TASK_ROOT_LABEL]: ROOT_ID }) };
            }
            return { stdout: args[0] === 'wait' ? '0\n' : '' };
        }) as unknown as Parameters<typeof createDockerRunner>[2];
        return { calls, exec };
    };
    const runner = (volumes: number[], steps: ReturnType<typeof fakeSteps>, checkpoints: Pick<Board, 'checkpoint'>) => {
        const d = daemon(volumes);
        return {
            d,
            runner: createDockerRunner(loadDriverConfig({}), spawnChild('', '', 0), d.exec, {
                steps: steps.sink,
                sleep: async () => {},
                checkpoints,
            }),
        };
    };
    const restoreStep = (steps: ReturnType<typeof fakeSteps>) =>
        steps.submitted.find((s) => s.step.id.endsWith('-restore'));
    const taskCreates = (calls: string[][]) =>
        calls
            .filter((a) => a[0] === 'volume' && a[1] === 'create')
            .flatMap((a) => a.filter((x) => x.startsWith('factory-task-')));
    const removes = (calls: string[][]) => calls.filter((a) => a[0] === 'volume' && a[1] === 'rm').map((a) => a[2]);

    it('creates the next generation, restores onto it before the sync step, and removes the old one after ok', async () => {
        const steps = fakeSteps(() => ok('{"ok":true,"reason":null}'));
        const { d, runner: r } = runner([], steps, { checkpoint: async () => POINTER });
        const j = restoreJob();
        const result = await r.syncCheckout(j, undefined, null);
        expect(result).toEqual({ ok: true, reason: null });
        expect(j.taskGeneration).toBe(2);
        expect(taskCreates(d.calls)).toEqual([named(2)]);
        const ids = steps.submitted.map((s) => s.step.id);
        expect(ids[0]).toMatch(/-restore$/);
        expect(ids).toHaveLength(2);
        expect(restoreStep(steps)?.step.env).toMatchObject({ RESTORE_FEED: '1' });
        expect(steps.submitted[1]?.step.env).toMatchObject({ RESTORE: '1' });
    });

    it('keeps the older generation when the restore step fails, and fails the sync with its reason', async () => {
        const steps = fakeSteps((step) =>
            step.id.endsWith('-restore')
                ? ok('{"ok":false,"reason":"bundle unreadable","kind":"checkpoint_unrestorable"}')
                : ok('{"ok":true,"reason":null}')
        );
        const { d, runner: r } = runner([1, 2], steps, { checkpoint: async () => POINTER });
        const result = await r.syncCheckout(restoreJob(), undefined, null);
        expect(result).toMatchObject({ ok: false });
        expect(result.reason).toContain('bundle unreadable');
        expect(removes(d.calls)).toEqual([]);
        // The sync step never ran on the half-restored volume.
        expect(steps.submitted).toHaveLength(1);
    });

    it('hands the claim back when the restore answers unreadably, keeping the older generation', async () => {
        const steps = fakeSteps((step) => ok(step.id.endsWith('-restore') ? 'garbage' : '{"ok":true,"reason":null}'));
        const { d, runner: r } = runner([1, 2], steps, { checkpoint: async () => POINTER });
        await expect(r.syncCheckout(restoreJob(), undefined, null)).rejects.toThrow();
        expect(removes(d.calls)).not.toContain(named(1));
        expect(removes(d.calls)).not.toContain(named(2));
        expect(steps.submitted).toHaveLength(1);
    });

    it('removes the older generation once the restore of an adopted restored volume reports ok', async () => {
        const steps = fakeSteps(() => ok('{"ok":true,"reason":null}'));
        const { d, runner: r } = runner([1, 2], steps, { checkpoint: async () => POINTER });
        await r.syncCheckout(restoreJob(), undefined, null);
        expect(removes(d.calls)).toEqual([named(1)]);
    });

    it.each([
        ['none', { state: 'none' as const }],
        ['gone', { state: 'gone' as const }],
        [
            'truncated',
            { state: 'found' as const, checkpoint: { bytes: 1, truncated: true, superseded: false, chunks: [] } },
        ],
    ])('ends a follow-up with checkpoint_unrestorable on a %s checkpoint and no volume', async (_n, read) => {
        const steps = fakeSteps();
        const { d, runner: r } = runner([], steps, { checkpoint: async () => read });
        const result = await r.syncCheckout(restoreJob(), undefined, null);
        expect(result).toMatchObject({ ok: false, kind: 'checkpoint_unrestorable' });
        expect(steps.submitted).toEqual([]);
        expect(taskCreates(d.calls)).toEqual([]);
    });

    it('starts a first claim on generation 1 with a fresh clone and no restore', async () => {
        const steps = fakeSteps(() => ok('{"ok":true,"reason":null}'));
        const { runner: r } = runner([], steps, { checkpoint: async () => ({ state: 'none' as const }) });
        const j = restoreJob({ followUp: false });
        await r.syncCheckout(j, undefined, null);
        expect(j.taskGeneration).toBe(1);
        expect(restoreStep(steps)).toBeUndefined();
    });

    describe('a repo-free continuing claim and its task inputs', () => {
        const FILE = {
            id: '66666666-6666-4666-8666-666666666666',
            name: 'brief.pdf',
            mediaType: 'application/pdf',
            size: 3,
            sha256: 'e'.repeat(64),
            originJobId: ROOT_ID,
        };
        const repoFree = (over: Partial<BoardJob> = {}): BoardJob =>
            ({ ...restoreJob(over), repo: undefined }) as unknown as BoardJob;
        const names = (steps: ReturnType<typeof fakeSteps>) =>
            steps.submitted.map((s) => s.step.id.replace(/^sync-[0-9a-f]+-/, ''));
        const NONE = { checkpoint: async () => ({ state: 'none' as const }) };

        it('rebuilds the Claude session on the new generation before release, with no attachments', async () => {
            const steps = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            const { d, runner: r } = runner([], steps, NONE);
            const j = repoFree();
            expect(await r.syncCheckout(j, undefined, null)).toEqual({ ok: true, reason: null });
            expect(j.taskGeneration).toBe(2);
            expect(taskCreates(d.calls)).toEqual([named(2)]);
            expect(names(steps)).toEqual(['restore']);
            expect(restoreStep(steps)?.step.env).toMatchObject({ RESTORE_FEED: '1' });
            expect(restoreStep(steps)?.step.env).not.toHaveProperty('CHECKOUT');
        });

        it('rebuilds a repo-free OpenCode session on the new generation before release', async () => {
            const steps = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            const { d, runner: r } = runner([], steps, { checkpoint: async () => POINTER });
            const j = repoFree({ executorType: 'opencode' });
            expect(await r.syncCheckout(j, undefined, null)).toEqual({ ok: true, reason: null });
            expect(j.taskGeneration).toBe(2);
            expect(taskCreates(d.calls)).toEqual([named(2)]);
            expect(names(steps)).toEqual(['restore']);
            const env = restoreStep(steps)?.step.env;
            expect(env).toMatchObject({ OPENCODE_DB: expect.stringContaining('opencode.db') });
            expect(env).toHaveProperty('CHUNKS', JSON.stringify(POINTER.checkpoint.chunks));
            expect(env).not.toHaveProperty('CHECKOUT');
        });

        it('then writes the inputs, in that order, when the claim carries attachments', async () => {
            const steps = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            const { runner: r } = runner([], steps, NONE);
            expect(await r.syncCheckout(repoFree({ attachments: [FILE] }), undefined, null)).toEqual({
                ok: true,
                reason: null,
            });
            expect(names(steps)).toEqual(['restore', 'inputs']);
            expect(steps.submitted[1]?.step.env).toMatchObject({ INPUT_FEED: '1', INPUT_DELIVERY: 'task' });
            expect(JSON.parse(steps.submitted[1]?.step.env.MANIFEST ?? '')).toEqual([FILE]);
        });

        it('delivers the inputs of a first repo-free claim and starts nothing without attachments', async () => {
            const withFiles = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            await runner([], withFiles, NONE).runner.syncCheckout(
                repoFree({ followUp: false, attachments: [FILE] }),
                undefined,
                null
            );
            expect(names(withFiles)).toEqual(['inputs']);
            const bare = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            await runner([], bare, NONE).runner.syncCheckout(repoFree({ followUp: false }), undefined, null);
            expect(names(bare)).toEqual([]);
        });

        it('never reaches the inputs step past a failed restore', async () => {
            const steps = fakeSteps((step) =>
                ok(
                    step.id.endsWith('-restore')
                        ? '{"ok":false,"reason":"no transcripts","kind":"checkpoint_unrestorable"}'
                        : '{"ok":true}'
                )
            );
            const result = await runner([], steps, NONE).runner.syncCheckout(
                repoFree({ attachments: [FILE] }),
                undefined,
                null
            );
            expect(result).toMatchObject({ ok: false });
            expect(names(steps)).toEqual(['restore']);
        });

        const PIN = [
            {
                name: 'org-style',
                source: 'org' as const,
                versionId: '77777777-7777-4777-8777-777777777777',
                sha256: 'b'.repeat(64),
            },
        ];

        it('installs the pinned skills after the inputs, and for a first repo-free claim that has only a pin', async () => {
            const both = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            await runner([], both, NONE).runner.syncCheckout(
                repoFree({ followUp: false, attachments: [FILE], skillPin: PIN }),
                undefined,
                null
            );
            expect(names(both)).toEqual(['inputs', 'skills']);
            const only = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            await runner([], only, NONE).runner.syncCheckout(
                repoFree({ followUp: false, skillPin: PIN }),
                undefined,
                null
            );
            expect(names(only)).toEqual(['skills']);
            expect(only.submitted[0]?.step.env).toMatchObject({ INPUT_FEED: '1', INPUT_DELIVERY: 'skills' });
            expect(JSON.parse(only.submitted[0]?.step.env.PIN ?? '')).toEqual(PIN);
        });

        it('runs the installer for an explicit empty pin on a repo-free first claim, so a disabled last skill is pruned', async () => {
            const empty = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            await runner([], empty, NONE).runner.syncCheckout(
                repoFree({ followUp: false, skillPin: [] }),
                undefined,
                null
            );
            expect(names(empty)).toEqual(['skills']);
            expect(JSON.parse(empty.submitted[0]?.step.env.PIN ?? '')).toEqual([]);
        });

        it('ends skill_unavailable on a definitive refusal and throws on a transient one or an unreadable pin', async () => {
            const refused = fakeSteps((step) =>
                ok(
                    step.id.endsWith('-skills')
                        ? '{"ok":false,"reason":"gone","kind":"skill_unavailable"}'
                        : '{"ok":true,"reason":null}'
                )
            );
            expect(
                await runner([1], refused, NONE).runner.syncCheckout(restoreJob({ skillPin: PIN }), undefined, null)
            ).toMatchObject({ ok: false, kind: 'skill_unavailable' });
            const transient = fakeSteps((step) =>
                ok(
                    step.id.endsWith('-skills')
                        ? '{"ok":false,"reason":"503","transient":true}'
                        : '{"ok":true,"reason":null}'
                )
            );
            await expect(
                runner([1], transient, NONE).runner.syncCheckout(restoreJob({ skillPin: PIN }), undefined, null)
            ).rejects.toThrow();
            const unreadable = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            await expect(
                runner([], unreadable, NONE).runner.syncCheckout(
                    repoFree({ followUp: false, skillPinUnreadable: 'bad pin' }),
                    undefined,
                    null
                )
            ).rejects.toThrow(/bad pin/);
            expect(names(unreadable)).toEqual([]);
        });

        it('ends attachment_unavailable on a definitive refusal and throws on a transient one', async () => {
            const refused = fakeSteps((step) =>
                ok(
                    step.id.endsWith('-inputs')
                        ? '{"ok":false,"reason":"gone","kind":"attachment_unavailable"}'
                        : '{"ok":true,"reason":null}'
                )
            );
            expect(
                await runner([1], refused, NONE).runner.syncCheckout(
                    restoreJob({ attachments: [FILE] }),
                    undefined,
                    null
                )
            ).toMatchObject({ ok: false, kind: 'attachment_unavailable' });
            const transient = fakeSteps((step) =>
                ok(
                    step.id.endsWith('-inputs')
                        ? '{"ok":false,"reason":"503","transient":true}'
                        : '{"ok":true,"reason":null}'
                )
            );
            await expect(
                runner([1], transient, NONE).runner.syncCheckout(restoreJob({ attachments: [FILE] }), undefined, null)
            ).rejects.toThrow();
        });

        it.each([[true], [false]])(
            'returns the checkout sync result, fingerprint and conflicts, with attachments %s',
            async (withFiles) => {
                const synced = '{"ok":true,"reason":null,"fingerprint":"fp-1","conflicts":["a.txt"]}';
                const steps = fakeSteps((step) => ok(step.id.endsWith('-inputs') ? '{"ok":true}' : synced));
                const result = await runner([1], steps, NONE).runner.syncCheckout(
                    restoreJob({ followUp: false, ...(withFiles ? { attachments: [FILE] } : {}) }),
                    undefined,
                    null
                );
                expect(result).toMatchObject({ ok: true, fingerprint: 'fp-1', conflicts: ['a.txt'] });
                expect(names(steps).includes('inputs')).toBe(withFiles);
            }
        );

        it('delivers the inputs of a repo job after its sync step, and again on a retry', async () => {
            const steps = fakeSteps(() => ok('{"ok":true,"reason":null}'));
            await runner([1], steps, NONE).runner.syncCheckout(
                restoreJob({ followUp: false, claimSeq: 2, attachments: [FILE] }),
                undefined,
                null
            );
            expect(names(steps)).toEqual(['1', 'inputs']);
        });
    });
});

/* The docker twin of k8s/leftover-terminating.test.ts: a docker volume has no access mode, so this fence is the only one. */
describe('the next run of a thread while another container still holds the task volume', () => {
    const root: BoardJob = { ...job, repo: 'acme/app' };
    const followUp: BoardJob = {
        ...root,
        id: '66666666-6666-4666-8666-666666666666',
        rootJobId: root.id,
        leaseToken: '77777777-7777-4777-8777-777777777777',
    };
    const labels = (of: BoardJob, state?: string): Record<string, string> => ({
        ...Object.fromEntries(
            attemptLabelArgs(of)
                .filter((arg) => arg !== '--label')
                .map((arg) => arg.split('=') as [string, string])
        ),
        ...(state ? { state } : {}),
    });

    function sync(next: BoardJob, daemon: ReturnType<typeof labelDaemon>) {
        const exec = withTaskVolume(daemon.exec as never) as never;
        const steps = syncSteps();
        const done = dockerRunner(exec, { steps: steps.sink }).syncCheckout(next);
        const started = () => daemon.calls.some((args) => args[0] === 'start');
        return { done, started };
    }

    it.each(['running', 'paused', 'restarting', 'created', 'removing'])(
        'never starts a follow-up beside a %s one, and never removes it',
        async (state) => {
            const daemon = labelDaemon();
            daemon.containers.set('other', labels(root, state));
            const { done, started } = sync(followUp, daemon);

            await expect(done).rejects.toBeInstanceOf(LeftoverTerminating);
            await expect(done).rejects.toThrow(idOf('other'));
            expect(started()).toBe(false);
            expect(daemon.containers.has('other')).toBe(true);
        }
    );

    it.each(['exited', 'dead'])('starts a follow-up beside one that is %s', async (state) => {
        const daemon = labelDaemon();
        daemon.containers.set('other', labels(root, state));
        const { done, started } = sync(followUp, daemon);
        await done;
        expect(started()).toBe(true);
    });

    // Regression guard: a group a driver took over, serving another holder's claim, is still a container of the thread.
    it('an adopted live group of another job holds the volume, whoever holds its claim', async () => {
        const daemon = labelDaemon();
        daemon.containers.set('other', { ...labels(root, 'running'), 'factory.holder': 'another-holders-claim' });
        const { done, started } = sync(followUp, daemon);
        await expect(done).rejects.toBeInstanceOf(LeftoverTerminating);
        expect(started()).toBe(false);
    });

    // Regression guard: the fence is per thread, and a subtask's thread is its own, so neither waits for the other.
    it('a parent and its subtask never wait for each other: the fence reads the thread label of each', async () => {
        const subtask = { ...followUp, rootJobId: null, sourceVolume: { rootJobId: root.id } } as BoardJob;
        const daemon = labelDaemon();
        // The parent's running container does not hold the subtask ...
        daemon.containers.set('other', labels(root, 'running'));
        const parentHeld = await sync(subtask, daemon).done.then(
            () => null,
            (e: unknown) => e
        );
        // Whatever else stops it (the fake daemon holds no source volume), it is not the thread fence.
        expect(String((parentHeld as Error | null)?.message ?? '')).not.toMatch(/still holds the task volume/);
        // ... and a running container of the subtask's own thread does not hold the parent's next run.
        const own = labelDaemon();
        own.containers.set('sub', labels(subtask, 'running'));
        const { done, started } = sync(followUp, own);
        await done;
        expect(started()).toBe(true);
    });

    it('never holds back another thread', async () => {
        const daemon = labelDaemon();
        daemon.containers.set('other', labels(root));
        const { done, started } = sync({ ...followUp, rootJobId: null }, daemon);
        await done;
        expect(started()).toBe(true);
    });

    it('never reads a refused listing as an empty one', async () => {
        const daemon = labelDaemon({
            fail: (args) => (args.some((arg) => arg.startsWith('label=factory.thread=')) ? 'daemon is busy' : null),
        });
        const { done, started } = sync(followUp, daemon);
        await expect(done).rejects.toThrow(/could not confirm its thread has no other runner/);
        expect(started()).toBe(false);
    });

    // `docker ps` that never answers: the wait's own bound and the attempt's kill end the call itself.
    it('holds each listing to the wait, and ends one in flight when the attempt is killed', async () => {
        const seen: { signal?: AbortSignal; timeout?: number }[] = [];
        const kill = new AbortController();
        const exec = (_args: string[], options: { signal?: AbortSignal; timeout?: number } = {}) => {
            seen.push(options);
            return hangsUntilAborted(options);
        };
        const waiting = awaitVolumeFree({ execDocker: exec as never, sleep: async () => {} }, followUp, kill.signal);
        kill.abort();

        expect(await endsSoon(waiting.catch(() => undefined))).toBe(true);
        await expect(waiting).rejects.toThrow();
        expect(seen).toHaveLength(1);
        expect(seen[0]!.timeout).toBeGreaterThan(0);
        expect(seen[0]!.timeout).toBeLessThanOrEqual(300_000);
    });

    it('removes its own group, never started, when another one appeared after its first look', async () => {
        const daemon = labelDaemon({
            fail: (args) => {
                if (args[0] === 'create') daemon.containers.set('other', labels(root));
                return null;
            },
        });
        const { done, started } = sync(followUp, daemon);
        await expect(done).rejects.toBeInstanceOf(LeftoverTerminating);
        expect(started()).toBe(false);
        expect([...daemon.containers.keys()]).toEqual(['other']);
    });
});

/* A subtask's source identity on the docker executor, through the runner's own sync: checked before any volume or container of its own. */
describe('a subtask’s source identity, checked before anything of its own is made', () => {
    const SOURCE = '99999999-9999-4999-8999-999999999999';
    const SOURCE_NAME = `factory-task-${SOURCE}-1`;
    const IDENTITY = `${SOURCE}@T1#1`;
    const commandOnly = { ...job, repo: null } as BoardJob;
    const subtask = (recorded: string | null) =>
        ({ ...commandOnly, sourceVolume: { rootJobId: SOURCE, recorded } }) as BoardJob;
    const sourceLabels = {
        [TASK_ROOT_LABEL]: SOURCE,
        'factory.task-board': boardIdentity(loadDriverConfig({})),
        'factory.task-generation': '1',
    };

    /** A daemon holding the source volume beside the thread's own (`withTaskVolume`); every call is recorded. */
    function daemon() {
        const calls: string[][] = [];
        const own = withTaskVolume((async () => ({ stdout: '' })) as never);
        const exec = async (args: string[], options?: unknown) => {
            calls.push(args);
            const [verb, sub] = args;
            if (verb === 'volume' && sub === 'ls' && args[3]?.includes(SOURCE)) return { stdout: `${SOURCE_NAME}\n` };
            if (verb === 'volume' && sub === 'inspect' && args.at(-1) === SOURCE_NAME) {
                return { stdout: JSON.stringify({ Name: SOURCE_NAME, CreatedAt: 'T1', Labels: sourceLabels }) };
            }
            return (own as unknown as (a: string[], o?: unknown) => Promise<{ stdout: string }>)(args, options);
        };
        return { calls, exec: exec as never };
    }
    /** The runner over that daemon, which does not wrap it again, with the board's answer about the source's identity. */
    const runnerOn = (exec: never, sources: Pick<Board, 'recordSourceVolume'> | undefined) =>
        createDockerRunner(loadDriverConfig({}), spawnChild('', '', 0), exec, {
            steps: syncSteps().sink,
            sleep: async () => {},
            sourceWaitMs: 1000,
            ...(sources ? { sources } : {}),
        });
    const sync = (claimed: BoardJob, board: SourceRecord | null) => {
        const d = daemon();
        const recordSourceVolume = vi.fn(async () => board ?? ({ state: 'lost' } as SourceRecord));
        const done = runnerOn(d.exec, { recordSourceVolume })
            .syncCheckout(claimed)
            .then(
                (result) => ({ result, thrown: null as unknown }),
                (thrown: unknown) => ({ result: null, thrown })
            );
        return { ...d, done, recordSourceVolume };
    };
    /** What the claim made of its own: a container, or a task volume (the re-claim fence's marker volume comes before the source). */
    const made = (calls: string[][]) =>
        calls.filter(
            (args) =>
                ['create', 'start'].includes(args[0] ?? '') ||
                (args[0] === 'volume' && args[1] === 'create' && args.at(-1)?.startsWith('factory-task-'))
        );

    it('a replaced source is reported, and no volume or container is made', async () => {
        const { done, calls, recordSourceVolume } = sync(subtask('another'), { state: 'replaced' });
        const { thrown } = await done;
        expect(thrown).toMatchObject({ startupCause: 'transient', message: expect.stringContaining('replaced') });
        expect(recordSourceVolume).toHaveBeenCalledWith(expect.anything(), IDENTITY, expect.anything());
        expect(made(calls)).toEqual([]);
    });

    it('no confirmed answer from the board hands the claim back and makes nothing', async () => {
        for (const answer of [{ state: 'unconfirmed', reason: 'HTTP 500', retry: false } as SourceRecord, null]) {
            const { done, calls } = sync(subtask(null), answer);
            expect((await done).thrown).toMatchObject({ startupCause: 'transient' });
            expect(made(calls)).toEqual([]);
        }
    });

    it('the same identity goes on without asking, and the group is made although the claim has no repository', async () => {
        const { done, calls, recordSourceVolume } = sync(subtask(IDENTITY), null);
        expect((await done).thrown).toBeNull();
        expect(recordSourceVolume).not.toHaveBeenCalled();
        expect(made(calls).some((args) => args[0] === 'create')).toBe(true);
        // Without a source the same claim makes no group at all: the shortcut is only for a run that reads none.
        const plain = daemon();
        await runnerOn(plain.exec, undefined).syncCheckout(commandOnly);
        expect(made(plain.calls)).toEqual([]);
    });
});
