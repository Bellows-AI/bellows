import { describe, expect, it } from 'vitest';
import type { BoardJob } from '../../src/board/board.js';
import { attemptLabelArgs } from '../../src/labels.js';
import { LeftoverTerminating } from '../../src/runner.js';
import { dockerRunner, idOf, job as base, labelDaemon, syncSteps } from '../fixtures/docker-suite.js';
import { withTaskVolume } from '../fixtures/task-volume-daemon.js';

/* The docker twin of k8s/volume-takeover.test.ts: a docker volume has no access mode, so this fence is the only one. */
describe('the next run of a thread while another container still holds the task volume', () => {
    const root: BoardJob = { ...base, repo: 'acme/app' };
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

    it.each(['exited', 'dead'])('starts a follow-up beside an %s one', async (state) => {
        const daemon = labelDaemon();
        daemon.containers.set('other', labels(root, state));
        const { done, started } = sync(followUp, daemon);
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
