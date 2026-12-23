import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../src/board/board.js';
import type { CheckpointRead } from '../src/board/board-checkpoint.js';
import { TASK_ROOT_LABEL, taskVolumeName } from '../src/task-volume.js';
import { k8sSyncRun } from './k8s-sync-step.js';

/**
 * The kubernetes runner restoring a thread's task tree: the docker twins live in
 * docker/. The restore step precedes the sync step, the older claim goes only after the restore
 * reports ok, and a follow-up that cannot be rebuilt ends `checkpoint_unrestorable`.
 */

const ROOT = '55555555-5555-4555-8555-555555555555';
const OK = '{"ok":true,"reason":null}';
const job = (over: Partial<BoardJob> = {}): BoardJob =>
    ({
        id: ROOT,
        rootJobId: ROOT,
        command: 'do the work',
        rootCommand: 'do the work',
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
        followUp: true,
        ownSession: false,
        continuesInterrupted: false,
        userId: '44444444-4444-4444-8444-444444444444',
        workspacePath: 'bellows/44444444-4444-4444-8444-444444444444',
        repo: 'acme/widgets',
        env: {},
        ...over,
    }) as BoardJob;
const FOUND: CheckpointRead = {
    state: 'found',
    checkpoint: {
        bytes: 4,
        truncated: false,
        superseded: false,
        chunks: [{ offset: 0, length: 4, sha256: 'd'.repeat(64) }],
    },
};
const claim = (generation: number) => ({
    metadata: { name: taskVolumeName(job(), generation), labels: { [TASK_ROOT_LABEL]: ROOT } },
});
const board = (read: CheckpointRead) => ({ checkpoint: async () => read });
const called = <T extends { method: string }>(calls: T[], method: string) => calls.filter((c) => c.method === method);
const claimsCreated = (calls: { method: string; path: string; body?: unknown }[]) =>
    called(calls, 'POST')
        .filter((c) => c.path.endsWith('/persistentvolumeclaims'))
        .map((c) => (c.body as { metadata: { name: string } }).metadata.name);
const claimsDeleted = (calls: { method: string; path: string }[]) =>
    called(calls, 'DELETE')
        .map((c) => c.path.split('/persistentvolumeclaims/')[1])
        .filter((name) => name !== undefined);

describe('the kubernetes runner restoring a task volume', () => {
    it('creates generation n+1, submits the restore step before the sync step and leaves nothing to delete', async () => {
        const run = await k8sSyncRun(job(), { checkpoints: board(FOUND), answer: () => OK });
        expect(run).toMatchObject({ value: { ok: true } });
        expect(claimsCreated(run.calls)).toEqual([taskVolumeName(job(), 2)]);
        expect(run.steps[0]?.id).toMatch(/-restore$/);
        expect(run.steps[0]).toMatchObject({ kind: 'sync', env: { RESTORE_FEED: '1' } });
        expect(run.steps[1]?.env).toMatchObject({ RESTORE: '1' });
        expect(claimsDeleted(run.calls)).toEqual([]);
    });

    it('passes the claim base branch to the restore step', async () => {
        const run = await k8sSyncRun(job({ baseBranch: 'batch-sandbox' }), {
            checkpoints: board(FOUND),
            answer: () => OK,
        });
        expect(run.steps[0]?.id).toMatch(/-restore$/);
        expect(run.steps[0]?.env).toMatchObject({ BASE_BRANCH: 'batch-sandbox' });
    });

    it('deletes the older claim only after the restore reports ok', async () => {
        const run = await k8sSyncRun(job(), {
            checkpoints: board(FOUND),
            answer: () => OK,
            volumes: [claim(1), claim(2)],
        });
        expect(run).toMatchObject({ value: { ok: true } });
        expect(claimsCreated(run.calls)).toEqual([]);
        expect(claimsDeleted(run.calls)).toEqual([taskVolumeName(job(), 1)]);
    });

    it('keeps the older claim and the sync step when the restore fails', async () => {
        const run = await k8sSyncRun(job(), {
            checkpoints: board(FOUND),
            answer: (step) =>
                step.id.endsWith('-restore')
                    ? '{"ok":false,"reason":"bundle unreadable","kind":"checkpoint_unrestorable"}'
                    : OK,
            volumes: [claim(1), claim(2)],
        });
        expect(run).toMatchObject({ value: { ok: false } });
        expect((run as { value: { reason: string } }).value.reason).toContain('bundle unreadable');
        expect(run.steps).toHaveLength(1);
        expect(claimsDeleted(run.calls)).toEqual([]);
    });

    it('hands the claim back when the restore answers unreadably, keeping the older claim and the sync step', async () => {
        const run = await k8sSyncRun(job(), {
            checkpoints: board(FOUND),
            answer: (step) => (step.id.endsWith('-restore') ? 'garbage' : OK),
            volumes: [claim(1), claim(2)],
        });
        expect(run).toHaveProperty('error');
        expect(run.steps).toHaveLength(1);
        expect(claimsDeleted(run.calls)).toEqual([]);
    });

    it.each([
        ['none', { state: 'none' } as CheckpointRead],
        ['gone', { state: 'gone' } as CheckpointRead],
        [
            'truncated',
            {
                state: 'found',
                checkpoint: { bytes: 1, truncated: true, superseded: false, chunks: [] },
            } as CheckpointRead,
        ],
    ])('ends a follow-up with checkpoint_unrestorable on a %s checkpoint and no claim', async (_n, read) => {
        const run = await k8sSyncRun(job(), { checkpoints: board(read), answer: () => OK });
        expect(run).toMatchObject({ value: { ok: false, kind: 'checkpoint_unrestorable' } });
        expect(run.steps).toEqual([]);
        expect(claimsCreated(run.calls)).toEqual([]);
    });

    it('starts a first claim on generation 1 with a fresh clone and no restore', async () => {
        const run = await k8sSyncRun(job({ followUp: false }), {
            checkpoints: board({ state: 'none' }),
            answer: () => OK,
        });
        expect(claimsCreated(run.calls)).toEqual([taskVolumeName(job(), 1)]);
        expect(run.steps.some((s) => s.id.endsWith('-restore'))).toBe(false);
    });

    describe('a repo-free continuing claim and its task inputs', () => {
        const FILE = {
            id: '66666666-6666-4666-8666-666666666666',
            name: 'brief.pdf',
            mediaType: 'application/pdf',
            size: 3,
            sha256: 'e'.repeat(64),
            originJobId: ROOT,
        };
        const repoFree = (over: Partial<BoardJob> = {}) => job({ repo: null, ...over });
        const stepNames = (steps: { id: string }[]) => steps.map((s) => s.id.replace(/^sync-[0-9a-f]+-/, ''));

        it('rebuilds the Claude session on the new generation before release, with no attachments', async () => {
            const run = await k8sSyncRun(repoFree(), { checkpoints: board({ state: 'none' }), answer: () => OK });
            expect(run).toMatchObject({ value: { ok: true } });
            expect(claimsCreated(run.calls)).toEqual([taskVolumeName(repoFree(), 2)]);
            expect(stepNames(run.steps)).toEqual(['restore']);
            expect(run.steps[0]?.env).toMatchObject({ RESTORE_FEED: '1' });
            expect(run.steps[0]?.env).not.toHaveProperty('CHECKOUT');
        });

        it('rebuilds a repo-free OpenCode session on the new generation before release', async () => {
            const opencode = repoFree({ executorType: 'opencode' });
            const run = await k8sSyncRun(opencode, { checkpoints: board(FOUND), answer: () => OK });
            expect(run).toMatchObject({ value: { ok: true } });
            expect(claimsCreated(run.calls)).toEqual([taskVolumeName(opencode, 2)]);
            expect(stepNames(run.steps)).toEqual(['restore']);
            expect(run.steps[0]?.env).toMatchObject({ OPENCODE_DB: expect.stringContaining('opencode.db') });
            expect(run.steps[0]?.env).toHaveProperty('CHUNKS', JSON.stringify(FOUND.checkpoint.chunks));
            expect(run.steps[0]?.env).not.toHaveProperty('CHECKOUT');
        });

        it('then writes the inputs, in that order, when the claim carries attachments', async () => {
            const run = await k8sSyncRun(repoFree({ attachments: [FILE] }), {
                checkpoints: board({ state: 'none' }),
                answer: () => OK,
            });
            expect(run).toMatchObject({ value: { ok: true } });
            expect(stepNames(run.steps)).toEqual(['restore', 'inputs']);
            expect(run.steps[1]?.env).toMatchObject({ INPUT_FEED: '1', INPUT_DELIVERY: 'task' });
            expect(JSON.parse(run.steps[1]?.env.MANIFEST ?? '')).toEqual([FILE]);
        });

        it('delivers the inputs of a first repo-free claim with a group and no restore', async () => {
            const run = await k8sSyncRun(repoFree({ followUp: false, attachments: [FILE] }), {
                checkpoints: board({ state: 'none' }),
                answer: () => OK,
            });
            expect(stepNames(run.steps)).toEqual(['inputs']);
        });

        it('starts nothing for a first repo-free claim without attachments', async () => {
            const run = await k8sSyncRun(repoFree({ followUp: false }), { checkpoints: board({ state: 'none' }) });
            expect(run).toMatchObject({ value: { ok: true } });
            expect(run.steps).toEqual([]);
        });

        it('never releases the agent past a failed restore: the inputs step does not run', async () => {
            const run = await k8sSyncRun(repoFree({ attachments: [FILE] }), {
                checkpoints: board({ state: 'none' }),
                answer: (step) =>
                    step.id.endsWith('-restore')
                        ? '{"ok":false,"reason":"no transcripts","kind":"checkpoint_unrestorable"}'
                        : OK,
            });
            expect(run).toMatchObject({ value: { ok: false } });
            expect(stepNames(run.steps)).toEqual(['restore']);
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
            const both = await k8sSyncRun(repoFree({ followUp: false, attachments: [FILE], skillPin: PIN }), {
                checkpoints: board({ state: 'none' }),
                answer: () => OK,
            });
            expect(stepNames(both.steps)).toEqual(['inputs', 'skills']);
            const only = await k8sSyncRun(repoFree({ followUp: false, skillPin: PIN }), {
                checkpoints: board({ state: 'none' }),
                answer: () => OK,
            });
            expect(stepNames(only.steps)).toEqual(['skills']);
            expect(only.steps[0]?.env).toMatchObject({ INPUT_FEED: '1', INPUT_DELIVERY: 'skills' });
            expect(JSON.parse(only.steps[0]?.env.PIN ?? '')).toEqual(PIN);
        });

        it('runs the installer for an explicit empty pin on a repo-free first claim, so a disabled last skill is pruned', async () => {
            const empty = await k8sSyncRun(repoFree({ followUp: false, skillPin: [] }), {
                checkpoints: board({ state: 'none' }),
                answer: () => OK,
            });
            expect(stepNames(empty.steps)).toEqual(['skills']);
            expect(JSON.parse(empty.steps[0]?.env.PIN ?? '')).toEqual([]);
        });

        it('ends the attempt skill_unavailable on a definitive refusal and throws on a transient one or an unreadable pin', async () => {
            const refused = await k8sSyncRun(job({ skillPin: PIN }), {
                checkpoints: board(FOUND),
                answer: (step) =>
                    step.id.endsWith('-skills') ? '{"ok":false,"reason":"gone","kind":"skill_unavailable"}' : OK,
            });
            expect(refused).toMatchObject({ value: { ok: false, kind: 'skill_unavailable' } });
            const transient = await k8sSyncRun(job({ skillPin: PIN }), {
                checkpoints: board(FOUND),
                answer: (step) => (step.id.endsWith('-skills') ? '{"ok":false,"reason":"503","transient":true}' : OK),
            });
            expect(transient).toHaveProperty('error');
            const unreadable = await k8sSyncRun(job({ skillPinUnreadable: 'bad pin' }), {
                checkpoints: board(FOUND),
                answer: () => OK,
            });
            expect(unreadable).toHaveProperty('error');
            expect(stepNames(unreadable.steps)).not.toContain('skills');
        });

        it('ends the attempt attachment_unavailable on a definitive refusal and throws on a transient one', async () => {
            const refused = await k8sSyncRun(job({ attachments: [FILE] }), {
                checkpoints: board(FOUND),
                answer: (step) =>
                    step.id.endsWith('-inputs') ? '{"ok":false,"reason":"gone","kind":"attachment_unavailable"}' : OK,
            });
            expect(refused).toMatchObject({ value: { ok: false, kind: 'attachment_unavailable' } });
            const transient = await k8sSyncRun(job({ attachments: [FILE] }), {
                checkpoints: board(FOUND),
                answer: (step) => (step.id.endsWith('-inputs') ? '{"ok":false,"reason":"503","transient":true}' : OK),
            });
            expect(transient).toHaveProperty('error');
        });

        it.each([[true], [false]])(
            'returns the checkout sync result, fingerprint and conflicts, with attachments %s',
            async (withFiles) => {
                const synced = '{"ok":true,"reason":null,"fingerprint":"fp-1","conflicts":["a.txt"]}';
                const run = await k8sSyncRun(job({ followUp: false, ...(withFiles ? { attachments: [FILE] } : {}) }), {
                    checkpoints: board({ state: 'none' }),
                    answer: (step) => (step.id.endsWith('-inputs') ? '{"ok":true}' : synced),
                });
                expect(run).toMatchObject({ value: { ok: true, fingerprint: 'fp-1', conflicts: ['a.txt'] } });
                expect(stepNames(run.steps).includes('inputs')).toBe(withFiles);
            }
        );

        it('delivers the inputs of a repo job after its restore and sync steps', async () => {
            const run = await k8sSyncRun(job({ attachments: [FILE] }), {
                checkpoints: board(FOUND),
                answer: () => OK,
            });
            expect(run).toMatchObject({ value: { ok: true } });
            expect(stepNames(run.steps)).toEqual(['restore', '1', 'inputs']);
        });

        it('re-delivers on a retry of a repo-free thread whose volume survived (a fresh claim, an existing generation)', async () => {
            const run = await k8sSyncRun(repoFree({ followUp: false, claimSeq: 2, attachments: [FILE] }), {
                checkpoints: board({ state: 'none' }),
                answer: () => OK,
                volumes: [claim(1)],
            });
            expect(stepNames(run.steps)).toEqual(['inputs']);
            expect(claimsCreated(run.calls)).toEqual([]);
        });
    });
});
