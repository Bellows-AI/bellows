import { readFileSync } from 'node:fs';
import { setImmediate as realSetImmediate } from 'node:timers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const SETUP = './vitest.yield.ts';
/** The projects of `vitest.config.ts`: the package ones (one `extends` in a `.map`), `spawn` and `dom`. */
const PROJECTS = { packages: 1, spawn: 1, dom: 1 };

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

    // Read as text: importing the configs would put them under the test tsconfig.
    it('is loaded by every project of the root config and by the db config', () => {
        const read = (name: string) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');
        const root = read('vitest.config.ts');
        expect(root).toContain(`'${SETUP}'`);
        expect(read('vitest.db.config.ts')).toContain(`'${SETUP}'`);
        // A project inherits the root's setup files only while it extends the root and sets none of its own.
        expect(root.match(/setupFiles/g)).toHaveLength(1);
        expect(root.match(/extends: true/g)).toHaveLength(Object.keys(PROJECTS).length);
    });
});
