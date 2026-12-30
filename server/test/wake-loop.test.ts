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
});
