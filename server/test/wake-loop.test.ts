import { describe, expect, it, vi } from 'vitest';
import { createOrchestrationWaker } from '../src/orchestration/wake-loop.js';

const orgsOf = (runtime: object) => ({
    list: async () => [{ id: 'org', name: 'org', installationId: null }],
    for: async () => runtime as never,
});

describe('the orchestration pass', () => {
    it('runs the stop cascade before the wakes', async () => {
        const calls: string[] = [];
        const pass = createOrchestrationWaker({
            orgs: orgsOf({
                stopCascade: { run: async () => void calls.push('cascade') },
                orchestrationWakes: { deliver: async () => void calls.push('wakes') },
            }),
        });
        await pass();
        expect(calls).toEqual(['cascade', 'wakes']);
    });

    it('a failing archive pass holds back no wake', async () => {
        const deliver = vi.fn(async () => ({ delivered: 0, waiting: 0, dropped: 0 }));
        const stop = vi.fn(async () => undefined);
        const pass = createOrchestrationWaker({
            orgs: orgsOf({
                stopCascade: { run: stop },
                archiveCascade: {
                    run: async () => {
                        throw new Error('the read failed');
                    },
                },
                orchestrationWakes: { deliver },
            }),
        });
        await expect(pass()).resolves.toBeUndefined();
        expect(stop).toHaveBeenCalledOnce();
        expect(deliver).toHaveBeenCalledOnce();
    });

    it('runs the archive cascade after the stop cascade and before the wakes', async () => {
        const calls: string[] = [];
        const pass = createOrchestrationWaker({
            orgs: orgsOf({
                stopCascade: { run: async () => void calls.push('stop') },
                archiveCascade: { run: async () => void calls.push('archive') },
                orchestrationWakes: { deliver: async () => void calls.push('wakes') },
            }),
        });
        await pass();
        expect(calls).toEqual(['stop', 'archive', 'wakes']);
    });

    it('delivers the wakes when the cascade fails, and never throws', async () => {
        const deliver = vi.fn(async () => ({ delivered: 0, waiting: 0, dropped: 0 }));
        const pass = createOrchestrationWaker({
            orgs: orgsOf({
                stopCascade: {
                    run: async () => {
                        throw new Error('the read failed');
                    },
                },
                orchestrationWakes: { deliver },
            }),
        });
        await expect(pass()).resolves.toBeUndefined();
        expect(deliver).toHaveBeenCalledOnce();
    });

    it('finalizes the leftovers after the wakes, and a failure of it never throws', async () => {
        const calls: string[] = [];
        const finalizeLeftovers = vi.fn(async () => {
            calls.push('results');
            throw new Error('the read failed');
        });
        const pass = createOrchestrationWaker({
            orgs: orgsOf({
                orchestrationWakes: { deliver: async () => void calls.push('wakes') },
                requestResults: { finalizeLeftovers },
            }),
        });
        await expect(pass()).resolves.toBeUndefined();
        expect(calls).toEqual(['wakes', 'results']);
    });

    it('a failing asker pass holds back no wake', async () => {
        const calls: string[] = [];
        const deliver = vi.fn(async () => ({ delivered: 0, waiting: 0, dropped: 0 }));
        const pass = createOrchestrationWaker({
            orgs: orgsOf({
                stopCascade: { run: async () => void calls.push('cascade') },
                askerCascade: {
                    run: async () => {
                        calls.push('asker');
                        throw new Error('the read failed');
                    },
                },
                orchestrationWakes: { deliver },
            }),
        });
        await expect(pass()).resolves.toBeUndefined();
        expect(calls).toEqual(['cascade', 'asker']);
        expect(deliver).toHaveBeenCalledOnce();
    });

    it('a failing wait pass holds back no wake', async () => {
        const calls: string[] = [];
        const deliver = vi.fn(async () => ({ delivered: 0, waiting: 0, dropped: 0 }));
        const pass = createOrchestrationWaker({
            orgs: orgsOf({
                askerCascade: { run: async () => void calls.push('asker') },
                taskWaits: {
                    resolve: async () => {
                        calls.push('waits');
                        throw new Error('the read failed');
                    },
                },
                orchestrationWakes: { deliver },
            }),
        });
        await expect(pass()).resolves.toBeUndefined();
        // The waits come before the wakes: a wait that resolves delivers the wakes of what it hands over.
        expect(calls).toEqual(['asker', 'waits']);
        expect(deliver).toHaveBeenCalledOnce();
    });

    it('a failing question pass holds back nothing', async () => {
        const calls: string[] = [];
        const finalize = vi.fn(async () => void calls.push('results'));
        const pass = createOrchestrationWaker({
            orgs: orgsOf({
                orchestrationWakes: { deliver: async () => void calls.push('wakes') },
                questionPass: {
                    tell: async (max: number) => {
                        calls.push(`questions ${max}`);
                        throw new Error('the read failed');
                    },
                },
                requestResults: { finalizeLeftovers: finalize },
            }),
        });
        await expect(pass()).resolves.toBeUndefined();
        // After the wakes, and before the leftovers, which a failure of it does not hold back.
        expect(calls).toEqual(['wakes', 'questions 25', 'results']);
    });

    it('a failing wake delivery does not stop the results of the same organization, nor its other wakes', async () => {
        const calls: string[] = [];
        const orgs = {
            list: async () => [
                { id: 'one', name: 'one', installationId: null },
                { id: 'two', name: 'two', installationId: null },
            ],
            for: async (id: string) =>
                ({
                    orchestrationWakes: {
                        deliver: async () => {
                            calls.push(`wakes:${id}`);
                            if (id === 'one') throw new Error('the parent could not be woken');
                            return { delivered: 0, waiting: 0, dropped: 0 };
                        },
                    },
                    requestResults: {
                        finalizeLeftovers: async () => {
                            calls.push(`results:${id}`);
                            return { written: 0, failed: 0 };
                        },
                    },
                }) as never,
        };
        await expect(createOrchestrationWaker({ orgs })()).resolves.toBeUndefined();
        expect(calls).toEqual(['wakes:one', 'results:one', 'wakes:two', 'results:two']);
    });
});
