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
});
