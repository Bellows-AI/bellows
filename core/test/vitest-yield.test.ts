import { setImmediate as realSetImmediate } from 'node:timers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import root from '../../vitest.config.ts';
import db from '../../vitest.db.config.ts';

const SETUP = './vitest.yield.ts';

// A vitest worker that runs synchronous tests back to back never reads the main process's answers to its
// `onTaskUpdate` calls, and past 60 s they all time out with every test passed (`vitest.yield.ts`).
describe('the event-loop yield between tests', () => {
    let ran = false;

    it('schedules a macrotask and returns without yielding itself', () => {
        realSetImmediate(() => {
            ran = true;
        });
        expect(ran).toBe(false);
    });

    it('has let that macrotask run before the next test starts', () => {
        expect(ran).toBe(true);
    });

    describe('under fake timers', () => {
        let fired = false;

        beforeAll(() => {
            vi.useFakeTimers();
        });
        afterAll(() => {
            vi.useRealTimers();
        });

        it('schedules a real macrotask while the global timers are faked', () => {
            realSetImmediate(() => {
                fired = true;
            });
            expect(fired).toBe(false);
        });

        it('still yields, as the real setImmediate is not the faked one', () => {
            expect(fired).toBe(true);
        });
    });

    it('is loaded by every project of the root config and by the db config', () => {
        const projects = (root.test?.projects ?? []) as { extends?: boolean; test?: { setupFiles?: unknown } }[];
        expect(root.test?.setupFiles).toContain(SETUP);
        expect(projects.length).toBeGreaterThan(0);
        for (const project of projects) {
            // A project inherits the root's setup files only while it extends the root and sets none of its own.
            expect(project.extends).toBe(true);
            expect(project.test?.setupFiles).toBeUndefined();
        }
        expect(db.test?.setupFiles).toContain(SETUP);
    });
});
