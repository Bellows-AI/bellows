import { describe, expect, it, vi } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import type { CheckpointPointer, CheckpointRead } from '../src/board/board-checkpoint.js';
import { loadDriverConfig } from '../src/config.js';
import type { StepSink } from '../src/step-control.js';
import { runSyncStep } from '../src/supervisor/supervised-steps.js';
import { SUPERVISOR_ENV, type StepRequest } from '../src/supervisor-contract.js';
import {
    CheckpointUnrestorable,
    planTaskVolume,
    restoreTaskTree,
    RESTORE_DEADLINE_MS,
    unrestorableResult,
} from '../src/task-restore.js';

const ROOT = '11111111-1111-4111-8111-111111111111';
const config = loadDriverConfig({});
const fresh = (over: Partial<BoardJob> = {}) =>
    ({
        id: '22222222-2222-4222-8222-222222222222',
        rootJobId: ROOT,
        repo: 'acme/widgets',
        claimSeq: 1,
        followUp: false,
        resumeSessionId: null,
        supervisorEnv: { [SUPERVISOR_ENV.controlUrl]: 'http://driver:8130', [SUPERVISOR_ENV.controlToken]: 'tok' },
        ...over,
    }) as BoardJob;
const continuing = (over: Partial<BoardJob> = {}) => fresh({ followUp: true, ...over });
const POINTER: CheckpointPointer = {
    bytes: 10,
    truncated: false,
    superseded: false,
    chunks: [{ offset: 0, length: 10, sha256: 'a'.repeat(64) }],
};
const board = (read: CheckpointRead) => ({ checkpoint: vi.fn(async () => read) });
const found = (checkpoint: CheckpointPointer = POINTER): CheckpointRead => ({ state: 'found', checkpoint });

describe('planTaskVolume', () => {
    it('starts a first claim on generation 1 and creates it', async () => {
        const job = fresh();
        const source = board({ state: 'none' });
        expect(await planTaskVolume(source, job, { live: [], highest: 0, unschedulable: [] })).toEqual({
            create: true,
        });
        expect(job.taskGeneration).toBe(1);
        expect(job.taskRestore).toBeUndefined();
        expect(source.checkpoint).not.toHaveBeenCalled();
    });

    it('restores a continuing claim into the next generation when the only volume is unschedulable, deleting it after', async () => {
        const job = continuing();
        const source = board(found());
        expect(await planTaskVolume(source, job, { live: [], highest: 2, unschedulable: [2] })).toEqual({
            create: true,
        });
        expect(job.taskGeneration).toBe(3);
        expect(job.taskRestore).toEqual({ checkpoint: POINTER, older: [2], restored: false });
    });

    // An attempt that ran after the checkpoint was stored left its work on the volume only.
    it('adopts the unschedulable volume again, deleting nothing, when an attempt ran after the checkpoint', async () => {
        const job = continuing({ claimSeq: 4 });
        const read = found({ ...POINTER, superseded: true });
        expect(await planTaskVolume(board(read), job, { live: [], highest: 2, unschedulable: [1, 2] })).toEqual({
            create: false,
            unlabel: 2,
        });
        expect(job.taskGeneration).toBe(2);
        expect(job.taskRestore).toBeUndefined();
    });

    it('restores an outdated checkpoint when no volume is left to adopt', async () => {
        const job = continuing();
        const read = found({ ...POINTER, superseded: true });
        expect(await planTaskVolume(board(read), job, { live: [], highest: 2, unschedulable: [] })).toEqual({
            create: true,
        });
        expect(job.taskGeneration).toBe(3);
        expect(job.taskRestore).toMatchObject({ older: [], restored: false });
    });

    // Infrastructure loss interrupts a task; the labelled volume still holds the tree, so with no complete
    // checkpoint the claim adopts it again (label cleared) instead of failing unrestorable.
    // The plan cannot know whether an adopted volume was filled: the restore step decides (the checkout's .git is
    // there, or it is not). With no complete checkpoint the step is owed with no chunks.
    it.each([
        ['none', { state: 'none' } as CheckpointRead],
        ['gone', { state: 'gone' } as CheckpointRead],
        ['truncated', found({ ...POINTER, truncated: true })],
    ])('leaves the adopted restored generation to the restore step when the checkpoint is %s', async (_n, read) => {
        const job = continuing();
        expect(await planTaskVolume(board(read), job, { live: [2, 1], highest: 2, unschedulable: [] })).toEqual({
            create: false,
        });
        expect(job.taskGeneration).toBe(2);
        expect(job.taskRestore).toEqual({ checkpoint: null, older: [1], restored: false });
    });

    // The live volume may be the one holding the newer work (a restore filled it, the delete of the
    // unschedulable one failed): it is checked first, the unschedulable one only held in reserve.
    it('stays on the live volume, the newest unschedulable one held in reserve, when no complete checkpoint exists', async () => {
        const job = continuing();
        expect(
            await planTaskVolume(board({ state: 'gone' }), job, { live: [3], highest: 3, unschedulable: [1, 2] })
        ).toEqual({ create: false });
        expect(job.taskGeneration).toBe(3);
        expect(job.taskRestore).toEqual({ checkpoint: null, older: [1, 2], held: 2, restored: false });
    });

    it.each([
        ['none', { state: 'none' } as CheckpointRead],
        ['gone', { state: 'gone' } as CheckpointRead],
        ['truncated', found({ ...POINTER, truncated: true })],
    ])(
        'adopts the unschedulable volume again, mark cleared, when none is live and the checkpoint is %s',
        async (_n, read) => {
            const job = continuing();
            expect(await planTaskVolume(board(read), job, { live: [], highest: 2, unschedulable: [1, 2] })).toEqual({
                create: false,
                unlabel: 2,
            });
            expect(job.taskGeneration).toBe(2);
        }
    );

    it('restores into the live volume, not the unschedulable one, when a complete checkpoint exists', async () => {
        const job = continuing();
        await planTaskVolume(board(found()), job, { live: [3], highest: 3, unschedulable: [2] });
        expect(job.taskGeneration).toBe(3);
        expect(job.taskRestore).toEqual({ checkpoint: POINTER, older: [2], restored: false });
    });

    it.each([
        ['none', { state: 'none' } as CheckpointRead, /no checkpoint/],
        ['gone', { state: 'gone' } as CheckpointRead, /no longer stored/],
        ['truncated', found({ ...POINTER, truncated: true }), /size cap/],
    ])('fails checkpoint_unrestorable on %s', async (_name, read, message) => {
        const job = continuing();
        const error = await planTaskVolume(board(read), job, { live: [], highest: 0, unschedulable: [] }).catch(
            (e: unknown) => e
        );
        expect(error).toBeInstanceOf(CheckpointUnrestorable);
        expect((error as Error).message).toMatch(message);
        expect(unrestorableResult(error as CheckpointUnrestorable)).toEqual({
            ok: false,
            reason: (error as Error).message,
            kind: 'checkpoint_unrestorable',
        });
        expect(job.taskRestore).toBeUndefined();
    });

    describe('a repository-free continuing claim on a lost volume', () => {
        const repoFree = (over: Partial<BoardJob> = {}) =>
            continuing({ repo: null, executorType: 'claude-code', ...over });
        const lost = { live: [], highest: 2, unschedulable: [] };

        it('creates the next generation and restores the Claude sessions only, with no checkpoint', async () => {
            const job = repoFree();
            expect(await planTaskVolume(board({ state: 'none' }), job, lost)).toEqual({ create: true });
            expect(job.taskGeneration).toBe(3);
            expect(job.taskRestore).toEqual({ checkpoint: null, older: [], restored: false, sessionsOnly: true });
        });

        it('never goes below the second generation', async () => {
            const job = repoFree();
            await planTaskVolume(board({ state: 'none' }), job, { live: [], highest: 0, unschedulable: [] });
            expect(job.taskGeneration).toBe(2);
        });

        it('still prefers an unschedulable generation, label cleared', async () => {
            const job = repoFree();
            expect(await planTaskVolume(board({ state: 'none' }), job, { ...lost, unschedulable: [2] })).toEqual({
                create: false,
                unlabel: 2,
            });
            expect(job.taskGeneration).toBe(2);
            expect(job.taskRestore).toBeUndefined();
        });

        it('owes an adopted restored generation a sessions-only check, reading no checkpoint', async () => {
            const job = repoFree();
            const source = board({ state: 'none' });
            expect(await planTaskVolume(source, job, { live: [3, 2], highest: 3, unschedulable: [] })).toEqual({
                create: false,
            });
            expect(job.taskRestore).toEqual({ checkpoint: null, older: [2], restored: false, sessionsOnly: true });
            expect(source.checkpoint).not.toHaveBeenCalled();
        });

        it.each([
            ['none', { state: 'none' } as CheckpointRead],
            ['gone', { state: 'gone' } as CheckpointRead],
            ['truncated', found({ ...POINTER, truncated: true })],
        ])('refuses OpenCode on a lost volume when the checkpoint is %s', async (_n, read) => {
            await expect(
                planTaskVolume(board(read), repoFree({ executorType: 'opencode' }), lost)
            ).rejects.toBeInstanceOf(CheckpointUnrestorable);
        });

        it('hands the claim back when the checkpoint read throws, never creating fresh', async () => {
            const job = repoFree();
            const source = { checkpoint: vi.fn(async () => Promise.reject(new Error('board down'))) };
            await expect(planTaskVolume(source, job, lost)).rejects.toThrow('board down');
            expect(job.taskRestore).toBeUndefined();
        });
    });

    it('still refuses a repo continuing claim with no checkpoint', async () => {
        await expect(
            planTaskVolume(board({ state: 'none' }), continuing(), { live: [], highest: 2, unschedulable: [] })
        ).rejects.toBeInstanceOf(CheckpointUnrestorable);
    });

    describe('a read-only subtask with a session and no recorded commit', () => {
        const readOnly = (over: Partial<BoardJob>) => continuing({ access: 'read', resumeSessionId: SESSION, ...over });
        const SESSION = '33333333-3333-4333-8333-333333333333';

        it('without a repository resumes its session on its volume', async () => {
            const job = readOnly({ repo: null });
            expect(
                await planTaskVolume(board({ state: 'none' }), job, { live: [2], highest: 2, unschedulable: [] })
            ).toEqual({
                create: false,
            });
            expect(job.taskGeneration).toBe(2);
        });

        it('without a repository and with its volume lost is restored as a repository-free task is', async () => {
            const job = readOnly({ repo: null, executorType: 'claude-code' });
            expect(
                await planTaskVolume(board({ state: 'none' }), job, { live: [], highest: 2, unschedulable: [] })
            ).toEqual({
                create: true,
            });
            expect(job.taskGeneration).toBe(3);
            expect(job.taskRestore).toEqual({ checkpoint: null, older: [], restored: false, sessionsOnly: true });
        });

        it('on a repository is still refused: the board contradicts itself', async () => {
            await expect(
                planTaskVolume(board({ state: 'none' }), readOnly({}), { live: [2], highest: 2, unschedulable: [] })
            ).rejects.toThrow(/no start commit is recorded/);
        });
    });

    it('refuses a continuing claim with no checkpoint source rather than starting it empty', async () => {
        await expect(
            planTaskVolume(undefined, continuing(), { live: [], highest: 0, unschedulable: [] })
        ).rejects.toThrow(/no checkpoint source/);
    });
});

/** A sink recording each step; `answer` is the step's outcome. */
const sink = (answer: (step: StepRequest) => { stdout?: string; timedOut?: boolean; exitCode?: number }) => {
    const steps: StepRequest[] = [];
    const impl: StepSink = {
        submit: async (_token, step) => {
            steps.push(step);
            const out = answer(step);
            return {
                exitCode: out.exitCode ?? 0,
                stdout: out.stdout ?? '',
                stderr: '',
                timedOut: out.timedOut ?? false,
            };
        },
        awaitReport: () => new Promise(() => undefined),
        agentEnded: () => undefined,
        contacted: () => true,
        release: () => undefined,
        attach: () => undefined,
        cancel: () => undefined,
    };
    return { steps, host: { config, sink: impl } };
};
const owed = () => {
    const job = continuing();
    job.taskRestore = { checkpoint: POINTER, older: [1], restored: false };
    return job;
};
const OK = '{"ok":true,"reason":null}';

describe('restoreTaskTree', () => {
    it('does nothing when no restore is owed', async () => {
        const { steps, host } = sink(() => ({ stdout: OK }));
        const removeOlder = vi.fn(async () => undefined);
        expect(await restoreTaskTree(host, continuing(), { removeOlder })).toBeNull();
        expect(steps).toEqual([]);
        expect(removeOlder).not.toHaveBeenCalled();
    });

    it('submits one sync step carrying the chunks and the feed switch, then removes the older generations', async () => {
        const { steps, host } = sink(() => ({ stdout: OK }));
        const order: string[] = [];
        const removeOlder = vi.fn(async () => {
            order.push(`remove after ${steps.length} steps`);
        });
        const job = owed();
        expect(await restoreTaskTree(host, job, { removeOlder })).toEqual({ ok: true, reason: null });
        expect(steps).toHaveLength(1);
        const [step] = steps;
        expect(step).toMatchObject({ kind: 'sync', timeoutMs: RESTORE_DEADLINE_MS });
        expect(step?.id).toMatch(/-restore$/);
        expect(step?.argv.slice(0, 2)).toEqual(['node', '-e']);
        expect(step?.env).toMatchObject({
            CHUNKS: JSON.stringify(POINTER.chunks),
            RESTORE_FEED: '1',
            CHECKOUT: '/task/widgets',
        });
        expect(removeOlder).toHaveBeenCalledExactlyOnceWith([1]);
        expect(order).toEqual(['remove after 1 steps']);
        expect(job.taskRestore?.restored).toBe(true);
        // Owed no more: a second ask runs nothing.
        expect(await restoreTaskTree(host, job, { removeOlder })).toBeNull();
        expect(steps).toHaveLength(1);
    });

    it('names where a claude run reads its sessions from, the working directory munged as the CLI does', async () => {
        const { steps, host } = sink(() => ({ stdout: OK }));
        const job = owed();
        job.executorType = 'claude-code';
        await restoreTaskTree(host, job, { removeOlder: async () => undefined });
        const env = steps[0]?.env;
        expect(env).toMatchObject({ SESSIONS_DIR: `/task/.factory/transcripts/${ROOT}/projects/-task-widgets` });
        expect(env).not.toHaveProperty('OPENCODE_DB');
    });

    it('submits the restore for a repo-free Claude job with the sessions directory and no tree', async () => {
        const { steps, host } = sink(() => ({ stdout: OK }));
        const job = continuing({ repo: null, executorType: 'claude-code' });
        job.taskRestore = { checkpoint: null, older: [1], restored: false, sessionsOnly: true };
        const removeOlder = vi.fn(async () => undefined);
        expect(await restoreTaskTree(host, job, { removeOlder })).toEqual({ ok: true, reason: null });
        expect(steps).toHaveLength(1);
        const env = steps[0]?.env;
        expect(env).toMatchObject({ SESSIONS_DIR: `/task/.factory/transcripts/${ROOT}/projects/-task`, CHUNKS: '[]' });
        expect(env).not.toHaveProperty('CHECKOUT');
        expect(env).not.toHaveProperty('REMOTE');
        expect(removeOlder).toHaveBeenCalledExactlyOnceWith([1]);
        expect(job.taskRestore.restored).toBe(true);
    });

    it('returns the refusal of a failed sessions-only restore and deletes nothing', async () => {
        const { host } = sink(() => ({ stdout: '{"ok":false,"reason":"gap","kind":"checkpoint_unrestorable"}' }));
        const job = continuing({ repo: null, executorType: 'claude-code' });
        job.taskRestore = { checkpoint: null, older: [1], restored: false, sessionsOnly: true };
        const removeOlder = vi.fn(async () => undefined);
        expect(await restoreTaskTree(host, job, { removeOlder })).toMatchObject({
            ok: false,
            kind: 'checkpoint_unrestorable',
        });
        expect(removeOlder).not.toHaveBeenCalled();
        expect(job.taskRestore.restored).toBe(false);
    });

    it('names the OpenCode database an opencode run reads, and no sessions directory', async () => {
        const { steps, host } = sink(() => ({ stdout: OK }));
        const job = owed();
        job.executorType = 'opencode';
        await restoreTaskTree(host, job, { removeOlder: async () => undefined });
        const env = steps[0]?.env;
        expect(env).toMatchObject({ OPENCODE_DB: `/task/.factory/opencode/${ROOT}/opencode/opencode.db` });
        expect(env).not.toHaveProperty('SESSIONS_DIR');
    });

    it('throws on a transient verdict, so the lease hands the claim back, and keeps the older generations', async () => {
        const { host } = sink(() => ({
            stdout: '{"ok":false,"reason":"the control endpoint answered 503","transient":true}',
        }));
        const removeOlder = vi.fn(async () => undefined);
        const job = owed();
        await expect(restoreTaskTree(host, job, { removeOlder })).rejects.toThrow(/answered 503/);
        expect(removeOlder).not.toHaveBeenCalled();
        expect(job.taskRestore?.restored).toBe(false);
    });

    it.each([
        ['a timeout', { timedOut: true }],
        ['an unparseable result', { stdout: 'garbage', exitCode: 1 }],
        ['a failed verdict without a kind', { stdout: '{"ok":false,"reason":"boom"}' }],
        ['a non-boolean ok', { stdout: '{"ok":"yes"}' }],
    ])('throws on %s, keeps the older generations and stays owed', async (_name, outcome) => {
        const { host } = sink(() => outcome);
        const removeOlder = vi.fn(async () => undefined);
        const job = owed();
        await expect(restoreTaskTree(host, job, { removeOlder })).rejects.toThrow(/unconfirmed|boom/);
        expect(removeOlder).not.toHaveBeenCalled();
        expect(job.taskRestore?.restored).toBe(false);
    });

    it('returns a refusal only for checkpoint_unrestorable, and deletes nothing', async () => {
        const { host } = sink(() => ({ stdout: '{"ok":false,"reason":"gap","kind":"checkpoint_unrestorable"}' }));
        const removeOlder = vi.fn(async () => undefined);
        const job = owed();
        expect(await restoreTaskTree(host, job, { removeOlder })).toEqual({
            ok: false,
            reason: 'gap',
            kind: 'checkpoint_unrestorable',
        });
        expect(removeOlder).not.toHaveBeenCalled();
        expect(job.taskRestore?.restored).toBe(false);
    });

    it("hands the attempt's signal to the restore step", async () => {
        const seen: (AbortSignal | undefined)[] = [];
        const { host } = sink(() => ({ stdout: OK }));
        const submit = host.sink.submit;
        host.sink.submit = async (token, step, signal) => {
            seen.push(signal);
            return submit(token, step, signal);
        };
        const signal = new AbortController().signal;
        await restoreTaskTree(host, owed(), { removeOlder: async () => undefined, signal });
        expect(seen).toEqual([signal]);
    });

    it('swallows a failed delete: the restore stands and the next claim removes the leftover', async () => {
        const { host } = sink(() => ({ stdout: OK }));
        const removeOlder = vi.fn(async () => {
            throw new Error('apiserver down');
        });
        expect(await restoreTaskTree(host, owed(), { removeOlder })).toEqual({ ok: true, reason: null });
    });

    it('runs the step with no chunks when no complete checkpoint is owed, and removes the older ones when it is ok', async () => {
        const job = continuing();
        job.taskRestore = { checkpoint: null, older: [3], restored: false };
        const { steps, host } = sink(() => ({ stdout: OK }));
        const removeOlder = vi.fn(async () => undefined);

        expect(await restoreTaskTree(host, job, { removeOlder })).toEqual({ ok: true, reason: null });

        expect(steps[0]?.env).toMatchObject({ CHUNKS: '[]' });
        expect(removeOlder).toHaveBeenCalledWith([3]);
    });

    const ABSENT = '{"ok":false,"reason":"no tree","kind":"checkpoint_unrestorable","absent":true}';

    it('drops only the live volume confirmed empty and hands the claim back, so the next one adopts the held volume', async () => {
        const job = continuing({ taskGeneration: 3 });
        job.taskRestore = { checkpoint: null, older: [2], held: 2, restored: false };
        const { host } = sink(() => ({ stdout: ABSENT }));
        const removeOlder = vi.fn(async () => undefined);

        await expect(restoreTaskTree(host, job, { removeOlder })).rejects.toThrow(/generation 2/);

        // The held volume is never deleted here; its mark is cleared by the next claim, which finds no live one.
        expect(removeOlder).toHaveBeenCalledExactlyOnceWith([3]);
        expect(job.taskRestore?.restored).toBe(false);
    });

    it('hands the claim back without a verdict when the empty live volume cannot be dropped', async () => {
        const job = continuing({ taskGeneration: 3 });
        job.taskRestore = { checkpoint: null, older: [2], held: 2, restored: false };
        const { host } = sink(() => ({ stdout: ABSENT }));
        const removeOlder = vi.fn(async () => {
            throw new Error('apiserver down');
        });

        await expect(restoreTaskTree(host, job, { removeOlder })).rejects.toThrow(/apiserver down/);
        expect(removeOlder).toHaveBeenCalledExactlyOnceWith([3]);
    });

    it('is checkpoint_unrestorable, deleting nothing, when the live volume is empty and none is held', async () => {
        const job = continuing({ taskGeneration: 3 });
        job.taskRestore = { checkpoint: null, older: [], restored: false };
        const { host } = sink(() => ({ stdout: ABSENT }));
        const removeOlder = vi.fn(async () => undefined);

        expect(await restoreTaskTree(host, job, { removeOlder })).toMatchObject({
            ok: false,
            kind: 'checkpoint_unrestorable',
        });
        expect(removeOlder).not.toHaveBeenCalled();
    });

    it('deletes nothing on a refused checkpoint that does not say the volume is empty, even with one held', async () => {
        const job = continuing({ taskGeneration: 3 });
        job.taskRestore = { checkpoint: POINTER, older: [2], held: 2, restored: false };
        const { host } = sink(() => ({ stdout: '{"ok":false,"reason":"gap","kind":"checkpoint_unrestorable"}' }));
        const removeOlder = vi.fn(async () => undefined);

        expect(await restoreTaskTree(host, job, { removeOlder })).toMatchObject({ ok: false });
        expect(removeOlder).not.toHaveBeenCalled();
    });

    it('carries no GitHub credential into the restore step', async () => {
        const { steps, host } = sink(() => ({ stdout: OK }));
        await restoreTaskTree(host, owed(), { removeOlder: async () => undefined });
        for (const name of ['CRED_HELPER', 'GITHUB_TOKEN', 'GH_TOKEN']) {
            expect(steps[0]?.env, name).not.toHaveProperty(name);
        }
    });
});

describe('runSyncStep after a restore', () => {
    it('syncs in RESTORE mode even for a claim that did not look continuing', async () => {
        const job = fresh();
        job.taskRestore = { checkpoint: POINTER, older: [], restored: true };
        const { steps, host } = sink(() => ({ stdout: OK }));
        await runSyncStep(host, job);
        expect(steps[0]?.env).toMatchObject({ RESTORE: '1' });
        expect(steps[0]?.env).not.toHaveProperty('CRED_HELPER');
    });

    it('fetches as a starting claim does when nothing was restored', async () => {
        const { steps, host } = sink(() => ({ stdout: OK }));
        await runSyncStep(host, fresh());
        expect(steps[0]?.env).not.toHaveProperty('RESTORE');
        expect(steps[0]?.env).not.toHaveProperty('CRED_HELPER');
    });

    describe('of a protected checkout', () => {
        const PIN = 'a'.repeat(40);
        const protectedJob = (over: Partial<BoardJob> = {}) =>
            continuing({
                access: 'read',
                startRevision: PIN,
                resumeSessionId: '33333333-3333-4333-8333-333333333333',
                sourceVolume: { rootJobId: '99999999-9999-4999-8999-999999999999', repo: null },
                ...over,
            });

        it('makes the checkout again at the recorded commit in /factory/checkout, and never restores it', async () => {
            const job = protectedJob();
            // Even a restore the plan owed, or a session that continues: the tree is made, not restored.
            job.taskRestore = { checkpoint: POINTER, older: [], restored: true, sessionsOnly: true };
            const { steps, host } = sink(() => ({ stdout: OK }));
            await runSyncStep(host, job);
            expect(steps[0]?.env).toMatchObject({
                CHECKOUT: '/factory/checkout/widgets',
                START_REVISION: PIN,
                KEEP_TREE: '1',
            });
            expect(steps[0]?.env).not.toHaveProperty('RESTORE');
        });

        it('the checkpoint of a lost scratch restores the session and no tree', async () => {
            const job = protectedJob({ executorType: 'opencode' });
            await planTaskVolume(board(found()), job, { live: [], highest: 2, unschedulable: [] });
            expect(job.taskRestore).toMatchObject({ restored: false, sessionsOnly: true });
            const { steps, host } = sink(() => ({ stdout: '{"ok":true}' }));
            await restoreTaskTree(host, job, { removeOlder: async () => undefined });
            expect(steps[0]?.env).not.toHaveProperty('CHECKOUT');
            expect(steps[0]?.env).toHaveProperty('OPENCODE_DB');
        });
    });
});
